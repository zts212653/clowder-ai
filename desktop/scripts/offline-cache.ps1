# Shared offline-cache helpers for the Windows desktop build.
# Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less scripts as ANSI.

$script:ClowderOfflineToolsDir = $PSScriptRoot

function ConvertTo-ClowderFullPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
    return [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

function Write-ClowderTextNoBom {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Text
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

function Get-ClowderFileSha256 {
    param([Parameter(Mandatory)][string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Test-ClowderFileMatches {
    param([string]$Path, [long]$SizeBytes, [string]$Sha256)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $item = Get-Item -LiteralPath $Path
    if ($item.Length -ne $SizeBytes) { return $false }
    return ((Get-ClowderFileSha256 $Path) -eq $Sha256.ToLowerInvariant())
}

function Get-ClowderFileSha512Base64 {
    param([Parameter(Mandatory)][string]$Path)
    $algorithm = [Security.Cryptography.SHA512]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try {
        return [Convert]::ToBase64String($algorithm.ComputeHash($stream))
    } finally {
        $stream.Dispose()
        $algorithm.Dispose()
    }
}

function Resolve-ClowderOfflineCacheDir {
    param(
        [string]$OfflineCacheDir,
        [string]$MiddlewareCacheDir
    )
    if (-not [string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
        return ConvertTo-ClowderFullPath $OfflineCacheDir
    }
    if (-not [string]::IsNullOrWhiteSpace($env:CLOWDER_OFFLINE_CACHE)) {
        return ConvertTo-ClowderFullPath $env:CLOWDER_OFFLINE_CACHE
    }
    # A legacy middleware cache can supply the same flat layout. This keeps
    # existing -MiddlewareCacheDir/CLOWDER_MIDDLEWARE_CACHE callers working.
    if (-not [string]::IsNullOrWhiteSpace($MiddlewareCacheDir)) {
        return ConvertTo-ClowderFullPath $MiddlewareCacheDir
    }
    if (-not [string]::IsNullOrWhiteSpace($env:CLOWDER_MIDDLEWARE_CACHE)) {
        return ConvertTo-ClowderFullPath $env:CLOWDER_MIDDLEWARE_CACHE
    }
    return $null
}

function Resolve-ClowderMiddlewareCacheDir {
    param(
        [string]$OfflineCacheDir,
        [string]$MiddlewareCacheDir
    )
    if (-not [string]::IsNullOrWhiteSpace($MiddlewareCacheDir)) {
        return ConvertTo-ClowderFullPath $MiddlewareCacheDir
    }
    if (-not [string]::IsNullOrWhiteSpace($env:CLOWDER_MIDDLEWARE_CACHE)) {
        return ConvertTo-ClowderFullPath $env:CLOWDER_MIDDLEWARE_CACHE
    }
    if (-not [string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
        return $OfflineCacheDir
    }
    return $null
}

function Test-ClowderDirectoryWritable {
    param([Parameter(Mandatory)][string]$Path)
    try {
        $fullPath = ConvertTo-ClowderFullPath $Path
        if (-not (Test-Path -LiteralPath $fullPath -PathType Container)) {
            New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
        }
        $probe = Join-Path $fullPath ('.clowder-write-probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
        try {
            [IO.File]::WriteAllText($probe, 'ok', [Text.UTF8Encoding]::new($false))
            return $true
        } finally {
            Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        }
    } catch {
        return $false
    }
}

function Get-ClowderWorkRoot {
    param(
        [string]$OfflineCacheDir,
        [string]$ProjectRoot
    )
    if ($OfflineCacheDir -and (Test-Path -LiteralPath $OfflineCacheDir -PathType Container)) {
        $candidate = Join-Path $OfflineCacheDir '_work'
        if (Test-ClowderDirectoryWritable $candidate) {
            return ConvertTo-ClowderFullPath $candidate
        }
    }
    $base = $env:LOCALAPPDATA
    if ([string]::IsNullOrWhiteSpace($base)) { $base = [IO.Path]::GetTempPath() }
    $fallback = Join-Path $base 'clowder-build-tools\work'
    if (Test-ClowderDirectoryWritable $fallback) {
        return ConvertTo-ClowderFullPath $fallback
    }
    $tempFallback = Join-Path ([IO.Path]::GetTempPath()) 'clowder-build-work'
    if (Test-ClowderDirectoryWritable $tempFallback) {
        return ConvertTo-ClowderFullPath $tempFallback
    }
    return $null
}

function Read-ClowderJsonFile {
    param([Parameter(Mandatory)][string]$Path)
    $text = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    return ($text | ConvertFrom-Json)
}

function Get-ClowderRootPackageManager {
    param([Parameter(Mandatory)][string]$ProjectRoot)
    $packagePath = Join-Path $ProjectRoot 'package.json'
    if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) {
        throw "Root package.json is missing: $packagePath"
    }
    $package = Read-ClowderJsonFile $packagePath
    $declared = [string]$package.packageManager
    if ($declared -notmatch '^pnpm@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$') {
        throw "Root package.json must declare packageManager as pnpm@<version>; got '$declared'"
    }
    $version = $Matches[1]
    return [pscustomobject]@{
        Version = $version
        Tarball = "pnpm-$version.tgz"
    }
}

function Get-ClowderElectronVersion {
    param([Parameter(Mandatory)][string]$ProjectRoot)
    $packagePath = Join-Path (Join-Path $ProjectRoot 'desktop') 'package.json'
    if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) {
        throw "Desktop package.json is missing: $packagePath"
    }
    $package = Read-ClowderJsonFile $packagePath
    $version = $null
    if ($package.devDependencies) {
        $devProperty = $package.devDependencies.PSObject.Properties['electron']
        if ($devProperty) { $version = [string]$devProperty.Value }
    }
    if (-not $version -and $package.dependencies) {
        $depProperty = $package.dependencies.PSObject.Properties['electron']
        if ($depProperty) { $version = [string]$depProperty.Value }
    }
    if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
        throw "desktop/package.json must pin an exact Electron version; got '$version'"
    }
    return $version
}

function Get-ClowderNodeVersion {
    $command = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) {
        $command = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if (-not $command) { return $null }
    $output = (& $command.Source --version 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $output -notmatch '^v([0-9]+)\.') { return $null }
    return $output
}

function Get-ClowderPnpmVersion {
    $command = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { return $null }
    $output = (& $command.Source --version 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { return $null }
    if ($output -match '([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)') {
        return $Matches[1]
    }
    return $null
}

function Enable-ClowderNodeSystemCa {
    param([Parameter(Mandatory)][string]$NodeVersion)
    $normalized = $NodeVersion.Trim().TrimStart('v')
    $parts = $normalized.Split('.')
    if ($parts.Count -lt 1) { return $false }
    $major = 0
    if (-not [int]::TryParse($parts[0], [ref]$major) -or $major -lt 24) { return $false }
    $existing = [string]$env:NODE_OPTIONS
    if ($existing -match '(^|\s)--use-(?:system|bundled|openssl)-ca(?=\s|$)') { return $false }
    if (-not [string]::IsNullOrWhiteSpace($env:NODE_EXTRA_CA_CERTS)) { return $false }
    $env:NODE_OPTIONS = (($existing.Trim() + ' --use-system-ca').Trim())
    return $true
}

function Get-ClowderChecksumEntry {
    param(
        [string]$CacheDir,
        [Parameter(Mandatory)][string]$Kind
    )
    if ([string]::IsNullOrWhiteSpace($CacheDir)) { return $null }
    $checksumPath = Join-Path $CacheDir 'checksums.json'
    if (-not (Test-Path -LiteralPath $checksumPath -PathType Leaf)) { return $null }
    $manifest = Read-ClowderJsonFile $checksumPath
    $property = $manifest.PSObject.Properties[$Kind]
    if (-not $property -or $null -eq $property.Value) {
        throw "checksums.json has no '$Kind' entry"
    }
    return $property.Value
}

function Assert-ClowderChecksumEntry {
    param(
        [string]$CacheDir,
        [Parameter(Mandatory)][string]$Kind,
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][long]$SizeBytes,
        [Parameter(Mandatory)][string]$Sha256
    )
    $entry = Get-ClowderChecksumEntry -CacheDir $CacheDir -Kind $Kind
    if ($null -eq $entry) { return $null }
    if ($entry.PSObject.Properties['file'] -and $entry.file) {
        if ([string]$entry.file -ne [IO.Path]::GetFileName($Path)) {
            throw "checksums.json '$Kind' file mismatch: expected $($entry.file), got $([IO.Path]::GetFileName($Path))"
        }
    }
    if ($entry.PSObject.Properties['sizeBytes'] -and $null -ne $entry.sizeBytes) {
        if ([long]$entry.sizeBytes -ne $SizeBytes) {
            throw "checksums.json '$Kind' size mismatch: expected $($entry.sizeBytes), got $SizeBytes"
        }
    }
    if ($entry.PSObject.Properties['sha256'] -and [string]$entry.sha256) {
        if ([string]$entry.sha256.ToLowerInvariant() -ne $Sha256.ToLowerInvariant()) {
            throw "checksums.json '$Kind' SHA-256 mismatch: expected $($entry.sha256), got $Sha256"
        }
    }
    return $entry
}

function Get-ClowderTarCommand {
    $command = Get-Command tar.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { return $null }
    return $command.Source
}

function Get-ClowderPnpmArchiveInfo {
    param(
        [Parameter(Mandatory)][string]$ProjectRoot,
        [string]$OfflineCacheDir
    )
    $manager = Get-ClowderRootPackageManager -ProjectRoot $ProjectRoot
    if ([string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
        throw 'No offline cache directory is configured for the locked pnpm archive'
    }
    $archive = Join-Path $OfflineCacheDir $manager.Tarball
    if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
        throw "Locked pnpm archive is missing: $archive"
    }
    $item = Get-Item -LiteralPath $archive
    $sha256 = Get-ClowderFileSha256 $archive
    $checksum = Assert-ClowderChecksumEntry -CacheDir $OfflineCacheDir -Kind 'pnpm' -Path $archive -SizeBytes $item.Length -Sha256 $sha256
    $tar = Get-ClowderTarCommand
    if (-not $tar) { throw 'tar.exe is required to inspect the locked pnpm archive' }
    $packageText = (& $tar -xOf $archive 'package/package.json' 2>$null | Out-String)
    if ($LASTEXITCODE -ne 0 -or -not $packageText.Trim()) {
        throw "Could not read package/package.json from $archive"
    }
    $package = $packageText | ConvertFrom-Json
    if ([string]$package.name -ne 'pnpm' -or [string]$package.version -ne $manager.Version) {
        throw "pnpm archive must contain pnpm@$($manager.Version); got $($package.name)@$($package.version)"
    }
    return [pscustomobject]@{
        Version = $manager.Version
        Path = $archive
        SizeBytes = $item.Length
        Sha256 = $sha256
        Checksum = $checksum
    }
}

function Add-ClowderPathPrefix {
    param([Parameter(Mandatory)][string]$Directory)
    $full = ConvertTo-ClowderFullPath $Directory
    $entries = @($env:PATH -split ';')
    if ($entries.Count -gt 0 -and $entries[0].TrimEnd('\') -ieq $full) { return }
    $env:PATH = "$full$([IO.Path]::PathSeparator)$env:PATH"
}

function Ensure-ClowderLocalPnpm {
    param(
        [Parameter(Mandatory)][string]$ProjectRoot,
        [string]$OfflineCacheDir
    )
    $manager = Get-ClowderRootPackageManager -ProjectRoot $ProjectRoot
    $current = Get-ClowderPnpmVersion
    if ($current -eq $manager.Version) {
        $command = Get-Command pnpm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        return [pscustomobject]@{
            Version = $current
            Command = if ($command) { $command.Source } else { 'pnpm' }
            ToolDirectory = $null
            Bootstrapped = $false
            UsedOfflineArchive = $false
            ArchivePath = $null
        }
    }
    if ([string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
        throw "pnpm $current does not match locked pnpm $($manager.Version); provide -OfflineCacheDir containing $($manager.Tarball)"
    }
    $archiveInfo = Get-ClowderPnpmArchiveInfo -ProjectRoot $ProjectRoot -OfflineCacheDir $OfflineCacheDir
    $archive = $archiveInfo.Path

    $toolCandidates = @()
    $toolCandidates += (Join-Path $OfflineCacheDir ("_tools\pnpm-" + $manager.Version))
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $toolCandidates += (Join-Path $env:LOCALAPPDATA ("clowder-build-tools\pnpm-" + $manager.Version))
    }
    foreach ($toolDir in $toolCandidates) {
        $cmdPath = Join-Path $toolDir 'pnpm.cmd'
        $packagePath = Join-Path (Join-Path $toolDir 'package') 'package.json'
        $entryPath = Join-Path (Join-Path $toolDir 'package\bin') 'pnpm.cjs'
        if (-not (Test-Path -LiteralPath $cmdPath -PathType Leaf) -or
            -not (Test-Path -LiteralPath $packagePath -PathType Leaf) -or
            -not (Test-Path -LiteralPath $entryPath -PathType Leaf)) { continue }
        try {
            $cachedPackage = Read-ClowderJsonFile $packagePath
            if ([string]$cachedPackage.version -ne $manager.Version) { continue }
            $reported = (& $cmdPath --version 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or $reported -ne $manager.Version) { continue }
        } catch {
            continue
        }
        Add-ClowderPathPrefix $toolDir
        return [pscustomobject]@{
            Version = $manager.Version
            Command = $cmdPath
            ToolDirectory = $toolDir
            Bootstrapped = $false
            UsedOfflineArchive = $false
            ArchivePath = $archive
        }
    }

    $tar = Get-ClowderTarCommand
    if (-not $tar) { throw 'tar.exe is required to bootstrap the locked pnpm archive' }
    $bases = @((Join-Path $OfflineCacheDir '_tools'))
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $bases += (Join-Path $env:LOCALAPPDATA 'clowder-build-tools')
    }
    $lastError = $null
    foreach ($base in $bases) {
        if (-not (Test-ClowderDirectoryWritable $base)) { continue }
        $targetDir = Join-Path $base ("pnpm-" + $manager.Version)
        $stageDir = Join-Path $base ('.pnpm-stage-' + [guid]::NewGuid().ToString('N'))
        try {
            New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
            & $tar -xzf $archive -C $stageDir 2>$null
            if ($LASTEXITCODE -ne 0) { throw "Could not extract $archive with tar.exe" }
            $stagedPackagePath = Join-Path (Join-Path $stageDir 'package') 'package.json'
            $stagedEntryPath = Join-Path (Join-Path $stageDir 'package\bin') 'pnpm.cjs'
            if (-not (Test-Path -LiteralPath $stagedPackagePath -PathType Leaf) -or
                -not (Test-Path -LiteralPath $stagedEntryPath -PathType Leaf)) {
                throw "pnpm archive is missing package/package.json or package/bin/pnpm.cjs: $archive"
            }
            $stagedPackage = Read-ClowderJsonFile $stagedPackagePath
            if ([string]$stagedPackage.version -ne $manager.Version) {
                throw "pnpm archive version mismatch: expected $($manager.Version), got $($stagedPackage.version)"
            }
            $shim = @('@echo off', 'setlocal', 'node "%~dp0package\bin\pnpm.cjs" %*') -join "`r`n"
            [IO.File]::WriteAllText((Join-Path $stageDir 'pnpm.cmd'), ($shim + "`r`n"), [Text.Encoding]::ASCII)
            if (Test-Path -LiteralPath $targetDir) {
                Remove-Item -LiteralPath $targetDir -Recurse -Force -ErrorAction Stop
            }
            Move-Item -LiteralPath $stageDir -Destination $targetDir -ErrorAction Stop
            Add-ClowderPathPrefix $targetDir
            $cmdPath = Join-Path $targetDir 'pnpm.cmd'
            $reported = (& $cmdPath --version 2>$null | Out-String).Trim()
            if ($LASTEXITCODE -ne 0 -or $reported -ne $manager.Version) {
                throw "Bootstrapped pnpm did not report locked version $($manager.Version); got '$reported'"
            }
            return [pscustomobject]@{
                Version = $manager.Version
                Command = $cmdPath
                ToolDirectory = $targetDir
                Bootstrapped = $true
                UsedOfflineArchive = $true
                ArchivePath = $archive
            }
        } catch {
            $lastError = $_.Exception.Message
        } finally {
            if (Test-Path -LiteralPath $stageDir) {
                Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
    throw "Could not bootstrap pnpm $($manager.Version) from $archive. $lastError"
}

function Invoke-ClowderNodeTool {
    param(
        [Parameter(Mandatory)][string]$ScriptPath,
        [Parameter(Mandatory)][string[]]$Arguments
    )
    $output = (& node $ScriptPath @Arguments 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw $output
    }
    return $output
}

function Initialize-ClowderOfflineEnvironment {
    param(
        [Parameter(Mandatory)][string]$ProjectRoot,
        [string]$OfflineCacheDir
    )
    $nodeVersion = Get-ClowderNodeVersion
    if (-not $nodeVersion) { throw 'Node.js is not available on PATH' }
    $caInjected = Enable-ClowderNodeSystemCa -NodeVersion $nodeVersion
    $pnpm = Ensure-ClowderLocalPnpm -ProjectRoot $ProjectRoot -OfflineCacheDir $OfflineCacheDir
    $electronVersion = Get-ClowderElectronVersion -ProjectRoot $ProjectRoot
    $result = [ordered]@{
        NodeVersion = $nodeVersion
        CaInjected = $caInjected
        Pnpm = $pnpm
        OfflineCacheDir = $OfflineCacheDir
        WorkRoot = $null
        ElectronCacheRoot = $null
        ElectronCacheKey = $null
        ElectronCachePath = $null
        ElectronSeeded = $false
        BuilderCache = $env:ELECTRON_BUILDER_CACHE
    }

    if (-not [string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
        $env:CLOWDER_OFFLINE_CACHE = $OfflineCacheDir
        $workRoot = Get-ClowderWorkRoot -OfflineCacheDir $OfflineCacheDir -ProjectRoot $ProjectRoot
        if (-not $workRoot) { throw 'No writable work cache directory is available' }
        $result.WorkRoot = $workRoot
        $electronCacheRoot = Join-Path $workRoot 'electron-cache'
        if (-not (Test-ClowderDirectoryWritable $electronCacheRoot)) {
            throw "Electron cache directory is not writable: $electronCacheRoot"
        }
        $env:electron_config_cache = $electronCacheRoot
        $result.ElectronCacheRoot = $electronCacheRoot
        $electronZipName = "electron-v$electronVersion-win32-x64.zip"
        $electronZip = Join-Path $OfflineCacheDir $electronZipName
        if (Test-Path -LiteralPath $electronZip -PathType Leaf) {
            $tool = Join-Path $script:ClowderOfflineToolsDir 'offline-cache.mjs'
            $seedArgs = @('seed-electron', '--version', $electronVersion, '--zip', $electronZip, '--cache-root', $electronCacheRoot)
            $checksumsPath = Join-Path $OfflineCacheDir 'checksums.json'
            if (Test-Path -LiteralPath $checksumsPath -PathType Leaf) {
                $seedArgs += @('--checksums', $checksumsPath)
            }
            $seedJson = Invoke-ClowderNodeTool -ScriptPath $tool -Arguments $seedArgs
            $seed = $seedJson | ConvertFrom-Json
            $result.ElectronCacheKey = [string]$seed.cacheKey
            $result.ElectronCachePath = [string]$seed.cachePath
            $result.ElectronSeeded = [bool]$seed.seeded
            Write-Host "  Electron cache seeded: $($seed.cacheKey) (copied=$($seed.seeded))" -ForegroundColor Cyan
        } else {
            Write-Host "  Electron offline archive not found; existing cache/download path will be used" -ForegroundColor Yellow
        }

        if ([string]::IsNullOrWhiteSpace($env:ELECTRON_BUILDER_CACHE)) {
            $builderCache = Join-Path $workRoot 'electron-builder'
            if (-not (Test-ClowderDirectoryWritable $builderCache)) {
                throw "electron-builder cache directory is not writable: $builderCache"
            }
            $env:ELECTRON_BUILDER_CACHE = $builderCache
        }
    } elseif ([string]::IsNullOrWhiteSpace($env:ELECTRON_BUILDER_CACHE)) {
        $defaultBuilderCache = Join-Path (Join-Path $env:LOCALAPPDATA 'electron-builder') 'Cache'
        if (-not (Test-ClowderDirectoryWritable $defaultBuilderCache)) {
            $workRoot = Get-ClowderWorkRoot -OfflineCacheDir $OfflineCacheDir -ProjectRoot $ProjectRoot
            if (-not $workRoot) { throw 'Default electron-builder cache is not writable and no fallback is available' }
            $builderCache = Join-Path $workRoot 'electron-builder'
            if (-not (Test-ClowderDirectoryWritable $builderCache)) { throw "Fallback electron-builder cache is not writable: $builderCache" }
            $env:ELECTRON_BUILDER_CACHE = $builderCache
        }
    }
    $result.BuilderCache = $env:ELECTRON_BUILDER_CACHE
    return [pscustomobject]$result
}

function Find-ClowderInnoSetup {
    $candidates = @(
        (Join-Path (Join-Path $env:ProgramFiles 'Inno Setup 7') 'ISCC.exe'),
        (Join-Path (Join-Path $env:ProgramFiles 'Inno Setup 6') 'ISCC.exe')
    )
    if (-not [string]::IsNullOrWhiteSpace(${env:ProgramFiles(x86)})) {
        $candidates += (Join-Path (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6') 'ISCC.exe')
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $candidates += (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') 'Inno Setup 6') 'ISCC.exe')
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    $command = Get-Command iscc.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { return $command.Source }
    return $null
}

function Get-ClowderWinCodeSignInfo {
    $tool = Join-Path $script:ClowderOfflineToolsDir 'offline-cache.mjs'
    $json = Invoke-ClowderNodeTool -ScriptPath $tool -Arguments @('win-codesign-info')
    return ($json | ConvertFrom-Json)
}

function Test-ClowderWinCodeSignDirectory {
    param([Parameter(Mandatory)][string]$Directory)
    $tool = Join-Path $script:ClowderOfflineToolsDir 'prewarm-win-codesign.mjs'
    $output = (& node $tool --check-dir $Directory 2>&1 | Out-String).Trim()
    return ($LASTEXITCODE -eq 0)
}

function Test-ClowderRceditCanCommit {
    param([string]$RceditPath)
    if ([string]::IsNullOrWhiteSpace($RceditPath) -or -not (Test-Path -LiteralPath $RceditPath -PathType Leaf)) {
        return $false
    }
    $probeRoot = Join-Path ([IO.Path]::GetTempPath()) ('clowder-rcedit-probe-' + [guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Path $probeRoot -Force | Out-Null
        $source = Join-Path (Join-Path $env:SystemRoot 'System32') 'hostname.exe'
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
            $source = Join-Path (Join-Path $env:SystemRoot 'System32') 'cmd.exe'
        }
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { return $false }
        $target = Join-Path $probeRoot 'probe.exe'
        Copy-Item -LiteralPath $source -Destination $target -Force
        $output = (& $RceditPath $target --set-version-string FileDescription 'Clowder Build Probe' `
            --set-file-version 1.2.3 --set-product-version 1.2.3.0 2>&1 | Out-String)
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    } finally {
        Remove-Item -LiteralPath $probeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-ClowderOfflinePreflight {
    param(
        [Parameter(Mandatory)][string]$ProjectRoot,
        [string]$OfflineCacheDir,
        [switch]$SkipInstaller
    )
    $checks = New-Object System.Collections.ArrayList
    $addCheck = {
        param([string]$Name, [bool]$Passed, [string]$Detail)
        [void]$checks.Add([pscustomobject]@{ Name = $Name; Passed = $Passed; Detail = $Detail })
    }

    $nodeVersion = $null
    try {
        $nodeVersion = Get-ClowderNodeVersion
        if (-not $nodeVersion) { throw 'node.exe is not on PATH' }
        $major = [int]($nodeVersion.TrimStart('v').Split('.')[0])
        & $addCheck 'Node.js >= 24' ($major -ge 24) "$nodeVersion (found major $major, required >= 24)"
        if ($major -ge 24) { [void](Enable-ClowderNodeSystemCa -NodeVersion $nodeVersion) }
    } catch {
        & $addCheck 'Node.js >= 24' $false $_.Exception.Message
    }

    $pnpmReady = $false
    $pnpmDetail = ''
    try {
        $archiveInfo = Get-ClowderPnpmArchiveInfo -ProjectRoot $ProjectRoot -OfflineCacheDir $OfflineCacheDir
        $pnpm = Ensure-ClowderLocalPnpm -ProjectRoot $ProjectRoot -OfflineCacheDir $OfflineCacheDir
        $pnpmReady = ($pnpm.Version -eq $archiveInfo.Version)
        $pnpmLocation = $pnpm.Command
        if ($pnpm.ToolDirectory) { $pnpmLocation = $pnpm.ToolDirectory }
        $pnpmDetail = "pnpm $($pnpm.Version) ready; archive $($archiveInfo.SizeBytes) bytes sha256=$($archiveInfo.Sha256); active=$pnpmLocation"
    } catch {
        $pnpmDetail = $_.Exception.Message
    }
    & $addCheck 'Locked pnpm + offline archive' $pnpmReady $pnpmDetail

    if ($SkipInstaller) {
        # Portable-only builds never run ISCC, so neither Inno Setup nor its
        # Chinese language file is required. Keep the check visible as PASS.
        & $addCheck 'Inno Setup + ChineseSimplified.isl' $true 'skipped (-SkipInstaller; portable ZIP does not use Inno Setup)'
    } else {
        $innoReady = $false
        $innoDetail = ''
        try {
            $iscc = Find-ClowderInnoSetup
            if (-not $iscc) { throw 'ISCC.exe was not found' }
            $isccDir = Split-Path -Parent $iscc
            $official = Join-Path (Join-Path $isccDir 'Languages') 'ChineseSimplified.isl'
            $unofficial = Join-Path (Join-Path (Join-Path $isccDir 'Languages') 'Unofficial') 'ChineseSimplified.isl'
            if (Test-Path -LiteralPath $official -PathType Leaf) {
                $innoReady = $true
                $innoDetail = "$iscc; ChineseSimplified.isl present"
            } elseif (Test-Path -LiteralPath $unofficial -PathType Leaf) {
                $innoReady = $true
                $innoDetail = "$iscc; ChineseSimplified.isl available in Unofficial"
            } else {
                $innoDetail = "$iscc; ChineseSimplified.isl is missing"
            }
        } catch {
            $innoDetail = $_.Exception.Message
        }
        & $addCheck 'Inno Setup + ChineseSimplified.isl' $innoReady $innoDetail
    }

    $tar = Get-ClowderTarCommand
    $tarDetail = 'tar.exe is not on PATH'
    if ($tar) { $tarDetail = $tar }
    & $addCheck 'tar.exe' ([bool]$tar) $tarDetail

    $redisReady = $false
    $redisDetail = ''
    try {
        if ([string]::IsNullOrWhiteSpace($OfflineCacheDir)) { throw 'No offline cache directory is configured' }
        $lock = Read-ClowderJsonFile (Join-Path (Join-Path $ProjectRoot 'desktop') 'runtime-middleware.json')
        $fileName = [string]$lock.redis.archiveFile
        $archive = Join-Path $OfflineCacheDir $fileName
        if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
            $archive = Join-Path (Join-Path $OfflineCacheDir 'redis') $fileName
        }
        if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { throw "Locked Redis archive is missing: $fileName" }
        $item = Get-Item -LiteralPath $archive
        $sha256 = Get-ClowderFileSha256 $archive
        if ($item.Length -ne [long]$lock.redis.archiveBytes) {
            throw "Redis archive size mismatch: expected $($lock.redis.archiveBytes), got $($item.Length)"
        }
        if ($sha256 -ne [string]$lock.redis.archiveSha256.ToLowerInvariant()) {
            throw "Redis archive SHA-256 mismatch: expected $($lock.redis.archiveSha256), got $sha256"
        }
        [void](Assert-ClowderChecksumEntry -CacheDir $OfflineCacheDir -Kind 'redis' -Path $archive -SizeBytes $item.Length -Sha256 $sha256)
        $redisReady = $true
        $redisDetail = "$archive; $($item.Length) bytes sha256=$sha256"
    } catch {
        $redisDetail = $_.Exception.Message
    }
    & $addCheck 'Redis offline archive + hash' $redisReady $redisDetail

    $nodeArchiveReady = $false
    $nodeArchiveDetail = ''
    try {
        if ([string]::IsNullOrWhiteSpace($OfflineCacheDir)) { throw 'No offline cache directory is configured' }
        $lock = Read-ClowderJsonFile (Join-Path (Join-Path $ProjectRoot 'desktop') 'runtime-middleware.json')
        $fileName = [string]$lock.node.archiveFile
        if (-not $fileName) { throw 'Runtime middleware lock has no Node.js archive identity' }
        $archive = Join-Path $OfflineCacheDir $fileName
        if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { throw "Locked Node.js archive is missing: $fileName" }
        $item = Get-Item -LiteralPath $archive
        $sha256 = Get-ClowderFileSha256 $archive
        if ($item.Length -ne [long]$lock.node.archiveBytes) {
            throw "Node.js archive size mismatch: expected $($lock.node.archiveBytes), got $($item.Length)"
        }
        if ($sha256 -ne [string]$lock.node.archiveSha256.ToLowerInvariant()) {
            throw "Node.js archive SHA-256 mismatch: expected $($lock.node.archiveSha256), got $sha256"
        }
        [void](Assert-ClowderChecksumEntry -CacheDir $OfflineCacheDir -Kind 'node' -Path $archive -SizeBytes $item.Length -Sha256 $sha256)
        $nodeArchiveReady = $true
        $nodeArchiveDetail = "$archive; $($item.Length) bytes sha256=$sha256"
    } catch {
        $nodeArchiveDetail = $_.Exception.Message
    }
    & $addCheck 'Node.js offline archive + hash' $nodeArchiveReady $nodeArchiveDetail

    $electronReady = $false
    $electronDetail = ''
    try {
        if ([string]::IsNullOrWhiteSpace($OfflineCacheDir)) { throw 'No offline cache directory is configured' }
        $electronVersion = Get-ClowderElectronVersion -ProjectRoot $ProjectRoot
        $electronZip = Join-Path $OfflineCacheDir "electron-v$electronVersion-win32-x64.zip"
        if (-not (Test-Path -LiteralPath $electronZip -PathType Leaf)) { throw "Electron offline archive is missing: $electronZip" }
        $tool = Join-Path $script:ClowderOfflineToolsDir 'offline-cache.mjs'
        $verifyArgs = @('verify-electron', '--version', $electronVersion, '--zip', $electronZip)
        $checksumsPath = Join-Path $OfflineCacheDir 'checksums.json'
        if (Test-Path -LiteralPath $checksumsPath -PathType Leaf) {
            $verifyArgs += @('--checksums', $checksumsPath)
        }
        $verified = (Invoke-ClowderNodeTool -ScriptPath $tool -Arguments $verifyArgs) | ConvertFrom-Json
        $electronReady = $true
        $electronDetail = "$electronZip; $($verified.sizeBytes) bytes sha256=$($verified.sha256); cacheKey=$($verified.cacheKey)"
    } catch {
        $electronDetail = $_.Exception.Message
    }
    & $addCheck 'Electron offline archive + hash' $electronReady $electronDetail

    $winCodeSignReady = $false
    $winCodeSignDetail = ''
    try {
        if ([string]::IsNullOrWhiteSpace($OfflineCacheDir)) { throw 'No offline cache directory is configured' }
        $info = Get-ClowderWinCodeSignInfo
        $directory = Join-Path $OfflineCacheDir ([string]$info.release)
        $archive = Join-Path $OfflineCacheDir (([string]$info.release) + '.7z')
        if (Test-Path -LiteralPath $directory -PathType Container) {
            if (-not (Test-ClowderWinCodeSignDirectory $directory)) {
                throw "winCodeSign directory failed tools/marker validation: $directory"
            }
            $marker = Read-ClowderJsonFile (Join-Path $directory ([string]$info.marker))
            if ([string]$marker.sha512 -ne [string]$info.sha512) {
                throw 'winCodeSign marker sha512 does not match the locked release hash'
            }
            $checksum = Get-ClowderChecksumEntry -CacheDir $OfflineCacheDir -Kind 'winCodeSign'
            if ($null -ne $checksum -and $checksum.PSObject.Properties['sha512'] -and
                [string]$checksum.sha512 -ne [string]$info.sha512) {
                throw 'checksums.json winCodeSign sha512 mismatch'
            }
            $winCodeSignReady = $true
            $winCodeSignDetail = "$directory; tools + marker verified; sha512=$($info.sha512)"
        } elseif (Test-Path -LiteralPath $archive -PathType Leaf) {
            $sha512 = Get-ClowderFileSha512Base64 $archive
            if ($sha512 -ne [string]$info.sha512) {
                throw "winCodeSign archive SHA-512 mismatch: expected $($info.sha512), got $sha512"
            }
            $winCodeSignReady = $true
            $winCodeSignDetail = "$archive; sha512=$sha512 (builder will extract Windows tools)"
        } else {
            throw "winCodeSign pre-extracted directory or .7z archive is missing in $OfflineCacheDir"
        }
    } catch {
        $winCodeSignDetail = $_.Exception.Message
    }
    & $addCheck 'winCodeSign offline tools + hash' $winCodeSignReady $winCodeSignDetail

    $cacheReady = $false
    $cacheDetail = ''
    try {
        $workRoot = Get-ClowderWorkRoot -OfflineCacheDir $OfflineCacheDir -ProjectRoot $ProjectRoot
        if (-not $workRoot) { throw 'No writable work cache root is available' }
        $cacheDirs = @(
            (Join-Path $workRoot 'electron-cache'),
            (Join-Path $workRoot 'electron-builder')
        )
        $toolRoot = $null
        if (-not [string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
            $offlineTools = Join-Path $OfflineCacheDir '_tools'
            if (Test-ClowderDirectoryWritable $offlineTools) { $toolRoot = $offlineTools }
        }
        if (-not $toolRoot -and -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            $toolRoot = Join-Path $env:LOCALAPPDATA 'clowder-build-tools'
        }
        if (-not $toolRoot) { $toolRoot = Join-Path ([IO.Path]::GetTempPath()) 'clowder-build-tools' }
        $cacheDirs += $toolRoot
        $failed = @()
        foreach ($dir in $cacheDirs) {
            if (-not (Test-ClowderDirectoryWritable $dir)) { $failed += $dir }
        }
        if ($failed.Count -gt 0) { throw "Write test failed: $($failed -join '; ')" }
        $cacheReady = $true
        $cacheDetail = "write probe PASS: $($cacheDirs -join '; ')"
    } catch {
        $cacheDetail = $_.Exception.Message
    }
    & $addCheck 'Work cache directories writable' $cacheReady $cacheDetail

    $diskReady = $false
    $diskDetail = ''
    try {
        $paths = @($ProjectRoot)
        if ($OfflineCacheDir) { $paths += $OfflineCacheDir }
        $minimumFree = [double]::MaxValue
        $observed = @()
        foreach ($path in $paths) {
            if (-not (Test-Path -LiteralPath $path)) { continue }
            $root = [IO.Path]::GetPathRoot((ConvertTo-ClowderFullPath $path))
            if (-not $root) { continue }
            $driveName = $root.TrimEnd('\').TrimEnd(':')
            $drive = Get-PSDrive -Name $driveName -PSProvider FileSystem -ErrorAction SilentlyContinue
            if ($drive -and $null -ne $drive.Free) {
                $free = [double]$drive.Free
                if ($free -lt $minimumFree) { $minimumFree = $free }
                $observed += ("{0}: {1:N2} GB free" -f $driveName, ($free / 1GB))
            }
        }
        $threshold = [double](5GB)
        if ($observed.Count -eq 0) { throw 'Could not read free space for the project or cache drive' }
        $diskReady = ($minimumFree -ge $threshold)
        $diskDetail = (($observed -join '; ') + ("; required >= {0:N1} GB" -f ($threshold / 1GB)))
    } catch {
        $diskDetail = $_.Exception.Message
    }
    & $addCheck 'Free disk space' $diskReady $diskDetail

    $allPassed = $true
    foreach ($check in $checks) {
        if (-not $check.Passed) { $allPassed = $false }
    }
    return [pscustomobject]@{
        AllPassed = $allPassed
        Checks = @($checks)
    }
}

function Write-ClowderPreflightReport {
    param([Parameter(Mandatory)]$Preflight)
    Write-Host ''
    Write-Host '=== Clowder AI Windows offline preflight ===' -ForegroundColor Cyan
    foreach ($check in $Preflight.Checks) {
        $label = if ($check.Passed) { 'PASS' } else { 'FAIL' }
        $color = if ($check.Passed) { 'Green' } else { 'Red' }
        Write-Host ("[{0}] {1}: {2}" -f $label, $check.Name, $check.Detail) -ForegroundColor $color
    }
    $passed = @($Preflight.Checks | Where-Object { $_.Passed }).Count
    $failed = @($Preflight.Checks | Where-Object { -not $_.Passed }).Count
    Write-Host ("Preflight summary: {0} PASS, {1} FAIL" -f $passed, $failed) -ForegroundColor $(if ($Preflight.AllPassed) { 'Green' } else { 'Red' })
}
