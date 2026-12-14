param(
    [Parameter(Mandatory)] [string]$ProjectRoot,
    [string]$MiddlewareCacheDir,
    [string]$OfflineCacheDir,
    [string]$RedisDir,
    [string]$NodeDir,
    [string]$OutputPath,
    [switch]$AllowMissingElectron
)

$ErrorActionPreference = 'Stop'

$ProjectRoot = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\')
if (-not $RedisDir) { $RedisDir = Join-Path $ProjectRoot 'bundled\redis' }
if (-not $NodeDir) { $NodeDir = Join-Path $ProjectRoot 'bundled\node' }
$RedisDir = [IO.Path]::GetFullPath($RedisDir).TrimEnd('\')
$NodeDir = [IO.Path]::GetFullPath($NodeDir).TrimEnd('\')
$lockPath = Join-Path $ProjectRoot 'desktop\runtime-middleware.json'
$guard = Join-Path $ProjectRoot 'desktop\scripts\runtime-middleware-guard.mjs'
if (-not (Test-Path -LiteralPath $lockPath)) { throw "Middleware lock is missing: $lockPath" }
if (-not (Test-Path -LiteralPath $guard)) { throw "Middleware guard is missing: $guard" }

if (-not $MiddlewareCacheDir) {
    $MiddlewareCacheDir = $env:CLOWDER_MIDDLEWARE_CACHE
}
if (-not $OfflineCacheDir) {
    $OfflineCacheDir = $env:CLOWDER_OFFLINE_CACHE
}
if (-not $MiddlewareCacheDir -and $OfflineCacheDir) {
    $MiddlewareCacheDir = $OfflineCacheDir
}
if ($MiddlewareCacheDir) {
    $MiddlewareCacheDir = [IO.Path]::GetFullPath($MiddlewareCacheDir).TrimEnd('\')
    if (-not (Test-Path -LiteralPath $MiddlewareCacheDir -PathType Container)) {
        throw "Middleware cache directory does not exist: $MiddlewareCacheDir"
    }
}

$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json

function Invoke-MiddlewareGuard {
    param([string[]]$Arguments)
    $text = (& node $guard @Arguments 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "Middleware guard failed: $text"
    }
    if (-not $text) { throw 'Middleware guard returned no JSON' }
    return ($text | ConvertFrom-Json)
}

function Get-LockedRedisArchive {
    $fileName = [string]$lock.redis.archiveFile
    if ($MiddlewareCacheDir) {
        foreach ($candidate in @(
            (Join-Path $MiddlewareCacheDir $fileName),
            (Join-Path (Join-Path $MiddlewareCacheDir 'redis') $fileName)
        )) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                Write-Host "  Redis archive from cache: $candidate"
                return $candidate
            }
        }
        Write-Host "  Locked Redis archive not found in cache; using the locked URL" -ForegroundColor Yellow
    }
    $downloadDir = Join-Path ([IO.Path]::GetTempPath()) 'clowder-middleware-download'
    New-Item -ItemType Directory -Path $downloadDir -Force | Out-Null
    $target = Join-Path $downloadDir $fileName
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
    $headers = @{ 'User-Agent' = 'ClowderAI-Build' }
    Write-Host "  Downloading locked Redis archive: $($lock.redis.downloadUrl)"
    $downloaded = $false
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        if ($attempt -gt 1) {
            Write-Host "  Redis download retry $attempt/3..." -ForegroundColor Yellow
            Start-Sleep -Seconds 5
        }
        try {
            Invoke-WebRequest -Uri $lock.redis.downloadUrl -OutFile $target -Headers $headers -UseBasicParsing -TimeoutSec 300
            $downloaded = $true
            break
        } catch {
            Write-Host "  Redis download attempt $attempt failed: $_" -ForegroundColor Yellow
        }
    }
    if (-not $downloaded -or -not (Test-Path -LiteralPath $target)) {
        throw "Could not download the locked Redis archive after 3 attempts: $($lock.redis.downloadUrl)"
    }
    return $target
}

