<#
.SYNOPSIS
  Collects the five locked Windows offline build assets into one flat directory.

.DESCRIPTION
  Reuses local Electron/winCodeSign/pnpm/Redis/Node caches when their hashes match.
  Missing assets are downloaded, verified and written atomically. The output
  directory contains Redis, Electron, pnpm, the locked Node.js runtime archive
  and a verified, pre-extracted winCodeSign-2.6.0 directory with a
  .clowder-prewarm.json marker.

.PARAMETER OutDir
  Destination flat cache directory. Defaults to clowder-offline-cache beside
  the repository's parent directory.

.PARAMETER ZipPath
  Optional path for a single zip containing the flat cache contents.

.PARAMETER CacheDir
  Optional extra local directory to search for reusable verified assets.
#>
param(
    [string]$OutDir,
    [string]$ZipPath,
    [Alias('ReuseDir')]
    [string]$CacheDir
)

$ErrorActionPreference = 'Stop'
$script:ProjectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$offlineCacheHelper = Join-Path $PSScriptRoot 'offline-cache.ps1'
if (-not (Test-Path -LiteralPath $offlineCacheHelper -PathType Leaf)) {
    throw "Offline cache helper is missing: $offlineCacheHelper"
}
. $offlineCacheHelper

function Write-Step { param([string]$Message) Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Write-Ok { param([string]$Message) Write-Host "  [OK] $Message" -ForegroundColor Green }
function Write-Warn { param([string]$Message) Write-Host "  [!!] $Message" -ForegroundColor Yellow }

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$script:OfflineToolsDir = $PSScriptRoot
$offlineCacheTool = Join-Path $PSScriptRoot 'offline-cache.mjs'
$prewarmTool = Join-Path $PSScriptRoot 'prewarm-win-codesign.mjs'
$tar = Get-ClowderTarCommand
if (-not $tar) { throw 'tar.exe is required to prepare and verify offline assets' }

if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path (Split-Path -Parent $script:ProjectRoot) 'clowder-offline-cache'
}
$OutDir = ConvertTo-ClowderFullPath $OutDir
if (-not (Test-Path -LiteralPath $OutDir -PathType Container)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}
if (-not (Test-ClowderDirectoryWritable $OutDir)) { throw "Output directory is not writable: $OutDir" }
$zipFullPath = $null
if (-not [string]::IsNullOrWhiteSpace($ZipPath)) {
    $zipFullPath = [IO.Path]::GetFullPath($ZipPath)
}