function Install-RedisFromArchive {
    param([string]$ArchivePath)
    $archiveCheck = Invoke-MiddlewareGuard -Arguments @(
        'verify-archive', '--lock', $lockPath, '--archive', $ArchivePath
    )
    Write-Host "  Redis archive verified: $($archiveCheck.sha256)" -ForegroundColor Green

    $extractRoot = Join-Path ([IO.Path]::GetTempPath()) ('clowder-redis-extract-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $extractRoot -Force | Out-Null
    try {
        Expand-Archive -LiteralPath $ArchivePath -DestinationPath $extractRoot -Force
        $relativeBinary = ([string]$lock.redis.binaryPath -replace '/', '\')
        $extractedBinary = Join-Path $extractRoot $relativeBinary
        if (-not (Test-Path -LiteralPath $extractedBinary -PathType Leaf)) {
            $extractedBinary = (Get-ChildItem -LiteralPath $extractRoot -Recurse -File -Filter 'redis-server.exe' |
                Select-Object -First 1).FullName
        }
        if (-not $extractedBinary -or -not (Test-Path -LiteralPath $extractedBinary -PathType Leaf)) {
            throw 'The locked Redis archive does not contain redis-server.exe'
        }
        $extractedCheck = Invoke-MiddlewareGuard -Arguments @(
            'verify-binary', '--lock', $lockPath, '--binary', $extractedBinary
        )
        Write-Host "  Redis binary verified before replacement: $($extractedCheck.version)" -ForegroundColor Green

        $sourceRoot = $extractRoot
        $inner = Get-ChildItem -LiteralPath $extractRoot -Directory |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'redis-server.exe') -PathType Leaf } |
            Select-Object -First 1
        if ($inner) { $sourceRoot = $inner.FullName }

        if (Test-Path -LiteralPath $RedisDir) { Remove-Item -LiteralPath $RedisDir -Recurse -Force }
        New-Item -ItemType Directory -Path $RedisDir -Force | Out-Null
        Copy-Item -Path (Join-Path $sourceRoot '*') -Destination $RedisDir -Recurse -Force
        return (Invoke-MiddlewareGuard -Arguments @(
            'verify-binary', '--lock', $lockPath, '--binary', (Join-Path $RedisDir 'redis-server.exe')
        ))
    } finally {
        Remove-Item -LiteralPath $extractRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$redisBin = Join-Path $RedisDir 'redis-server.exe'
$redisCheck = $null
if (Test-Path -LiteralPath $redisBin -PathType Leaf) {
    try {
        $redisCheck = Invoke-MiddlewareGuard -Arguments @(
            'verify-binary', '--lock', $lockPath, '--binary', $redisBin
        )
        Write-Host "  Existing Redis accepted: $($redisCheck.version) ($($redisCheck.binarySha256))" -ForegroundColor Green
    } catch {
        Write-Host "  Existing Redis rejected: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}
if (-not $redisCheck) {
    $archive = Get-LockedRedisArchive
    $redisCheck = Install-RedisFromArchive $archive
}
if (-not $redisCheck) { throw 'Redis middleware gate did not produce a verified binary' }

$nodeExe = Join-Path $NodeDir 'node.exe'
$buildNodeVersion = (& node --version).Trim()
if (-not $buildNodeVersion) { throw 'Could not detect the build-machine Node.js version' }
$nodeCheck = Invoke-MiddlewareGuard -Arguments @(
    'verify-node', '--lock', $lockPath, '--node', $nodeExe, '--build-node', $buildNodeVersion
)

$electronInstalled = Join-Path $ProjectRoot 'desktop\node_modules\electron\package.json'
$electronArgs = @('verify-electron', '--lock', $lockPath, '--project-root', $ProjectRoot)
if (Test-Path -LiteralPath $electronInstalled -PathType Leaf) {
    $electronArgs += @('--installed', $electronInstalled)
} elseif ($AllowMissingElectron) {
    Write-Host '  Electron package is not installed yet; recording the locked version' -ForegroundColor Yellow
} else {
    throw "Electron package is not installed: $electronInstalled"
}
$electronCheck = Invoke-MiddlewareGuard -Arguments $electronArgs

$smoke = Invoke-MiddlewareGuard -Arguments @('smoke', '--lock', $lockPath, '--binary', $redisBin)
Write-Host "  Redis smoke passed: PING=$($smoke.ping), save=$($smoke.save)" -ForegroundColor Green

$record = [ordered]@{
    schemaVersion = 1
    lock = 'desktop/runtime-middleware.json'
    redis = [ordered]@{
        version = $redisCheck.version
        minMajor = [int]$lock.redis.minMajor
        binarySha256 = $redisCheck.binarySha256
        archiveFile = [string]$lock.redis.archiveFile
        archiveSha256 = [string]$lock.redis.archiveSha256
        releaseTag = [string]$lock.redis.releaseTag
    }
    node = [ordered]@{
        version = $nodeCheck.version
        minMajor = [int]$lock.node.minMajor
        sha256 = $nodeCheck.sha256
    }
    electron = [ordered]@{
        version = $electronCheck.version
    }
    smoke = [ordered]@{
        ping = $smoke.ping
        save = $smoke.save
    }
}

if ($OutputPath) {
    $OutputPath = [IO.Path]::GetFullPath($OutputPath)
    $parent = Split-Path $OutputPath -Parent
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    [IO.File]::WriteAllText($OutputPath, ($record | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
}

$record | ConvertTo-Json -Depth 6 -Compress