function Test-ClowderPathInside {
    param([string]$Path, [string]$Directory)
    $pathPrefix = [IO.Path]::GetFullPath($Path).TrimEnd('\') + '\'
    $dirPrefix = [IO.Path]::GetFullPath($Directory).TrimEnd('\') + '\'
    return $pathPrefix.StartsWith($dirPrefix, [StringComparison]::OrdinalIgnoreCase)
}

if ($zipFullPath -and (Test-ClowderPathInside $zipFullPath $OutDir)) {
    throw '-ZipPath must be outside -OutDir so an existing zip cannot include itself'
}

function Invoke-ClowderDownload {
    param(
        [Parameter(Mandatory)][string]$Uri,
        [Parameter(Mandatory)][string]$Destination,
        [string]$Sha256,
        [string]$Sha512Base64,
        [long]$SizeBytes = 0
    )
    $dest = [IO.Path]::GetFullPath($Destination)
    $parent = Split-Path -Parent $dest
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $temporary = $dest + '.download-' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
        $downloaded = $false
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            try {
                if ($attempt -gt 1) { Start-Sleep -Seconds 2 }
                Invoke-WebRequest -Uri $Uri -OutFile $temporary -UseBasicParsing -TimeoutSec 600 `
                    -Headers @{ 'User-Agent' = 'ClowderAI-OfflineCache' }
                $downloaded = $true
                break
            } catch {
                if ($attempt -eq 3) { throw "Download failed for ${Uri}: $($_.Exception.Message)" }
                Write-Warn "Download attempt $attempt failed; retrying"
            }
        }
        if (-not $downloaded -or -not (Test-Path -LiteralPath $temporary -PathType Leaf)) {
            throw "Download produced no file: $Uri"
        }
        $item = Get-Item -LiteralPath $temporary
        if ($SizeBytes -gt 0 -and $item.Length -ne $SizeBytes) {
            throw "Downloaded size mismatch for ${Uri}: expected $SizeBytes, got $($item.Length)"
        }
        $actualSha256 = Get-ClowderFileSha256 $temporary
        if ($Sha256 -and $actualSha256 -ne $Sha256.ToLowerInvariant()) {
            throw "Downloaded SHA-256 mismatch for ${Uri}: expected $Sha256, got $actualSha256"
        }
        if ($Sha512Base64) {
            $actualSha512 = Get-ClowderFileSha512Base64 $temporary
            if ($actualSha512 -ne $Sha512Base64) {
                throw "Downloaded SHA-512 mismatch for $Uri"
            }
        }
        if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Force }
        Move-Item -LiteralPath $temporary -Destination $dest -ErrorAction Stop
        return [pscustomobject]@{ Path = $dest; SizeBytes = $item.Length; Sha256 = $actualSha256 }
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
}

function Copy-ClowderAssetFile {
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Destination,
        [Parameter(Mandatory)][long]$SizeBytes,
        [Parameter(Mandatory)][string]$Sha256
    )
    $sourceFull = [IO.Path]::GetFullPath($Source)
    $destFull = [IO.Path]::GetFullPath($Destination)
    if ($sourceFull -ieq $destFull) { return }
    $temp = Join-Path (Split-Path -Parent $destFull) ('.' + [IO.Path]::GetFileName($destFull) + '.copy-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Copy-Item -LiteralPath $sourceFull -Destination $temp -Force
        $item = Get-Item -LiteralPath $temp
        if ($item.Length -ne $SizeBytes -or (Get-ClowderFileSha256 $temp) -ne $Sha256) {
            throw "Copied asset failed verification: $sourceFull"
        }
        if (Test-Path -LiteralPath $destFull) { Remove-Item -LiteralPath $destFull -Force }
        Move-Item -LiteralPath $temp -Destination $destFull -ErrorAction Stop
    } finally {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
}

function Test-ClowderFileMatches {
    param([string]$Path, [long]$SizeBytes, [string]$Sha256)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $item = Get-Item -LiteralPath $Path
    if ($item.Length -ne $SizeBytes) { return $false }
    return ((Get-ClowderFileSha256 $Path) -eq $Sha256.ToLowerInvariant())
}

$candidateDirs = New-Object System.Collections.ArrayList
function Add-ClowderCandidateDir {
    param([string]$Directory)
    if ([string]::IsNullOrWhiteSpace($Directory)) { return }
    try { $full = ConvertTo-ClowderFullPath $Directory } catch { return }
    if (-not (Test-Path -LiteralPath $full -PathType Container)) { return }
    foreach ($existing in $candidateDirs) {
        if ($existing -ieq $full) { return }
    }
    [void]$candidateDirs.Add($full)
}
Add-ClowderCandidateDir $OutDir
Add-ClowderCandidateDir $CacheDir
Add-ClowderCandidateDir $env:CLOWDER_OFFLINE_CACHE
Add-ClowderCandidateDir $env:CLOWDER_MIDDLEWARE_CACHE
Add-ClowderCandidateDir $env:electron_config_cache
if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    Add-ClowderCandidateDir (Join-Path (Join-Path $env:LOCALAPPDATA 'electron') 'Cache')
}

Write-Step 'Redis locked archive'
$lock = Read-ClowderJsonFile (Join-Path (Join-Path $script:ProjectRoot 'desktop') 'runtime-middleware.json')
$redisName = [string]$lock.redis.archiveFile
$redisSize = [long]$lock.redis.archiveBytes
$redisSha = [string]$lock.redis.archiveSha256.ToLowerInvariant()
$redisTarget = Join-Path $OutDir $redisName
$redisSource = $null
if (Test-ClowderFileMatches -Path $redisTarget -SizeBytes $redisSize -Sha256 $redisSha) {
    $redisSource = $redisTarget
    Write-Ok "Reusing verified Redis archive: $redisTarget"
} else {
    foreach ($dir in $candidateDirs) {
        foreach ($candidate in @((Join-Path $dir $redisName), (Join-Path (Join-Path $dir 'redis') $redisName))) {
            if (Test-ClowderFileMatches -Path $candidate -SizeBytes $redisSize -Sha256 $redisSha) {
                $redisSource = $candidate
                break
            }
        }
        if ($redisSource) { break }
    }
    if ($redisSource) {
        Copy-ClowderAssetFile -Source $redisSource -Destination $redisTarget -SizeBytes $redisSize -Sha256 $redisSha
        Write-Ok "Reused verified Redis archive from $redisSource"
    } else {
        Write-Host "  Downloading $($lock.redis.downloadUrl)"
        [void](Invoke-ClowderDownload -Uri ([string]$lock.redis.downloadUrl) -Destination $redisTarget `
            -Sha256 $redisSha -SizeBytes $redisSize)
        Write-Ok "Downloaded and verified Redis archive: $redisSha"
    }
}
if (-not (Test-ClowderFileMatches -Path $redisTarget -SizeBytes $redisSize -Sha256 $redisSha)) {
    throw 'Redis archive verification failed after preparation'
}

Write-Step 'Electron locked archive'
$electronVersion = Get-ClowderElectronVersion -ProjectRoot $script:ProjectRoot
$electronName = "electron-v$electronVersion-win32-x64.zip"
$electronTarget = Join-Path $OutDir $electronName
$electronKey = ((& node $offlineCacheTool electron-key --version $electronVersion 2>$null | Out-String).Trim())
if ($LASTEXITCODE -ne 0 -or $electronKey -notmatch '^[0-9a-f]{64}$') {
    throw 'Could not compute the Electron cache key'
}
$electronExpectedSha = $null
$shasumUrl = "https://github.com/electron/electron/releases/download/v$electronVersion/SHASUMS256.txt"
try {
    $response = Invoke-WebRequest -Uri $shasumUrl -UseBasicParsing -TimeoutSec 60 -Headers @{ 'User-Agent' = 'ClowderAI-OfflineCache' }
    $shasumText = if ($response.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($response.Content) } else { [string]$response.Content }
    $escapedName = [regex]::Escape($electronName)
    foreach ($line in ($shasumText -split "`r?`n")) {
        if ($line -match ('^([0-9a-fA-F]{64})\s+\*?' + $escapedName + '\s*$')) {
            $electronExpectedSha = $Matches[1].ToLowerInvariant()
            break
        }
    }
} catch {
    Write-Warn "Could not fetch Electron SHASUMS256.txt: $($_.Exception.Message)"
}
if (-not $electronExpectedSha) {
    foreach ($dir in $candidateDirs) {
        $checksums = Join-Path $dir 'checksums.json'
        if (-not (Test-Path -LiteralPath $checksums -PathType Leaf)) { continue }
        try {
            $manifest = Read-ClowderJsonFile $checksums
            if ($manifest.electron -and [string]$manifest.electron.version -eq $electronVersion -and
                $manifest.electron.sha256 -match '^[0-9a-fA-F]{64}$') {
                $electronExpectedSha = ([string]$manifest.electron.sha256).ToLowerInvariant()
                Write-Warn "Using Electron SHA-256 from existing checksums.json in $dir"
                break
            }
        } catch {}
    }
}
if (-not $electronExpectedSha) { throw 'Electron SHA-256 expectation could not be resolved' }

$electronSource = $null
$existingElectronSize = 0
if (Test-Path -LiteralPath $electronTarget -PathType Leaf) {
    $existingElectronSize = (Get-Item -LiteralPath $electronTarget).Length
}
$alreadyPreparedElectron = Test-ClowderFileMatches -Path $electronTarget -SizeBytes $existingElectronSize -Sha256 $electronExpectedSha
if ($alreadyPreparedElectron) {
    $electronSource = $electronTarget
    Write-Ok "Reusing verified Electron archive: $electronTarget"
} else {
    foreach ($dir in $candidateDirs) {
        $pathCandidates = @(
            (Join-Path (Join-Path $dir $electronKey) $electronName),
            (Join-Path $dir $electronName)
        )
        foreach ($candidate in $pathCandidates) {
            if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
            if ((Get-ClowderFileSha256 $candidate) -ne $electronExpectedSha) { continue }
            $verifyText = (& node $offlineCacheTool verify-electron --version $electronVersion --zip $candidate 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -eq 0) {
                $electronSource = $candidate
                break
            }
        }
        if ($electronSource) { break }
    }
    if ($electronSource) {
        $electronSize = (Get-Item -LiteralPath $electronSource).Length
        Copy-ClowderAssetFile -Source $electronSource -Destination $electronTarget -SizeBytes $electronSize -Sha256 $electronExpectedSha
        Write-Ok "Reused verified Electron archive from $electronSource"
    } else {
        $electronUrl = "https://github.com/electron/electron/releases/download/v$electronVersion/$electronName"
        Write-Host "  Downloading $electronUrl"
        [void](Invoke-ClowderDownload -Uri $electronUrl -Destination $electronTarget -Sha256 $electronExpectedSha)
        Write-Ok "Downloaded and verified Electron archive: $electronExpectedSha"
    }
}
$electronItem = Get-Item -LiteralPath $electronTarget
$verifyArgs = @('verify-electron', '--version', $electronVersion, '--zip', $electronTarget)
$electronVerifiedText = (& node $offlineCacheTool @verifyArgs 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw "Electron archive verification failed: $electronVerifiedText" }
$electronVerified = $electronVerifiedText | ConvertFrom-Json
if ([string]$electronVerified.sha256 -ne $electronExpectedSha) { throw 'Electron archive SHA-256 changed after preparation' }
$electronSha = [string]$electronVerified.sha256
$electronSize = [long]$electronVerified.sizeBytes

Write-Step 'winCodeSign pre-extracted Windows tools'
$winInfo = Get-ClowderWinCodeSignInfo
$winRelease = [string]$winInfo.release
$winMarkerName = [string]$winInfo.marker
$winExpectedSha512 = [string]$winInfo.sha512
$winTarget = Join-Path $OutDir $winRelease

function Test-PreparedWinCodeSign {
    param([string]$Directory)
    if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return $false }
    $markerPath = Join-Path $Directory $winMarkerName
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { return $false }
    try {
        $marker = Read-ClowderJsonFile $markerPath
        if ([string]$marker.release -ne $winRelease -or [string]$marker.sha512 -ne $winExpectedSha512) { return $false }
    } catch { return $false }
    return (Test-ClowderWinCodeSignDirectory $Directory)
}

$winStage = $null
$winTempArchive = $null
try {
    if (Test-PreparedWinCodeSign $winTarget) {
        Write-Ok "Reusing verified pre-extracted winCodeSign directory: $winTarget"
    } else {
        $copiedFrom = $null
        foreach ($dir in $candidateDirs) {
            $candidate = Join-Path $dir $winRelease
            if (Test-PreparedWinCodeSign $candidate) { $copiedFrom = $candidate; break }
        }
        $winStage = Join-Path $OutDir ('.winCodeSign-stage-' + [guid]::NewGuid().ToString('N'))
        if ($copiedFrom) {
            Copy-Item -LiteralPath $copiedFrom -Destination $winStage -Recurse -Force
            Write-Ok "Reused verified pre-extracted winCodeSign directory from $copiedFrom"
        } else {
            $archive = $null
            foreach ($dir in $candidateDirs) {
                foreach ($candidate in @(
                    (Join-Path $dir ($winRelease + '.7z')),
                    (Join-Path (Join-Path $dir 'winCodeSign') ($winRelease + '.7z'))
                )) {
                    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
                    if ((Get-ClowderFileSha512Base64 $candidate) -eq $winExpectedSha512) { $archive = $candidate; break }
                }
                if ($archive) { break }
            }
            if (-not $archive -and -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
                $builderWinDir = Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'electron-builder') 'Cache') 'winCodeSign'
                if (Test-Path -LiteralPath $builderWinDir -PathType Container) {
                    foreach ($candidate in (Get-ChildItem -LiteralPath $builderWinDir -File -Filter '*.7z')) {
                        if ((Get-ClowderFileSha512Base64 $candidate.FullName) -eq $winExpectedSha512) {
                            $archive = $candidate.FullName
                            break
                        }
                    }
                }
            }
            if ($archive) {
                Write-Host "  Using verified winCodeSign archive: $archive"
            } else {
                $winTempArchive = Join-Path $OutDir ('.' + $winRelease + '.download-' + [guid]::NewGuid().ToString('N') + '.7z')
                $winUrl = "https://github.com/electron-userland/electron-builder-binaries/releases/download/$winRelease/$winRelease.7z"
                Write-Host "  Downloading $winUrl"
                [void](Invoke-ClowderDownload -Uri $winUrl -Destination $winTempArchive -Sha512Base64 $winExpectedSha512)
                $archive = $winTempArchive
                Write-Ok 'Downloaded and verified winCodeSign archive'
            }
            New-Item -ItemType Directory -Path $winStage -Force | Out-Null
            # Windows bsdtar reads 7z and excludes the darwin/linux symlink payloads.
            & $tar -xf $archive -C $winStage '--exclude' 'darwin/*' '--exclude' 'linux/*' 2>$null
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $winStage 'rcedit-x64.exe') -PathType Leaf)) {
                Write-Warn 'tar.exe could not extract winCodeSign; trying 7za.exe'
                $sevenZip = $null
                $bundledSevenZip = Join-Path (Join-Path (Join-Path (Join-Path $script:ProjectRoot 'desktop') 'node_modules') '7zip-bin\win\x64') '7za.exe'
                if (Test-Path -LiteralPath $bundledSevenZip -PathType Leaf) { $sevenZip = $bundledSevenZip }
                if (-not $sevenZip) {
                    $sevenCommand = Get-Command 7za.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
                    if ($sevenCommand) { $sevenZip = $sevenCommand.Source }
                }
                if (-not $sevenZip) {
                    $sevenCommand = Get-Command 7z.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
                    if ($sevenCommand) { $sevenZip = $sevenCommand.Source }
                }
                if (-not $sevenZip) { throw 'winCodeSign extracted without the required Windows tools and 7za.exe is unavailable' }
                Remove-Item -LiteralPath $winStage -Recurse -Force
                New-Item -ItemType Directory -Path $winStage -Force | Out-Null
                & $sevenZip x $archive ("-o$winStage") '-x!darwin\*' '-x!linux\*' -y 2>$null
                if ($LASTEXITCODE -ne 0) { throw '7za.exe could not extract winCodeSign' }
            }
            $marker = [ordered]@{ release = $winRelease; sha512 = $winExpectedSha512 }
            Write-ClowderTextNoBom -Path (Join-Path $winStage $winMarkerName) -Text (($marker | ConvertTo-Json -Depth 4) + "`n")
        }
        if (-not (Test-PreparedWinCodeSign $winStage)) {
            throw 'Prepared winCodeSign directory is missing required tools or a valid marker'
        }
        if (Test-Path -LiteralPath $winTarget) { Remove-Item -LiteralPath $winTarget -Recurse -Force -ErrorAction Stop }
        Move-Item -LiteralPath $winStage -Destination $winTarget -ErrorAction Stop
        $winStage = $null
        Write-Ok "Prepared verified winCodeSign directory: $winTarget"
    }
} finally {
    if ($winStage -and (Test-Path -LiteralPath $winStage)) {
        Remove-Item -LiteralPath $winStage -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($winTempArchive -and (Test-Path -LiteralPath $winTempArchive)) {
        Remove-Item -LiteralPath $winTempArchive -Force -ErrorAction SilentlyContinue
    }
}

$winFiles = @(Get-ChildItem -LiteralPath $winTarget -Recurse -File -Force)
$winSize = 0
foreach ($file in $winFiles) { $winSize += $file.Length }

Write-Step 'pnpm locked tarball'
$manager = Get-ClowderRootPackageManager -ProjectRoot $script:ProjectRoot
$pnpmVersion = $manager.Version
$pnpmName = $manager.Tarball
$pnpmTarget = Join-Path $OutDir $pnpmName
$pnpmExpectedIntegrity = $null
$pnpmDownloadUrl = "https://registry.npmjs.org/pnpm/-/pnpm-$pnpmVersion.tgz"
try {
    $registry = Invoke-RestMethod -Uri "https://registry.npmjs.org/pnpm/$pnpmVersion" -TimeoutSec 60 `
        -Headers @{ 'User-Agent' = 'ClowderAI-OfflineCache' }
    if ($registry.dist.tarball) { $pnpmDownloadUrl = [string]$registry.dist.tarball }
    if ($registry.dist.integrity -and [string]$registry.dist.integrity -match '^sha512-(.+)$') {
        $pnpmExpectedIntegrity = [string]$registry.dist.integrity
    }
} catch {
    Write-Warn "Could not fetch pnpm registry metadata: $($_.Exception.Message)"
}

function Test-PnpmArchive {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    if ($pnpmExpectedIntegrity) {
        $actualIntegrity = 'sha512-' + (Get-ClowderFileSha512Base64 $Path)
        if ($actualIntegrity -ne $pnpmExpectedIntegrity) { return $false }
    }
    $packageText = (& $tar -xOf $Path 'package/package.json' 2>$null | Out-String)
    if ($LASTEXITCODE -ne 0 -or -not $packageText.Trim()) { return $false }
    try {
        $package = $packageText | ConvertFrom-Json
        return ([string]$package.name -eq 'pnpm' -and [string]$package.version -eq $pnpmVersion)
    } catch { return $false }
}

$pnpmSource = $null
if (Test-PnpmArchive $pnpmTarget) {
    $pnpmSource = $pnpmTarget
    Write-Ok "Reusing verified pnpm archive: $pnpmTarget"
} else {
    foreach ($dir in $candidateDirs) {
        $candidate = Join-Path $dir $pnpmName
        if (Test-PnpmArchive $candidate) { $pnpmSource = $candidate; break }
    }
    if ($pnpmSource) {
        $size = (Get-Item -LiteralPath $pnpmSource).Length
        $sha = Get-ClowderFileSha256 $pnpmSource
        Copy-ClowderAssetFile -Source $pnpmSource -Destination $pnpmTarget -SizeBytes $size -Sha256 $sha
        Write-Ok "Reused verified pnpm archive from $pnpmSource"
    } else {
        Write-Host "  Downloading $pnpmDownloadUrl"
        if ($pnpmExpectedIntegrity) {
            $expectedSha512Base64 = $pnpmExpectedIntegrity.Substring('sha512-'.Length)
            [void](Invoke-ClowderDownload -Uri $pnpmDownloadUrl -Destination $pnpmTarget -Sha512Base64 $expectedSha512Base64)
        } else {
            [void](Invoke-ClowderDownload -Uri $pnpmDownloadUrl -Destination $pnpmTarget)
        }
        if (-not (Test-PnpmArchive $pnpmTarget)) {
            Remove-Item -LiteralPath $pnpmTarget -Force -ErrorAction SilentlyContinue
            throw 'Downloaded pnpm archive failed name/version or integrity verification'
        }
        Write-Ok "Downloaded and verified pnpm $pnpmVersion archive"
    }
}
$pnpmItem = Get-Item -LiteralPath $pnpmTarget
$pnpmSha = Get-ClowderFileSha256 $pnpmTarget
$pnpmIntegrity = 'sha512-' + (Get-ClowderFileSha512Base64 $pnpmTarget)

Write-Step 'Node.js locked runtime archive'
$nodeName = [string]$lock.node.archiveFile
$nodeVersion = [string]$lock.node.version
$nodeSize = [long]$lock.node.archiveBytes
$nodeSha = [string]$lock.node.archiveSha256.ToLowerInvariant()
$nodeTarget = Join-Path $OutDir $nodeName
$nodeSource = $null
if (-not $nodeName -or $nodeSize -le 0 -or $nodeSha -notmatch '^[0-9a-f]{64}$') {
    throw 'Runtime middleware lock is missing the locked Node.js archive identity'
}
if (Test-ClowderFileMatches -Path $nodeTarget -SizeBytes $nodeSize -Sha256 $nodeSha) {
    $nodeSource = $nodeTarget
    Write-Ok "Reusing verified Node.js archive: $nodeTarget"
}
if (-not $nodeSource) {
    foreach ($dir in $candidateDirs) {
        $candidate = Join-Path $dir $nodeName
        if (Test-ClowderFileMatches -Path $candidate -SizeBytes $nodeSize -Sha256 $nodeSha) {
            $nodeSource = $candidate
            break
        }
    }
}
if ($nodeSource) {
    Copy-ClowderAssetFile -Source $nodeSource -Destination $nodeTarget -SizeBytes $nodeSize -Sha256 $nodeSha
    Write-Ok "Reused verified Node.js archive from $nodeSource"
} else {
    Write-Host "  Downloading $($lock.node.downloadUrl)"
    [void](Invoke-ClowderDownload -Uri ([string]$lock.node.downloadUrl) -Destination $nodeTarget `
        -Sha256 $nodeSha -SizeBytes $nodeSize)
    Write-Ok "Downloaded and verified Node.js archive: $nodeSha"
}
if (-not (Test-ClowderFileMatches -Path $nodeTarget -SizeBytes $nodeSize -Sha256 $nodeSha)) {
    throw 'Node.js archive verification failed after preparation'
}

Write-Step 'Write checksums.json'
$checksums = [ordered]@{
    schemaVersion = 1
    generatedAt = [DateTime]::UtcNow.ToString('o')
    redis = [ordered]@{
        file = $redisName
        version = [string]$lock.redis.version
        sizeBytes = $redisSize
        sha256 = $redisSha
    }
    electron = [ordered]@{
        file = $electronName
        version = $electronVersion
        sizeBytes = $electronSize
        sha256 = $electronSha
        cacheKey = $electronKey
        cacheRelativePath = ($electronKey + '\' + $electronName)
    }
    winCodeSign = [ordered]@{
        directory = $winRelease
        release = $winRelease
        marker = $winMarkerName
        sha512 = $winExpectedSha512
        directoryFiles = $winFiles.Count
        directorySizeBytes = $winSize
    }
    pnpm = [ordered]@{
        file = $pnpmName
        version = $pnpmVersion
        sizeBytes = $pnpmItem.Length
        sha256 = $pnpmSha
        integrity = $pnpmIntegrity
    }
    node = [ordered]@{
        file = $nodeName
        version = $nodeVersion
        sizeBytes = $nodeSize
        sha256 = $nodeSha
    }
}
$checksumsPath = Join-Path $OutDir 'checksums.json'
Write-ClowderTextNoBom -Path $checksumsPath -Text (($checksums | ConvertTo-Json -Depth 8) + "`n")

$electronCheckArgs = @('verify-electron', '--version', $electronVersion, '--zip', $electronTarget, '--checksums', $checksumsPath)
$electronCheckText = (& node $offlineCacheTool @electronCheckArgs 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw "Final Electron checksum verification failed: $electronCheckText" }
[void](Assert-ClowderChecksumEntry -CacheDir $OutDir -Kind 'redis' -Path $redisTarget -SizeBytes $redisSize -Sha256 $redisSha)
[void](Assert-ClowderChecksumEntry -CacheDir $OutDir -Kind 'pnpm' -Path $pnpmTarget -SizeBytes $pnpmItem.Length -Sha256 $pnpmSha)
[void](Assert-ClowderChecksumEntry -CacheDir $OutDir -Kind 'node' -Path $nodeTarget -SizeBytes $nodeSize -Sha256 $nodeSha)
Write-Ok 'All asset hashes match checksums.json'

$zipResult = $null
if ($zipFullPath) {
    Write-Step 'Create single offline zip'
    $zipParent = Split-Path -Parent $zipFullPath
    if ($zipParent -and -not (Test-Path -LiteralPath $zipParent -PathType Container)) {
        New-Item -ItemType Directory -Path $zipParent -Force | Out-Null
    }
    $tempZip = $zipFullPath + '.tmp-' + [guid]::NewGuid().ToString('N') + '.zip'
    try {
        # Archive only the reusable flat cache, never _work or _tools copies.
        $zipItems = @('checksums.json', $redisName, $electronName, $pnpmName, $nodeName, $winRelease)
        & $tar -a -c -f $tempZip -C $OutDir @zipItems 2>$null
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tempZip -PathType Leaf)) {
            Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $zipFullPath) { Remove-Item -LiteralPath $zipFullPath -Force }
            $zipPaths = @()
            foreach ($item in $zipItems) { $zipPaths += (Join-Path $OutDir $item) }
            Compress-Archive -Path $zipPaths -DestinationPath $tempZip -CompressionLevel Optimal
        }
        $entries = @(& $tar -tf $tempZip 2>$null)
        if ($LASTEXITCODE -ne 0 -or -not ($entries -match '(^|/)checksums\.json$') -or
            -not ($entries -match 'winCodeSign-2\.6\.0/rcedit-x64\.exe$') -or
            -not ($entries -match ([regex]::Escape($redisName) + '$')) -or
            -not ($entries -match ([regex]::Escape($electronName) + '$')) -or
            -not ($entries -match ([regex]::Escape($pnpmName) + '$')) -or
            -not ($entries -match ([regex]::Escape($nodeName) + '$'))) {
            throw 'Offline zip is missing required cache content'
        }
        if ($entries -match '(^|/)\.?(_work|_tools)(/|$)') {
            throw 'Offline zip must not contain ephemeral _work or _tools caches'
        }
        if (Test-Path -LiteralPath $zipFullPath -PathType Container) { throw "-ZipPath is a directory: $zipFullPath" }
        if (Test-Path -LiteralPath $zipFullPath) { Remove-Item -LiteralPath $zipFullPath -Force }
        Move-Item -LiteralPath $tempZip -Destination $zipFullPath -ErrorAction Stop
        $zipItem = Get-Item -LiteralPath $zipFullPath
        $zipResult = [pscustomobject]@{ Path = $zipFullPath; SizeBytes = $zipItem.Length; Sha256 = (Get-ClowderFileSha256 $zipFullPath) }
    } finally {
        Remove-Item -LiteralPath $tempZip -Force -ErrorAction SilentlyContinue
    }
}

Write-Host ''
Write-Host 'Offline cache ready' -ForegroundColor Green
Write-Host "  Directory: $OutDir"
Write-Host "  Redis:       $redisName | $redisSize bytes | sha256=$redisSha"
Write-Host "  Electron:    $electronName | $electronSize bytes | sha256=$electronSha | cacheKey=$electronKey"
Write-Host "  winCodeSign: $winRelease | $($winFiles.Count) files / $winSize bytes | sha512=$winExpectedSha512"
Write-Host "  pnpm:        $pnpmName | $($pnpmItem.Length) bytes | sha256=$pnpmSha"
Write-Host "  node:        $nodeName | $nodeSize bytes | sha256=$nodeSha"
Write-Host "  checksums:   $checksumsPath"
if ($zipResult) {
    Write-Host "  Zip:         $($zipResult.Path) | $($zipResult.SizeBytes) bytes | sha256=$($zipResult.Sha256)"
}
exit 0
