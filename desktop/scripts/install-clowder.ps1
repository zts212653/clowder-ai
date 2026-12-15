<#
.SYNOPSIS
  Installs Clowder AI from a verified portable ZIP without administrator rights.

.DESCRIPTION
  User-facing portable installer for Windows x64. It verifies SHA-256 by default,
  rejects unsafe ZIP entries before extraction, stages the archive under the
  destination, stops only processes that belong to an old Clowder AI installation,
  initializes the installed tree (junction, post-install scripts, desktop config),
  writes installation receipts, updates shortcuts and optionally launches the app.
  The installer never writes to %LOCALAPPDATA%\Clowder AI (the user data root).

.PARAMETER ZipPath
  Portable ZIP. When omitted, ClowderAI-*.zip is discovered in order from the
  script directory, current directory, Downloads and Desktop. Manifest/checksum
  filenames beside the script are preferred.

.PARAMETER ChecksumPath
  SHA256SUMS.txt or build-manifest.json. When omitted it is discovered beside the
  ZIP first, then beside the script. Missing or mismatched checks fail closed.

.PARAMETER Destination
  Install root. Defaults to %LOCALAPPDATA%\ClowderAI. User data under
  %LOCALAPPDATA%\Clowder AI is deliberately a different directory.

.PARAMETER Mode
  slot (default): install to <Destination>\v<version>, preserving older slots.
  inplace: atomically replace <Destination>\current with rollback on failure.

.PARAMETER NoLaunch
  Do not start Clowder AI after a successful installation.

.PARAMETER NoShortcut
  Do not create or update Desktop / Start Menu shortcuts.

.PARAMETER SkipHooks
  Skip the optional post-install-offline.ps1 -AgentHooksOnly call.

.PARAMETER SkipChecksum
  Local diagnostics only: permit installation without a checksum manifest.

.PARAMETER ShortcutDir
  Test isolation: directory for the Desktop shortcut (defaults to Desktop).

.PARAMETER StartMenuDir
  Test isolation: Programs directory for the Start Menu shortcut.

.PARAMETER UserProfileRoot
  Test isolation: profile root for post-install skill links and agent hooks.

.PARAMETER ResultPath
  Optional UTF-8 (no BOM) JSON receipt path. The same JSON is always printed to stdout.

.PARAMETER SkipSystemDiscovery
  Diagnostic/test switch: only inspect Destination, current-installation.json and
  the explicit shortcut path. Do not scan registry, running processes or command lines.

.PARAMETER LongPathsEnabledOverride
  Test-only override: "0" or "1" simulates the HKLM LongPathsEnabled value.

.PARAMETER ForceLongPathsDisabled
  Test-only alias for -LongPathsEnabledOverride 0.
#>

[CmdletBinding()]
param(
    [string]$ZipPath,
    [string]$ChecksumPath,
    [string]$Destination = (Join-Path $env:LOCALAPPDATA 'ClowderAI'),
    [ValidateSet('slot', 'inplace')]
    [string]$Mode = 'slot',
    [switch]$NoLaunch,
    [switch]$NoShortcut,
    [switch]$SkipHooks,
    [switch]$SkipChecksum,
    [string]$ShortcutDir,
    [string]$StartMenuDir,
    [string]$UserProfileRoot,
    [string]$ResultPath,
    [switch]$SkipSystemDiscovery,
    [string]$LongPathsEnabledOverride,
    [switch]$ForceLongPathsDisabled
)

$ErrorActionPreference = 'Stop'
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
# Redirected stdout/stderr is consumed as UTF-8 by automation; an interactive
# console keeps its active code page (install-clowder.bat selects UTF-8 first).
try {
    if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = $script:Utf8NoBom }
} catch { }

$script:Success = $false
$script:StagingRoot = $null
$script:LegacyInstallations = New-Object System.Collections.ArrayList
$script:LegacyNotice = ''
$script:ExplicitIsolation = $PSBoundParameters.ContainsKey('ShortcutDir') -or
    $PSBoundParameters.ContainsKey('StartMenuDir') -or
    $PSBoundParameters.ContainsKey('UserProfileRoot')
$script:SystemDiscoveryEnabled = (-not $SkipSystemDiscovery) -and (-not $script:ExplicitIsolation)
$script:Mode = $Mode.ToLowerInvariant()

$script:Result = [ordered]@{
    schemaVersion               = 1
    success                     = $false
    status                      = 'failed'
    reused                      = $false
    mode                        = $script:Mode
    version                     = $null
    destination                 = $null
    directory                   = $null
    zipName                     = $null
    zipPath                     = $null
    checksumPath                = $null
    checksumSource              = $null
    checksumVerified            = $false
    archiveSha256               = $null
    sourceSha                   = $null
    executableSha256            = $null
    installedAt                 = $null
    currentInstallationPath     = $null
    desktopShortcut             = $null
    startMenuShortcut           = $null
    launched                    = $false
    launchPid                   = $null
    legacyInstallationsDetected = @()
    legacyInstallationNotice    = $null
    stagingPath                 = $null
    error                       = $null
    errorType                   = $null
    errorMessage                = $null
}

function Write-InstallerLog {
    param([string]$Message)
    try { [Console]::Error.WriteLine($Message) } catch { }
}

function Write-InstallerWarning {
    param([string]$Message)
    Write-InstallerLog ("Warning: " + $Message)
}

function ConvertTo-FullPath {
    param([Parameter(Mandatory)][string]$Path, [string]$Base = (Get-Location).Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { throw 'Path must not be empty.' }
    if (-not [IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $Base $Path }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    return $full
}

function Test-IsLocalAbsolutePath {
    param([string]$Path, [switch]$AllowRoot)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    if ($Path -notmatch '^[A-Za-z]:[\\/]') { return $false }
    try { $full = [IO.Path]::GetFullPath($Path) } catch { return $false }
    if (-not $AllowRoot -and $full -match '^[A-Za-z]:[\\/]?$') { return $false }
    return $true
}

function Reject-ReparseAncestors {
    param([Parameter(Mandatory)][string]$Path)
    $full = ConvertTo-FullPath $Path
    $current = $full
    while ($current) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if ($item) {
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing to install through a junction or symlink: $current"
            }
        }
        $parent = [IO.Path]::GetDirectoryName($current)
        if (-not $parent -or $parent -eq $current) { break }
        $current = $parent
    }
}

function Get-Sha256Hex {
    param([Parameter(Mandatory)][string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Write-Utf8NoBom {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Text)
    $full = ConvertTo-FullPath $Path
    $parent = Split-Path -Parent $full
    if ($parent -and -not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [IO.File]::WriteAllText($full, $Text, $script:Utf8NoBom)
}

function Write-JsonAtomic {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)]$Object, [int]$Depth = 10)
    $full = ConvertTo-FullPath $Path
    $parent = Split-Path -Parent $full
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $json = ($Object | ConvertTo-Json -Depth $Depth) + "`n"
    $temp = Join-Path $parent ('.' + [IO.Path]::GetFileName($full) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $json, $script:Utf8NoBom)
        if (Test-Path -LiteralPath $full -PathType Leaf) {
            [IO.File]::Replace($temp, $full, [NullString]::Value)
        } else {
            [IO.File]::Move($temp, $full)
        }
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
}

function ConvertTo-WindowsArgument {
    param([string]$Value)
    if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
    if ($Value -notmatch '[\s"]') { return $Value }
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

function Invoke-CapturedProcess {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [string[]]$ArgumentList = @(),
        [string]$WorkingDirectory,
        [switch]$AllowFailure
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = (($ArgumentList | ForEach-Object { ConvertTo-WindowsArgument ([string]$_) }) -join ' ')
    if ($WorkingDirectory) { $psi.WorkingDirectory = $WorkingDirectory }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    try {
        [void]$process.Start()
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        $stdout = $stdoutTask.Result
        $stderr = $stderrTask.Result
        $code = $process.ExitCode
    } finally {
        $process.Dispose()
    }
    if ($code -ne 0 -and -not $AllowFailure) {
        throw "$([IO.Path]::GetFileName($FilePath)) failed with exit code ${code}: $($stderr.Trim()) $($stdout.Trim())"
    }
    return [pscustomobject]@{ ExitCode = $code; StdOut = $stdout; StdErr = $stderr }
}

function Get-ChecksumEntriesFromSumsFile {
    param([Parameter(Mandatory)][string]$Path)
    $entries = New-Object System.Collections.ArrayList
    foreach ($line in [IO.File]::ReadAllLines($Path, [Text.Encoding]::UTF8)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            $name = (($Matches[2].Trim()) -replace '\\', '/')
            $leaf = [IO.Path]::GetFileName($name)
            [void]$entries.Add([pscustomobject]@{
                Name   = $name
                Leaf   = $leaf
                Sha256 = $Matches[1].ToLowerInvariant()
            })
        } else {
            throw "Invalid SHA256SUMS.txt line (expected '<sha256>  <filename>'): $line"
        }
    }
    return @($entries)
}

function Get-MetadataZipNames {
    param([Parameter(Mandatory)][string]$Directory)
    $names = New-Object System.Collections.ArrayList
    $manifestPath = Join-Path $Directory 'build-manifest.json'
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        try {
            $manifest = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
            if ($manifest -and $manifest.PSObject.Properties['portableZip'] -and $manifest.portableZip) {
                $record = $manifest.portableZip
                $name = $null
                if ($record.PSObject.Properties['path'] -and $record.path) {
                    $name = [IO.Path]::GetFileName((([string]$record.path) -replace '/', '\'))
                } elseif ($record.PSObject.Properties['file'] -and $record.file) {
                    $name = [IO.Path]::GetFileName((([string]$record.file) -replace '/', '\'))
                }
                if ($name -and $name -match '(?i)^ClowderAI-.*\.zip$') { [void]$names.Add($name) }
            }
        } catch { }
    }
    $sumsPath = Join-Path $Directory 'SHA256SUMS.txt'
    if (Test-Path -LiteralPath $sumsPath -PathType Leaf) {
        try {
            foreach ($line in [IO.File]::ReadAllLines($sumsPath, [Text.Encoding]::UTF8)) {
                if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
                    $leaf = [IO.Path]::GetFileName((($Matches[2].Trim()) -replace '\\', '/'))
                    if ($leaf -match '(?i)^ClowderAI-.*\.zip$') { [void]$names.Add($leaf) }
                }
            }
        } catch { }
    }
    return @($names | Select-Object -Unique)
}

function Resolve-InputFile {
    param([Parameter(Mandatory)][string]$Path, [string]$Description)
    if ([string]::IsNullOrWhiteSpace($Path)) { throw "$Description path is empty." }
    $candidates = New-Object System.Collections.ArrayList
    if ([IO.Path]::IsPathRooted($Path)) {
        [void]$candidates.Add($Path)
    } else {
        [void]$candidates.Add((Join-Path (Get-Location).Path $Path))
        if ($PSScriptRoot) { [void]$candidates.Add((Join-Path $PSScriptRoot $Path)) }
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return [IO.Path]::GetFullPath($candidate) }
    }
    throw "$Description file was not found: $Path"
}

function Resolve-PortableZip {
    param([string]$ZipPath)
    if (-not [string]::IsNullOrWhiteSpace($ZipPath)) {
        return Resolve-InputFile -Path $ZipPath -Description 'Portable ZIP'
    }
    $searchDirs = New-Object System.Collections.ArrayList
    $profile = [Environment]::GetFolderPath('UserProfile')
    if (-not $profile) { $profile = $env:USERPROFILE }
    $candidates = @(
        $PSScriptRoot,
        (Get-Location).Path,
        $(if ($profile) { Join-Path $profile 'Downloads' } else { $null }),
        ([Environment]::GetFolderPath('Desktop'))
    )
    foreach ($directory in $candidates) {
        if ([string]::IsNullOrWhiteSpace($directory)) { continue }
        try { $full = ConvertTo-FullPath $directory } catch { continue }
        if (-not (Test-Path -LiteralPath $full -PathType Container)) { continue }
        if (-not ($searchDirs | Where-Object { $_ -ieq $full })) { [void]$searchDirs.Add($full) }
    }
    foreach ($directory in $searchDirs) {
        $metadataNames = @(Get-MetadataZipNames -Directory $directory)
        foreach ($name in $metadataNames) {
            $candidate = Join-Path $directory $name
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return [IO.Path]::GetFullPath($candidate) }
        }
        $matches = @(Get-ChildItem -LiteralPath $directory -Filter 'ClowderAI-*.zip' -File -ErrorAction SilentlyContinue |
            Sort-Object @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $false })
        if ($matches.Count -gt 0) { return [IO.Path]::GetFullPath($matches[0].FullName) }
    }
    throw 'No ClowderAI-*.zip was found in the script directory, current directory, Downloads or Desktop. Pass -ZipPath.'
}

function Resolve-ChecksumFile {
    param([string]$ZipPath, [string]$ChecksumPath)
    if (-not [string]::IsNullOrWhiteSpace($ChecksumPath)) {
        try {
            return Resolve-InputFile -Path $ChecksumPath -Description 'Checksum'
        } catch {
            if (-not [IO.Path]::IsPathRooted($ChecksumPath)) {
                $besideZip = Join-Path (Split-Path -Parent $ZipPath) $ChecksumPath
                if (Test-Path -LiteralPath $besideZip -PathType Leaf) { return [IO.Path]::GetFullPath($besideZip) }
            }
            throw
        }
    }
    $dirs = New-Object System.Collections.ArrayList
    foreach ($directory in @((Split-Path -Parent $ZipPath), $PSScriptRoot)) {
        if ([string]::IsNullOrWhiteSpace($directory)) { continue }
        try { $full = ConvertTo-FullPath $directory } catch { continue }
        if (-not ($dirs | Where-Object { $_ -ieq $full })) { [void]$dirs.Add($full) }
    }
    foreach ($directory in $dirs) {
        foreach ($name in @('SHA256SUMS.txt', 'build-manifest.json')) {
            $candidate = Join-Path $directory $name
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return [IO.Path]::GetFullPath($candidate) }
        }
    }
    throw "No SHA256SUMS.txt or build-manifest.json was found beside '$ZipPath' or beside the installer script. Refusing to install without checksum verification (use -SkipChecksum only for local diagnostics)."
}

function Resolve-ChecksumExpectation {
    param([Parameter(Mandatory)][string]$ChecksumFile, [Parameter(Mandatory)][string]$ZipFile)
    $zipName = [IO.Path]::GetFileName($ZipFile)
    $raw = [IO.File]::ReadAllText($ChecksumFile, [Text.Encoding]::UTF8)
    $trimmed = $raw.TrimStart([char]0xFEFF).TrimStart()
    if ($trimmed.StartsWith('{')) {
        try { $manifest = $trimmed | ConvertFrom-Json } catch { throw "Invalid build-manifest.json: $($_.Exception.Message)" }
        if ($null -eq $manifest -or -not $manifest.PSObject.Properties['portableZip'] -or $null -eq $manifest.portableZip) {
            throw 'build-manifest.json has no portableZip record; cannot verify the selected ZIP.'
        }
        $record = $manifest.portableZip
        $expectedFile = $null
        if ($record.PSObject.Properties['path'] -and $record.path) {
            $expectedFile = [IO.Path]::GetFileName((([string]$record.path) -replace '/', '\'))
        } elseif ($record.PSObject.Properties['file'] -and $record.file) {
            $expectedFile = [IO.Path]::GetFileName((([string]$record.file) -replace '/', '\'))
        }
        if (-not $expectedFile) { throw 'build-manifest.json portableZip record has no filename.' }
        if (-not [string]::Equals($expectedFile, $zipName, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Checksum manifest filename mismatch: manifest records '$expectedFile', selected ZIP is '$zipName'."
        }
        $sha = [string]$record.sha256
        if ($sha -notmatch '^[0-9a-fA-F]{64}$') { throw 'build-manifest.json portableZip.sha256 is missing or invalid.' }
        $sourceSha = $null
        if ($manifest.PSObject.Properties['sourceSha'] -and $manifest.sourceSha) { $sourceSha = [string]$manifest.sourceSha }
        return [pscustomobject]@{
            Sha256           = $sha.ToLowerInvariant()
            Source           = 'build-manifest.json'
            Path             = $ChecksumFile
            ManifestSourceSha = $sourceSha
        }
    }
    $entries = @(Get-ChecksumEntriesFromSumsFile -Path $ChecksumFile)
    $matches = @($entries | Where-Object { $_.Leaf -ieq $zipName } | ForEach-Object { $_.Sha256 } | Select-Object -Unique)
    if ($matches.Count -eq 0) { throw "SHA256SUMS.txt has no entry for '$zipName'." }
    if ($matches.Count -gt 1) { throw "SHA256SUMS.txt has conflicting entries for '$zipName'." }
    return [pscustomobject]@{
        Sha256            = [string]$matches[0]
        Source            = 'SHA256SUMS.txt'
        Path              = $ChecksumFile
        ManifestSourceSha = $null
    }
}

function Get-SafeZipInspection {
    param([Parameter(Mandatory)][string]$ZipFile)
    try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop } catch { }
    $archive = $null
    try {
        $archive = [IO.Compression.ZipFile]::OpenRead($ZipFile)
    } catch {
        throw "Could not open portable ZIP '$ZipFile': $($_.Exception.Message)"
    }
    try {
        $entries = New-Object System.Collections.ArrayList
        $byRelative = @{}
        $maxLength = 0
        foreach ($entry in $archive.Entries) {
            $raw = [string]$entry.FullName
            $normalized = $raw -replace '\\', '/'
            if ($normalized.StartsWith('/')) {
                throw "Unsafe ZIP entry rejected (absolute path): $raw"
            }
            if ($normalized -match '^[A-Za-z]:' -or $normalized.Contains(':')) {
                throw "Unsafe ZIP entry rejected (colon/drive path): $raw"
            }
            foreach ($segment in $normalized.Split('/')) {
                if ($segment -eq '..') {
                    throw "Unsafe ZIP entry rejected (path traversal '..'): $raw"
                }
            }
            $external = [int]$entry.ExternalAttributes
            $unixType = ($external -shr 16) -band 0xF000
            if ($unixType -eq 0xA000 -or (($external -band 0x400) -ne 0)) {
                throw "Unsafe ZIP entry rejected (symlink/reparse point): $raw"
            }
            $relative = ($normalized -replace '^\./', '').TrimStart('/')
            if ($relative.Length -gt $maxLength) { $maxLength = $relative.Length }
            $record = [pscustomobject]@{
                Name        = $normalized
                Relative    = $relative
                IsDirectory = $normalized.EndsWith('/')
                Entry       = $entry
                Length      = [long]$entry.Length
            }
            [void]$entries.Add($record)
            if ($relative -and -not $byRelative.ContainsKey($relative)) { $byRelative[$relative] = $record }
        }

        $version = $null
        foreach ($candidate in @('desktop/package.json', 'package.json')) {
            if (-not $byRelative.ContainsKey($candidate)) { continue }
            $stream = $null
            $reader = $null
            try {
                $stream = $byRelative[$candidate].Entry.Open()
                $reader = New-Object System.IO.StreamReader($stream, [Text.Encoding]::UTF8, $true)
                $text = $reader.ReadToEnd()
            } catch {
                throw "Could not read $candidate from the portable ZIP: $($_.Exception.Message)"
            } finally {
                if ($reader) { $reader.Dispose() } elseif ($stream) { $stream.Dispose() }
            }
            try { $package = $text | ConvertFrom-Json } catch { throw "Invalid JSON in ZIP entry $candidate." }
            if ($package -and $package.PSObject.Properties['version'] -and $package.version) {
                $candidateVersion = [string]$package.version
                if ($candidateVersion) { $version = $candidateVersion; break }
            }
        }
        if (-not $version) { throw 'Portable ZIP has no package version in desktop/package.json or package.json.' }
        if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$') {
            throw "Portable ZIP contains an invalid release version: '$version'."
        }
        return [pscustomobject]@{
            Version        = $version
            MaxEntryLength = $maxLength
            Entries        = @($entries)
        }
    } finally {
        if ($archive) { $archive.Dispose() }
    }
}

function Test-CorePayloadComplete {
    param([Parameter(Mandatory)][string]$Root)
    $files = @(
        'desktop-dist\Clowder AI.exe',
        'desktop-dist\resources\app.asar',
        'node\node.exe',
        '.cat-cafe\redis\windows\redis-server.exe',
        'packages\api\dist\index.desktop.js',
        'package.json'
    )
    foreach ($relative in $files) {
        $path = Join-Path $Root $relative
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
        try { if ((Get-Item -LiteralPath $path -Force).Length -le 0) { return $false } } catch { return $false }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'packages\web') -PathType Container)) { return $false }
    return $true
}

function Assert-CorePayload {
    param([Parameter(Mandatory)][string]$Root)
    $files = @(
        'desktop-dist\Clowder AI.exe',
        'desktop-dist\resources\app.asar',
        'node\node.exe',
        '.cat-cafe\redis\windows\redis-server.exe',
        'packages\api\dist\index.desktop.js',
        'package.json'
    )
    foreach ($relative in $files) {
        $path = Join-Path $Root $relative
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "Portable payload is incomplete: missing $relative."
        }
        if ((Get-Item -LiteralPath $path -Force).Length -le 0) {
            throw "Portable payload is incomplete: $relative is empty."
        }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'packages\web') -PathType Container)) {
        throw 'Portable payload is incomplete: missing packages\web directory.'
    }
}

function Get-InstallationRecord {
    param([string]$Directory)
    $path = Join-Path $Directory 'installation.json'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try {
        $record = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($record -and $record.PSObject.Properties['archiveSha256'] -and $record.archiveSha256) { return $record }
    } catch { }
    return $null
}

function Resolve-TargetSelection {
    param(
        [Parameter(Mandatory)][string]$Destination,
        [Parameter(Mandatory)][string]$Version,
        [Parameter(Mandatory)][string]$ArchiveSha256,
        [Parameter(Mandatory)][string]$Mode
    )
    $sha8 = $ArchiveSha256.Substring(0, 8)
    if ($Mode -eq 'inplace') {
        $target = Join-Path $Destination 'current'
        $reused = $false
        if (Test-Path -LiteralPath $target) {
            if (-not (Test-Path -LiteralPath $target -PathType Container)) {
                throw "Install target exists and is not a directory: $target"
            }
            $record = Get-InstallationRecord -Directory $target
            if ($record -and ([string]$record.archiveSha256 -ieq $ArchiveSha256) -and (Test-CorePayloadComplete -Root $target)) {
                $reused = $true
            }
        }
        return [pscustomobject]@{ Target = $target; Reused = $reused; SlotKind = 'inplace' }
    }

    $base = Join-Path $Destination ("v$Version")
    $suffixed = "$base-$sha8"
    foreach ($candidate in @($base, $suffixed)) {
        if ((Test-Path -LiteralPath $candidate) -and -not (Test-Path -LiteralPath $candidate -PathType Container)) {
            throw "Install target exists and is not a directory: $candidate"
        }
    }
    if (Test-Path -LiteralPath $base -PathType Container) {
        $record = Get-InstallationRecord -Directory $base
        if ($record -and ([string]$record.archiveSha256 -ieq $ArchiveSha256) -and (Test-CorePayloadComplete -Root $base)) {
            return [pscustomobject]@{ Target = $base; Reused = $true; SlotKind = 'slot' }
        }
        if ($record -and $record.archiveSha256 -and ([string]$record.archiveSha256 -ine $ArchiveSha256)) {
            if (Test-Path -LiteralPath $suffixed -PathType Container) {
                $suffixRecord = Get-InstallationRecord -Directory $suffixed
                if ($suffixRecord -and ([string]$suffixRecord.archiveSha256 -ieq $ArchiveSha256) -and (Test-CorePayloadComplete -Root $suffixed)) {
                    return [pscustomobject]@{ Target = $suffixed; Reused = $true; SlotKind = 'slot' }
                }
                throw "Same-version target slot already exists with different content: $suffixed"
            }
            return [pscustomobject]@{ Target = $suffixed; Reused = $false; SlotKind = 'slot' }
        }
        # Same archive hash with an incomplete payload, or no receipt: replace it.
        return [pscustomobject]@{ Target = $base; Reused = $false; SlotKind = 'slot' }
    }
    if (Test-Path -LiteralPath $suffixed) {
        $suffixRecord = Get-InstallationRecord -Directory $suffixed
        if ($suffixRecord -and ([string]$suffixRecord.archiveSha256 -ieq $ArchiveSha256) -and (Test-CorePayloadComplete -Root $suffixed)) {
            return [pscustomobject]@{ Target = $suffixed; Reused = $true; SlotKind = 'slot' }
        }
        throw "Same-version target slot already exists with unexpected content: $suffixed"
    }
    return [pscustomobject]@{ Target = $base; Reused = $false; SlotKind = 'slot' }
}

function Get-LongPathsEnabledValue {
    if ($ForceLongPathsDisabled) { return 0 }
    if (-not [string]::IsNullOrWhiteSpace($LongPathsEnabledOverride)) {
        $text = $LongPathsEnabledOverride.Trim()
        if ($text -eq '0' -or $text -eq '1') { return [int]$text }
        throw "Invalid -LongPathsEnabledOverride '$LongPathsEnabledOverride'; expected 0 or 1."
    }
    if ($env:CLOWDER_TEST_LONG_PATHS_ENABLED -in @('0', '1')) { return [int]$env:CLOWDER_TEST_LONG_PATHS_ENABLED }
    try {
        $key = 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem'
        $property = Get-ItemProperty -LiteralPath $key -Name 'LongPathsEnabled' -ErrorAction Stop
        if ($null -eq $property -or $null -eq $property.LongPathsEnabled) { return 0 }
        return [int]$property.LongPathsEnabled
    } catch {
        return 0
    }
}

function Get-Win32ProcessesByName {
    param([Parameter(Mandatory)][string[]]$Names)
    $parts = @()
    foreach ($name in $Names) {
        $escaped = $name.Replace("'", "''")
        $parts += "Name='$escaped'"
    }
    $filter = $parts -join ' OR '
    $items = @()
    try {
        $items = @(Get-CimInstance -ClassName Win32_Process -Filter $filter -ErrorAction Stop)
    } catch {
        try { $items = @(Get-WmiObject -Class Win32_Process -Filter $filter -ErrorAction Stop) } catch { return @() }
    }
    return @($items | ForEach-Object {
        [pscustomobject]@{
            ProcessId      = [int]$_.ProcessId
            ParentProcessId = [int]$_.ParentProcessId
            Name           = [string]$_.Name
            ExecutablePath = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { $null }
            CommandLine    = if ($_.CommandLine) { [string]$_.CommandLine } else { $null }
        }
    })
}

function Get-ClowderRootFromExecutable {
    param([string]$ExecutablePath)
    if ([string]::IsNullOrWhiteSpace($ExecutablePath)) { return $null }
    try { $full = [IO.Path]::GetFullPath($ExecutablePath) } catch { return $null }
    $parent = Split-Path -Parent $full
    if (-not $parent) { return $null }
    if ([IO.Path]::GetFileName($parent) -ieq 'desktop-dist') {
        return (Split-Path -Parent $parent)
    }
    return $parent
}

function Test-ClowderInstallRoot {
    param([string]$Root)
    if (-not (Test-IsLocalAbsolutePath -Path $Root)) { return $false }
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return $false }
    if (Test-Path -LiteralPath (Join-Path $Root 'desktop-dist\Clowder AI.exe') -PathType Leaf) { return $true }
    if (Test-Path -LiteralPath (Join-Path $Root 'desktop-dist\resources\app.asar') -PathType Leaf) { return $true }
    return $false
}

function Get-RegistryLegacyInstallations {
    $found = New-Object System.Collections.ArrayList
    $seen = @{}
    $keys = @(
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($key in $keys) {
        foreach ($item in @(Get-ItemProperty -Path $key -ErrorAction SilentlyContinue)) {
            try {
                $displayName = ''
                if ($item.PSObject.Properties['DisplayName'] -and $item.DisplayName) { $displayName = [string]$item.DisplayName }
                if (-not $displayName -or $displayName -notmatch '(?i)Clowder\s*AI') { continue }
                $location = ''
                if ($item.PSObject.Properties['InstallLocation'] -and $item.InstallLocation) { $location = [string]$item.InstallLocation }
                if ([string]::IsNullOrWhiteSpace($location)) { continue }
                $location = [Environment]::ExpandEnvironmentVariables($location.Trim().Trim('"'))
                if (-not (Test-IsLocalAbsolutePath -Path $location)) { continue }
                $full = ConvertTo-FullPath $location
                if (-not (Test-Path -LiteralPath $full -PathType Container)) { continue }
                $dedupe = $full.ToLowerInvariant()
                if ($seen.ContainsKey($dedupe)) { continue }
                $seen[$dedupe] = $true
                [void]$found.Add([pscustomobject]@{ Path = $full; DisplayName = $displayName; Source = 'registry-uninstall' })
            } catch { continue }
        }
    }
    return @($found)
}

function Get-CommandLineRootCandidates {
    param([string]$CommandLine)
    $candidates = New-Object System.Collections.ArrayList
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return @() }
    $normalized = $CommandLine -replace '/', '\'
    # For each Clowder-owned directory boundary, take the nearest preceding
    # drive-letter path start. This handles spaces, multiple quoted arguments,
    # and unquoted node.exe <script> pairs without spanning into the exe path.
    $segmentPattern = '(?i)\\(?:packages\\(?:api|web)|desktop-dist|\.cat-cafe\\redis)(?=\\|["' + "'" + '\s]|$)'
    $drivePattern = '(?i)[A-Za-z]:\\'
    foreach ($segment in [regex]::Matches($normalized, $segmentPattern)) {
        $prefix = $normalized.Substring(0, $segment.Index)
        $driveMatches = [regex]::Matches($prefix, $drivePattern)
        if ($driveMatches.Count -eq 0) { continue }
        $start = $driveMatches[$driveMatches.Count - 1].Index
        $root = $normalized.Substring($start, $segment.Index - $start).Trim().Trim('"').TrimEnd('\')
        if ($root -and (Test-IsLocalAbsolutePath -Path $root)) {
            try { $root = ConvertTo-FullPath $root } catch { continue }
            if (-not ($candidates | Where-Object { $_ -ieq $root })) { [void]$candidates.Add($root) }
        }
    }
    return @($candidates)
}

function Discover-OldInstallations {
    param(
        [Parameter(Mandatory)][string]$Destination,
        [Parameter(Mandatory)][string]$ShortcutDirectory,
        [Parameter(Mandatory)][string]$TargetDirectory,
        [Parameter(Mandatory)][bool]$SystemDiscovery
    )
    $rootMap = @{}
    $rootOrder = New-Object System.Collections.ArrayList
    $direct = New-Object System.Collections.ArrayList

    $addRoot = {
        param([string]$Path, [string]$Source, [switch]$RequireMarker)
        if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
        if (-not (Test-IsLocalAbsolutePath -Path $Path)) { return $false }
        try { $full = ConvertTo-FullPath $Path } catch { return $false }
        if (-not (Test-Path -LiteralPath $full -PathType Container)) { return $false }
        if ($RequireMarker -and -not (Test-ClowderInstallRoot -Root $full)) { return $false }
        $key = $full.ToLowerInvariant()
        if (-not $rootMap.ContainsKey($key)) {
            $sources = New-Object System.Collections.ArrayList
            [void]$sources.Add($Source)
            $entry = [pscustomobject]@{ Path = $full; Sources = $sources }
            $rootMap[$key] = $entry
            [void]$rootOrder.Add($entry)
        } elseif (-not ($rootMap[$key].Sources -contains $Source)) {
            [void]$rootMap[$key].Sources.Add($Source)
        }
        return $true
    }

    # 1. Last portable installation pointer.
    $currentRecordPath = Join-Path $Destination 'current-installation.json'
    if (Test-Path -LiteralPath $currentRecordPath -PathType Leaf) {
        try {
            $record = [IO.File]::ReadAllText($currentRecordPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
            if ($record -and $record.PSObject.Properties['directory'] -and $record.directory) {
                [void](& $addRoot ([string]$record.directory) 'current-installation')
            }
        } catch { Write-InstallerWarning "Could not read current-installation.json: $($_.Exception.Message)" }
    }

    # 2. Existing Desktop shortcut, only when it points at desktop-dist\Clowder AI.exe.
    $desktopLnk = Join-Path $ShortcutDirectory 'Clowder AI.lnk'
    if (Test-Path -LiteralPath $desktopLnk -PathType Leaf) {
        try {
            $shell = New-Object -ComObject WScript.Shell
            $shortcut = $shell.CreateShortcut($desktopLnk)
            $targetPath = [string]$shortcut.TargetPath
            if ($targetPath) {
                $normalizedTarget = $targetPath -replace '/', '\'
                if ($normalizedTarget -match '(?i)\\desktop-dist\\Clowder AI\.exe$') {
                    $shortcutRoot = Split-Path -Parent (Split-Path -Parent $normalizedTarget)
                    [void](& $addRoot $shortcutRoot 'desktop-shortcut')
                }
            }
            [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut)
            [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
        } catch { Write-InstallerWarning "Could not inspect existing desktop shortcut: $($_.Exception.Message)" }
    }

    # 3. Target directory itself (same slot rebuild or inplace swap).
    [void](& $addRoot $TargetDirectory 'install-target')

    if ($SystemDiscovery) {
        # 4. Running Clowder AI processes -> infer their installation roots.
        $clowderProcesses = @(Get-Win32ProcessesByName -Names @('Clowder AI.exe', 'Clowder AI Helper.exe'))
        $clowderPids = New-Object System.Collections.Generic.HashSet[int]
        foreach ($process in $clowderProcesses) {
            [void]$clowderPids.Add([int]$process.ProcessId)
            $inferred = Get-ClowderRootFromExecutable -ExecutablePath $process.ExecutablePath
            if ($inferred) { [void](& $addRoot $inferred 'running-process') }
            [void]$direct.Add([pscustomobject]@{
                ProcessId      = $process.ProcessId
                Name           = $process.Name
                ExecutablePath = $process.ExecutablePath
                CommandLine    = $process.CommandLine
                Kind           = 'clowder'
            })
        }

        # 5. Uninstall registry entries (old Inno Setup installations).
        $registryInstallations = @(Get-RegistryLegacyInstallations)
        foreach ($legacy in $registryInstallations) {
            [void](& $addRoot $legacy.Path 'registry-uninstall')
            if ($legacy.Path -ine $Destination) {
                [void]$script:LegacyInstallations.Add($legacy)
            }
        }

        # 6. Residual node.exe / redis-server.exe processes rooted in a Clowder
        # install tree (or direct children of an old Clowder main process).
        # Redis is included explicitly: an orphaned redis-server can keep the
        # Redis port bound after the old Electron main process is gone.
        $knownRoots = @($rootOrder | ForEach-Object { $_.Path })
        $residualProcesses = @(Get-Win32ProcessesByName -Names @('node.exe', 'redis-server.exe'))
        foreach ($process in $residualProcesses) {
            if ([string]::IsNullOrWhiteSpace($process.CommandLine) -and [string]::IsNullOrWhiteSpace($process.ExecutablePath)) { continue }
            $normalizedCommand = $process.CommandLine -replace '/', '\'
            $matchedRoot = $null
            foreach ($known in $knownRoots) {
                $prefix = $known.TrimEnd('\') + '\'
                if ($process.ExecutablePath -and $process.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
                    $matchedRoot = $known
                    break
                }
                if ($normalizedCommand -and $normalizedCommand.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $matchedRoot = $known
                    break
                }
                if ($matchedRoot) { break }
            }
            if (-not $matchedRoot -and -not [string]::IsNullOrWhiteSpace($process.CommandLine)) {
                foreach ($candidate in @(Get-CommandLineRootCandidates -CommandLine $process.CommandLine)) {
                    if (Test-ClowderInstallRoot -Root $candidate) {
                        if (& $addRoot $candidate 'node-command-line') { $matchedRoot = $candidate }
                        break
                    }
                }
            }
            $isDescendant = $clowderPids.Contains([int]$process.ParentProcessId)
            if ($matchedRoot -or $isDescendant) {
                [void]$direct.Add([pscustomobject]@{
                    ProcessId      = $process.ProcessId
                    Name           = $process.Name
                    ExecutablePath = $process.ExecutablePath
                    CommandLine    = $process.CommandLine
                    Kind           = if ($process.Name -ieq 'redis-server.exe') { 'redis' } else { 'node' }
                })
            }
        }
    }

    return [pscustomobject]@{
        Roots          = @($rootOrder)
        DirectProcesses = @($direct)
        Legacy         = @($script:LegacyInstallations)
        SystemDiscovery = $SystemDiscovery
    }
}

function Get-ChildPowerShellPath {
    $candidate = Join-Path (Join-Path (Join-Path $env:SystemRoot 'System32') 'WindowsPowerShell\v1.0') 'powershell.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    try {
        $current = (Get-Process -Id $PID).Path
        if ($current -and (Test-Path -LiteralPath $current -PathType Leaf)) { return $current }
    } catch { }
    if ($PSHOME) {
        foreach ($name in @('powershell.exe', 'pwsh.exe')) {
            $fallback = Join-Path $PSHOME $name
            if (Test-Path -LiteralPath $fallback -PathType Leaf) { return $fallback }
        }
    }
    throw 'No PowerShell executable is available to run post-install scripts.'
}

function Invoke-StopScriptForRoot {
    param(
        [Parameter(Mandatory)][string]$Root,
        [Parameter(Mandatory)][string]$StopScript
    )
    $result = Invoke-CapturedProcess -FilePath $script:ChildPowerShell `
        -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $StopScript, '-AppDir', $Root, '-WaitSeconds', '8') `
        -WorkingDirectory $Root -AllowFailure
    if ($result.ExitCode -ne 0) {
        throw "Failed to stop old Clowder AI processes under '$Root' (exit $($result.ExitCode)): $($result.StdErr.Trim()) $($result.StdOut.Trim())"
    }
}

function Stop-VerifiedDiscoveredProcesses {
    param([object[]]$DirectProcesses = @())
    if (-not $DirectProcesses -or $DirectProcesses.Count -eq 0) { return }
    $wanted = @($DirectProcesses | Where-Object { $_ -and $_.ProcessId -gt 0 })
    if ($wanted.Count -eq 0) { return }
    $names = @($wanted | ForEach-Object { $_.Name } | Select-Object -Unique)
    $live = @(Get-Win32ProcessesByName -Names $names)
    $liveByPid = @{}
    foreach ($process in $live) { $liveByPid[$process.ProcessId] = $process }
    $stoppedAny = $false
    foreach ($entry in $wanted) {
        if (-not $liveByPid.ContainsKey([int]$entry.ProcessId)) { continue }
        $current = $liveByPid[[int]$entry.ProcessId]
        $verified = $false
        if ($entry.ExecutablePath -and $current.ExecutablePath -and ($entry.ExecutablePath -ieq $current.ExecutablePath)) { $verified = $true }
        if ($entry.CommandLine -and $current.CommandLine -and ($entry.CommandLine -ieq $current.CommandLine)) { $verified = $true }
        # Clowder AI.exe / Clowder AI Helper.exe are unique application names;
        # stop them even when an elevated process hides its executable path.
        if ($entry.Kind -eq 'clowder' -and ($current.Name -in @('Clowder AI.exe', 'Clowder AI Helper.exe'))) { $verified = $true }
        if (-not $verified) { continue }
        try {
            Stop-Process -Id ([int]$entry.ProcessId) -Force -ErrorAction Stop
            $stoppedAny = $true
        } catch {
            Write-InstallerWarning "Could not stop discovered process $($entry.ProcessId): $($_.Exception.Message)"
        }
    }
    if ($stoppedAny) {
        $deadline = (Get-Date).AddSeconds(3)
        while ((Get-Date) -lt $deadline) {
            $still = @($wanted | Where-Object { Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue })
            if ($still.Count -eq 0) { return }
            Start-Sleep -Milliseconds 150
        }
        $remaining = @($wanted | Where-Object { Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue })
        if ($remaining.Count -gt 0) {
            throw "Old Clowder AI processes are still running after bounded cleanup: $(($remaining | ForEach-Object { $_.ProcessId }) -join ', ')"
        }
    }
}

function Get-ClowderPortList {
    param([object[]]$Roots = @())
    $ports = New-Object System.Collections.Generic.List[int]
    foreach ($root in @($Roots)) {
        if ([string]::IsNullOrWhiteSpace([string]$root)) { continue }
        $envPath = Join-Path ([string]$root) '.env'
        if (-not (Test-Path -LiteralPath $envPath -PathType Leaf)) { continue }
        try {
            foreach ($line in @(Get-Content -LiteralPath $envPath -ErrorAction Stop)) {
                if ($line -match '^\s*(?:FRONTEND_PORT|API_SERVER_PORT|REDIS_PORT)\s*=\s*(\d{2,5})\s*$') {
                    $value = [int]$Matches[1]
                    if ($value -gt 0 -and $value -le 65535 -and -not $ports.Contains($value)) { [void]$ports.Add($value) }
                }
            }
        } catch { continue }
    }
    return @($ports | Sort-Object)
}

function Stop-ClowderOwnedResidualProcesses {
    param([object[]]$Roots = @())
    $prefixes = @($Roots | Where-Object { $_ } | ForEach-Object { ([string]$_).TrimEnd('\') + '\' })
    if ($prefixes.Count -eq 0) { return }
    $candidates = @(Get-Win32ProcessesByName -Names @('Clowder AI.exe', 'Clowder AI Helper.exe', 'node.exe', 'redis-server.exe'))
    $owned = New-Object System.Collections.ArrayList
    foreach ($process in $candidates) {
        if ([int]$process.ProcessId -eq $PID) { continue }
        $isUnder = $false
        if ($process.ExecutablePath) {
            foreach ($prefix in $prefixes) {
                if ($process.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $isUnder = $true; break }
            }
        }
        if (-not $isUnder -and $process.CommandLine) {
            $normalized = $process.CommandLine -replace '/', '\'
            foreach ($prefix in $prefixes) {
                if ($normalized.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $isUnder = $true; break }
            }
        }
        if ($isUnder) { [void]$owned.Add($process) }
    }
    if ($owned.Count -eq 0) { return }
    foreach ($process in $owned) {
        try {
            Write-InstallerLog "Stopping residual Clowder-owned process $($process.Name) (pid $($process.ProcessId)) ..."
            Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction Stop
        } catch {
            Write-InstallerWarning "Could not stop residual process $($process.ProcessId): $($_.Exception.Message)"
        }
    }
    $deadline = (Get-Date).AddSeconds(4)
    while ((Get-Date) -lt $deadline) {
        $alive = @($owned | Where-Object { Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue })
        if ($alive.Count -eq 0) { return }
        Start-Sleep -Milliseconds 150
    }
    $remaining = @($owned | Where-Object { Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue })
    if ($remaining.Count -gt 0) {
        $remainingText = ($remaining | ForEach-Object { $_.Name + ' pid=' + $_.ProcessId }) -join ', '
        throw ("Old Clowder AI-owned processes are still running after residual cleanup: " + $remainingText)
    }
}

function Assert-ClowderPortsAvailable {
    param([object[]]$Roots = @())
    $ports = @(Get-ClowderPortList -Roots $Roots)
    if ($ports.Count -eq 0) { return }
    $occupiedLines = @()
    foreach ($port in $ports) {
        $connections = @(Get-NetTCPConnection -State Listen -LocalPort ([int]$port) -ErrorAction SilentlyContinue)
        if ($connections.Count -eq 0) { continue }
        foreach ($connection in $connections) {
            $ownerPid = [int]$connection.OwningProcess
            if ($ownerPid -le 0) { continue }
            $procName = 'unknown'
            $procPath = 'unknown'
            $proc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$ownerPid" -ErrorAction SilentlyContinue
            if ($proc) {
                if ($proc.Name) { $procName = [string]$proc.Name }
                if ($proc.ExecutablePath) { $procPath = [string]$proc.ExecutablePath }
            }
            $occupiedLines += ('port ' + $port + ' is held by PID ' + $ownerPid + ' ' + $procName + ' (' + $procPath + ')')
        }
    }
    if ($occupiedLines.Count -gt 0) {
        $detail = $occupiedLines -join '; '
        throw "Clowder AI ports are still occupied after stopping old instances: $detail. Exit the listed process or close the program using the port, then rerun the installer."
    }
}

function Assert-CorePayloadComplete {
    param([Parameter(Mandatory)][string]$Root)
    return (Test-CorePayloadComplete -Root $Root)
}

function Ensure-ScriptsNodeModulesJunction {
    param([Parameter(Mandatory)][string]$Target)
    $apiNodeModules = Join-Path $Target 'packages\api\node_modules'
    if (-not (Test-Path -LiteralPath $apiNodeModules -PathType Container)) { return $false }
    $linkPath = Join-Path $Target 'scripts\node_modules'
    $existing = Get-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
    if ($existing) { return $false }
    $scriptsDir = Split-Path -Parent $linkPath
    if (-not (Test-Path -LiteralPath $scriptsDir -PathType Container)) {
        New-Item -ItemType Directory -Path $scriptsDir -Force | Out-Null
    }
    $created = $false
    try {
        New-Item -ItemType Junction -Path $linkPath -Target $apiNodeModules -ErrorAction Stop | Out-Null
        $created = $true
    } catch {
        $cmdLine = 'mklink /J "' + $linkPath + '" "' + $apiNodeModules + '"'
        $result = Invoke-CapturedProcess -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList @('/d', '/c', $cmdLine) -WorkingDirectory $Target -AllowFailure
        if ($result.ExitCode -eq 0) { $created = $true }
    }
    if (-not $created) { throw "Could not create scripts\node_modules junction for $Target." }
    $item = Get-Item -LiteralPath $linkPath -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
        throw "scripts\node_modules was not created as a junction: $linkPath"
    }
    return $true
}

function Invoke-TargetPowerShellScript {
    param(
        [Parameter(Mandatory)][string]$Target,
        [Parameter(Mandatory)][string]$ScriptPath,
        [Parameter(Mandatory)][string[]]$Arguments,
        [Parameter(Mandatory)][string]$Label
    )
    $result = Invoke-CapturedProcess -FilePath $script:ChildPowerShell `
        -ArgumentList (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath) + $Arguments) `
        -WorkingDirectory $Target -AllowFailure
    if ($result.ExitCode -ne 0) {
        throw "$Label failed (exit $($result.ExitCode)): $($result.StdErr.Trim()) $($result.StdOut.Trim())"
    }
}

function Initialize-InstalledTarget {
    param(
        [Parameter(Mandatory)][string]$Target,
        [Parameter(Mandatory)][string]$ProfileRoot,
        [Parameter(Mandatory)][bool]$SkipAgentHooks
    )
    $junctionCreated = $false
    try { $junctionCreated = Ensure-ScriptsNodeModulesJunction -Target $Target } catch { throw }
    if ($junctionCreated) { Write-InstallerLog "Created scripts\node_modules junction." }

    $profileArgs = @()
    if ($ProfileRoot) { $profileArgs += @('-UserProfileRoot', $ProfileRoot) }

    $postInstallScript = Join-Path $Target 'scripts\post-install-offline.ps1'
    if (Test-Path -LiteralPath $postInstallScript -PathType Leaf) {
        Write-InstallerLog 'Running post-install-offline.ps1 ...'
        Invoke-TargetPowerShellScript -Target $Target -ScriptPath $postInstallScript `
            -Arguments (@('-AppDir', $Target) + $profileArgs) -Label 'post-install-offline.ps1'
        if (-not $SkipAgentHooks) {
            Write-InstallerLog 'Running post-install-offline.ps1 -AgentHooksOnly ...'
            Invoke-TargetPowerShellScript -Target $Target -ScriptPath $postInstallScript `
                -Arguments (@('-AppDir', $Target, '-AgentHooksOnly') + $profileArgs) -Label 'post-install-offline.ps1 -AgentHooksOnly'
        } else {
            Write-InstallerLog 'Skipped agent hook sync (-SkipHooks).'
        }
    } else {
        Write-InstallerWarning "Post-install script is not present in this ZIP: $postInstallScript"
    }

    $configScript = Join-Path $Target 'scripts\generate-desktop-config.ps1'
    if (Test-Path -LiteralPath $configScript -PathType Leaf) {
        Write-InstallerLog 'Running generate-desktop-config.ps1 ...'
        Invoke-TargetPowerShellScript -Target $Target -ScriptPath $configScript `
            -Arguments @('-AppDir', $Target, '-InstallType', 'portable') -Label 'generate-desktop-config.ps1'
    } else {
        Write-InstallerWarning "Desktop config script is not present in this ZIP: $configScript"
    }
}

function Read-SourceShaFromPayload {
    param([Parameter(Mandatory)][string]$Target, [string]$ManifestSourceSha)
    if ($ManifestSourceSha -and $ManifestSourceSha -match '^[0-9a-fA-F]{40}$') { return $ManifestSourceSha.ToLowerInvariant() }
    foreach ($relative in @('packages\api\dist\.build-commit', 'packages\web\.next\.build-commit')) {
        $path = Join-Path $Target $relative
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        try {
            $value = ([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)).Trim()
            if ($value -match '^[0-9a-fA-F]{40}$') { return $value.ToLowerInvariant() }
        } catch { }
    }
    return $null
}

function New-ClowderShortcut {
    param(
        [Parameter(Mandatory)][string]$LnkPath,
        [Parameter(Mandatory)][string]$TargetExe,
        [Parameter(Mandatory)][string]$WorkingDirectory,
        [Parameter(Mandatory)][string]$IconLocation
    )
    $parent = Split-Path -Parent $LnkPath
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $shell = New-Object -ComObject WScript.Shell
    try {
        $shortcut = $shell.CreateShortcut($LnkPath)
        $shortcut.TargetPath = $TargetExe
        $shortcut.WorkingDirectory = $WorkingDirectory
        $shortcut.IconLocation = $IconLocation
        $shortcut.Description = 'Clowder AI'
        $shortcut.Save()
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut)
    } finally {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
    }
}

function Start-ClowderApplication {
    param([Parameter(Mandatory)][string]$Target)
    $exe = Join-Path $Target 'desktop-dist\Clowder AI.exe'
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.WorkingDirectory = $Target
    $psi.UseShellExecute = $false
    foreach ($name in @('ELECTRON_RUN_AS_NODE', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID')) {
        try {
            if ($psi.EnvironmentVariables.ContainsKey($name)) { $psi.EnvironmentVariables.Remove($name) }
        } catch { }
    }
    $process = [System.Diagnostics.Process]::Start($psi)
    if (-not $process) { throw "Could not launch $exe." }
    return [int]$process.Id
}

function Get-LegacyNoticeText {
    param([object[]]$Legacy = @())
    if (-not $Legacy -or $Legacy.Count -eq 0) { return $null }
    $paths = @($Legacy | ForEach-Object { $_.Path }) -join '; '
    return "检测到旧版 Clowder AI 安装目录：$paths。已停止旧版进程并更新桌面快捷方式，建议后续在系统设置中卸载旧版以免开始菜单出现重复入口。"
}

try {
    # ---------------------------------------------------------------------
    # Preconditions: FullLanguage, 64-bit Windows x64, local destination, no
    # junction/symlink in the destination or its ancestors.
    # ---------------------------------------------------------------------
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
        throw "FullLanguage mode is required; current mode is $($ExecutionContext.SessionState.LanguageMode)."
    }
    if (-not [Environment]::Is64BitOperatingSystem -or -not [Environment]::Is64BitProcess) {
        throw 'Clowder AI portable installer requires 64-bit Windows and a 64-bit PowerShell process (x64).'
    }
    $architecture = [string]$env:PROCESSOR_ARCHITECTURE
    if ($architecture -ne 'AMD64') {
        throw "Clowder AI portable installer requires Windows x64 (AMD64); detected '$architecture'."
    }

    $Destination = ConvertTo-FullPath $Destination
    if (-not (Test-IsLocalAbsolutePath -Path $Destination)) {
        throw "Destination must be an absolute local drive path (for example C:\ClowderAI): $Destination"
    }
    $script:Result.destination = $Destination
    Reject-ReparseAncestors -Path $Destination

    $effectiveShortcutDir = if ([string]::IsNullOrWhiteSpace($ShortcutDir)) { [Environment]::GetFolderPath('Desktop') } else { $ShortcutDir }
    if ([string]::IsNullOrWhiteSpace($effectiveShortcutDir)) { $effectiveShortcutDir = Join-Path $env:USERPROFILE 'Desktop' }
    $effectiveShortcutDir = ConvertTo-FullPath $effectiveShortcutDir
    $effectiveStartMenuDir = if ([string]::IsNullOrWhiteSpace($StartMenuDir)) { [Environment]::GetFolderPath('Programs') } else { $StartMenuDir }
    if ([string]::IsNullOrWhiteSpace($effectiveStartMenuDir)) { $effectiveStartMenuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs' }
    $effectiveStartMenuDir = ConvertTo-FullPath $effectiveStartMenuDir

    $profileRoot = $null
    if (-not [string]::IsNullOrWhiteSpace($UserProfileRoot)) {
        if (-not [IO.Path]::IsPathRooted($UserProfileRoot)) { throw '-UserProfileRoot must be an absolute path.' }
        $profileRoot = ConvertTo-FullPath $UserProfileRoot
    } else {
        $profileRoot = [Environment]::GetFolderPath('UserProfile')
        if (-not $profileRoot) { $profileRoot = $env:USERPROFILE }
        if ($profileRoot) { $profileRoot = ConvertTo-FullPath $profileRoot }
    }

    $script:ChildPowerShell = Get-ChildPowerShellPath
    Write-InstallerLog "Clowder AI portable installer (mode=$($script:Mode), destination=$Destination)"

    # ---------------------------------------------------------------------
    # Resolve ZIP and checksum, then verify SHA-256 before touching the target.
    # ---------------------------------------------------------------------
    $resolvedZip = Resolve-PortableZip -ZipPath $ZipPath
    $zipName = [IO.Path]::GetFileName($resolvedZip)
    $script:Result.zipPath = $resolvedZip
    $script:Result.zipName = $zipName
    $archiveSha256 = Get-Sha256Hex -Path $resolvedZip
    $script:Result.archiveSha256 = $archiveSha256

    $checksumExpectation = $null
    if ($SkipChecksum) {
        Write-InstallerWarning 'Checksum verification skipped because -SkipChecksum was explicitly supplied; this is for local diagnostics only.'
        $script:Result.checksumSource = 'skipped'
        $script:Result.checksumVerified = $false
    } else {
        $checksumFile = Resolve-ChecksumFile -ZipPath $resolvedZip -ChecksumPath $ChecksumPath
        $script:Result.checksumPath = $checksumFile
        $checksumExpectation = Resolve-ChecksumExpectation -ChecksumFile $checksumFile -ZipFile $resolvedZip
        $script:Result.checksumSource = $checksumExpectation.Source
        if ($archiveSha256 -ne $checksumExpectation.Sha256) {
            throw "SHA-256 checksum mismatch for '$zipName': expected $($checksumExpectation.Sha256), actual $archiveSha256. Refusing to install."
        }
        $script:Result.checksumVerified = $true
        Write-InstallerLog "SHA-256 verified ($($checksumExpectation.Source)): $archiveSha256"
    }

    # ---------------------------------------------------------------------
    # Inspect every ZIP entry before extraction. This also reads the version
    # without writing anything, so target/long-path checks happen pre-extract.
    # ---------------------------------------------------------------------
    $inspection = Get-SafeZipInspection -ZipFile $resolvedZip
    $version = [string]$inspection.Version
    $script:Result.version = $version

    $selection = Resolve-TargetSelection -Destination $Destination -Version $version -ArchiveSha256 $archiveSha256 -Mode $script:Mode
    $target = $selection.Target
    $reused = [bool]$selection.Reused
    $script:Result.directory = $target
    Reject-ReparseAncestors -Path $target
    Write-InstallerLog "Selected target: $target (reused=$reused)"

    # LongPathsEnabled is machine-wide and cannot be changed without admin.
    # Block before extraction when the projected longest path is close to MAX_PATH.
    $longPathsEnabled = Get-LongPathsEnabledValue
    $projectedMaxPath = $target.Length + 1 + $inspection.MaxEntryLength
    if ($longPathsEnabled -ne 1 -and $projectedMaxPath -ge 248) {
        throw ("Long path preflight failed: LongPathsEnabled is not enabled and target path length {0} + 1 + longest ZIP entry {1} = {2} is >= 248. " +
            "Use a shorter -Destination (for example: install-clowder.ps1 -Destination C:\ClowderAI) or enable LongPathsEnabled.") -f $target.Length, $inspection.MaxEntryLength, $projectedMaxPath
    }

    # Discover old installations. System-wide discovery (running Clowder AI.exe,
    # uninstall registry entries, residual system-node command lines) is skipped
    # automatically for isolated/test invocations.
    $discovery = Discover-OldInstallations -Destination $Destination -ShortcutDirectory $effectiveShortcutDir -TargetDirectory $target -SystemDiscovery $script:SystemDiscoveryEnabled
    $script:LegacyInstallations = @($discovery.Legacy)
    $script:Result.legacyInstallationsDetected = @($discovery.Legacy)
    if ($discovery.Legacy.Count -gt 0) {
        $script:LegacyNotice = Get-LegacyNoticeText -Legacy $discovery.Legacy
        $script:Result.legacyInstallationNotice = $script:LegacyNotice
    }

    # Stop roots that carry their own stop script before extraction. Roots that
    # predate the script are stopped after extraction with the staged new script.
    $deferredRoots = New-Object System.Collections.ArrayList
    foreach ($oldRoot in @($discovery.Roots)) {
        if (-not $oldRoot -or -not $oldRoot.Path) { continue }
        if ($oldRoot.Path -ieq $target -and $reused) { continue }
        $oldStopScript = Join-Path $oldRoot.Path 'scripts\stop-installed-desktop.ps1'
        if (Test-Path -LiteralPath $oldStopScript -PathType Leaf) {
            Write-InstallerLog "Stopping old Clowder AI processes under $($oldRoot.Path) ..."
            Invoke-StopScriptForRoot -Root $oldRoot.Path -StopScript $oldStopScript
        } else {
            [void]$deferredRoots.Add($oldRoot)
        }
    }

    if ($reused) {
        Write-InstallerLog "Reusing verified installation slot: $target"
        $reusedStopScript = Join-Path $target 'scripts\stop-installed-desktop.ps1'
        foreach ($oldRoot in @($deferredRoots)) {
            if (-not $oldRoot -or -not $oldRoot.Path) { continue }
            if ($oldRoot.Path -ieq $target) { continue }
            if (-not (Test-Path -LiteralPath $reusedStopScript -PathType Leaf)) {
                throw "No stop-installed-desktop.ps1 is available to stop old installation '$($oldRoot.Path)'."
            }
            Write-InstallerLog "Stopping old Clowder AI processes under $($oldRoot.Path) ..."
            Invoke-StopScriptForRoot -Root $oldRoot.Path -StopScript $reusedStopScript
        }
        if ($discovery.DirectProcesses.Count -gt 0) {
            Stop-VerifiedDiscoveredProcesses -DirectProcesses @($discovery.DirectProcesses)
        }
        $knownRootsForStop = @($discovery.Roots | ForEach-Object { $_.Path })
        Stop-ClowderOwnedResidualProcesses -Roots $knownRootsForStop
        if ($script:SystemDiscoveryEnabled) {
            Assert-ClowderPortsAvailable -Roots $knownRootsForStop
        }
        $installRecord = Get-InstallationRecord -Directory $target
        if (-not $installRecord) { throw "Existing install receipt is missing: $(Join-Path $target 'installation.json')" }
        $sourceSha = if ($installRecord.PSObject.Properties['sourceSha']) { [string]$installRecord.sourceSha } else { $null }
        $executableSha256 = Get-Sha256Hex -Path (Join-Path $target 'desktop-dist\Clowder AI.exe')
        $installedAt = [string]$installRecord.installedAt
        $reusedZipName = if ($installRecord.PSObject.Properties['zipName'] -and $installRecord.zipName) { [string]$installRecord.zipName } else { $zipName }
        $reusedArchiveSha = [string]$installRecord.archiveSha256
        $currentRecord = [ordered]@{
            schemaVersion      = 1
            version            = $version
            zipName            = $reusedZipName
            archiveSha256      = $reusedArchiveSha
            sourceSha          = $sourceSha
            executableSha256   = $executableSha256
            mode               = $script:Mode
            installedAt        = $installedAt
            directory          = $target
        }
        $currentPath = Join-Path $Destination 'current-installation.json'
        Write-JsonAtomic -Path $currentPath -Object $currentRecord
        $script:Result.currentInstallationPath = $currentPath
        $script:Result.installedAt = $installedAt
        $script:Result.sourceSha = $sourceSha
        $script:Result.executableSha256 = $executableSha256
        $script:Result.installation = $installRecord
        $script:Result.reused = $true
        if (-not $NoShortcut) {
            $desktopLnk = Join-Path $effectiveShortcutDir 'Clowder AI.lnk'
            $startMenuLnk = Join-Path (Join-Path $effectiveStartMenuDir 'Clowder AI') 'Clowder AI.lnk'
            $exePath = Join-Path $target 'desktop-dist\Clowder AI.exe'
            $iconPath = Join-Path $target 'desktop\assets\icon.ico'
            New-ClowderShortcut -LnkPath $desktopLnk -TargetExe $exePath -WorkingDirectory $target -IconLocation $iconPath
            New-ClowderShortcut -LnkPath $startMenuLnk -TargetExe $exePath -WorkingDirectory $target -IconLocation $iconPath
            $script:Result.desktopShortcut = $desktopLnk
            $script:Result.startMenuShortcut = $startMenuLnk
        }
        if (-not $NoLaunch) {
            $launchPid = Start-ClowderApplication -Target $target
            $script:Result.launched = $true
            $script:Result.launchPid = $launchPid
        }
        if ($script:LegacyNotice) {
            Write-InstallerLog $script:LegacyNotice
        }
        $script:Success = $true
        $script:Result.success = $true
        $script:Result.status = 'reused'
    } else {
        # -----------------------------------------------------------------
        # Staging extraction under <Destination>\.install-<guid>\app.
        # Nothing is created in the destination before checksum, ZIP safety
        # and long-path preflight checks have passed.
        # -----------------------------------------------------------------
        if (-not (Test-Path -LiteralPath $Destination -PathType Container)) {
            New-Item -ItemType Directory -Path $Destination -Force | Out-Null
        }
        $stagingRoot = Join-Path $Destination ('.install-' + [guid]::NewGuid().ToString('N'))
        $unpacked = Join-Path $stagingRoot 'app'
        New-Item -ItemType Directory -Path $unpacked -Force | Out-Null
        $script:StagingRoot = $stagingRoot
        $script:Result.stagingPath = $stagingRoot

        $tarPath = Join-Path (Join-Path $env:SystemRoot 'System32') 'tar.exe'
        if (Test-Path -LiteralPath $tarPath -PathType Leaf) {
            Write-InstallerLog "Extracting with tar.exe to staging ..."
            $extract = Invoke-CapturedProcess -FilePath $tarPath -ArgumentList @('-xf', $resolvedZip, '-C', $unpacked) -WorkingDirectory $Destination -AllowFailure
            if ($extract.ExitCode -ne 0) {
                throw "tar.exe failed to extract '$zipName' (exit $($extract.ExitCode)): $($extract.StdErr.Trim()) $($extract.StdOut.Trim())"
            }
        } else {
            # Expand-Archive fallback cannot handle long paths; enforce MAX_PATH
            # before extraction rather than failing halfway through.
            if ($projectedMaxPath -ge 260) {
                throw ("Expand-Archive fallback blocked: LongPathsEnabled-aware tar.exe is unavailable and projected path length {0} + 1 + {1} = {2} is >= 260. " +
                    "Use a shorter -Destination (for example: -Destination C:\ClowderAI) or restore C:\Windows\System32\tar.exe.") -f $target.Length, $inspection.MaxEntryLength, $projectedMaxPath
            }
            Write-InstallerLog 'tar.exe is unavailable; falling back to Expand-Archive ...'
            Expand-Archive -LiteralPath $resolvedZip -DestinationPath $unpacked -Force
        }

        Assert-CorePayload -Root $unpacked

        $payloadPackagePath = Join-Path $unpacked 'desktop\package.json'
        if (Test-Path -LiteralPath $payloadPackagePath -PathType Leaf) {
            try {
                $payloadPackage = [IO.File]::ReadAllText($payloadPackagePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
                if ([string]$payloadPackage.version -ne $version) {
                    throw "Extracted desktop/package.json version '$($payloadPackage.version)' does not match ZIP preflight version '$version'."
                }
            } catch { if ($_.Exception.Message -like 'Extracted desktop*') { throw } else { throw "Could not verify extracted desktop/package.json: $($_.Exception.Message)" } }
        }

        # Old roots without their own stop script use the newly extracted script.
        $newStopScript = Join-Path $unpacked 'scripts\stop-installed-desktop.ps1'
        foreach ($oldRoot in @($deferredRoots)) {
            if (-not $oldRoot -or -not $oldRoot.Path) { continue }
            if ($oldRoot.Path -ieq $target -and $reused) { continue }
            if (-not (Test-Path -LiteralPath $newStopScript -PathType Leaf)) {
                throw "No stop-installed-desktop.ps1 is available to stop old installation '$($oldRoot.Path)'."
            }
            Write-InstallerLog "Stopping old Clowder AI processes under $($oldRoot.Path) ..."
            Invoke-StopScriptForRoot -Root $oldRoot.Path -StopScript $newStopScript
        }
        if ($discovery.DirectProcesses.Count -gt 0) {
            Stop-VerifiedDiscoveredProcesses -DirectProcesses @($discovery.DirectProcesses)
        }
        $knownRootsForStop = @($discovery.Roots | ForEach-Object { $_.Path })
        Stop-ClowderOwnedResidualProcesses -Roots $knownRootsForStop
        if ($script:SystemDiscoveryEnabled) {
            Assert-ClowderPortsAvailable -Roots $knownRootsForStop
        }

        $executableSha256 = Get-Sha256Hex -Path (Join-Path $unpacked 'desktop-dist\Clowder AI.exe')
        $sourceSha = Read-SourceShaFromPayload -Target $unpacked -ManifestSourceSha $(if ($checksumExpectation) { $checksumExpectation.ManifestSourceSha } else { $null })
        $installedAt = [DateTime]::UtcNow.ToString('o')
        $installRecord = [ordered]@{
            schemaVersion    = 1
            version          = $version
            zipName          = $zipName
            archiveSha256    = $archiveSha256
            sourceSha        = $sourceSha
            executableSha256 = $executableSha256
            mode             = $script:Mode
            installedAt      = $installedAt
        }

        # Swap into place. For an existing target (incomplete same-hash slot or
        # inplace current), keep it as .prev-<guid> until the new tree is fully
        # initialized; restore it if initialization fails.
        $prevDir = Join-Path $Destination ('.prev-' + [guid]::NewGuid().ToString('N'))
        $hadPrevious = Test-Path -LiteralPath $target -PathType Container
        $movedPrevious = $false
        $targetPlaced = $false
        try {
            if ($hadPrevious) {
                [IO.Directory]::Move($target, $prevDir)
                $movedPrevious = $true
            }
            [IO.Directory]::Move($unpacked, $target)
            $targetPlaced = $true
            Initialize-InstalledTarget -Target $target -ProfileRoot $profileRoot -SkipAgentHooks ([bool]$SkipHooks)
            Write-JsonAtomic -Path (Join-Path $target 'installation.json') -Object $installRecord
        } catch {
            $initError = $_
            if ($targetPlaced -and (Test-Path -LiteralPath $target -PathType Container)) {
                $failedPath = Join-Path $stagingRoot 'failed-app'
                try {
                    if (Test-Path -LiteralPath $failedPath) { Remove-Item -LiteralPath $failedPath -Recurse -Force -ErrorAction SilentlyContinue }
                    [IO.Directory]::Move($target, $failedPath)
                } catch {
                    Write-InstallerWarning "Could not move failed target aside for diagnostics: $($_.Exception.Message)"
                }
            }
            if ($movedPrevious -and -not (Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $prevDir -PathType Container)) {
                try { [IO.Directory]::Move($prevDir, $target) } catch { Write-InstallerWarning "Could not restore previous installation: $($_.Exception.Message)" }
            }
            throw $initError
        }
        if ($movedPrevious -and (Test-Path -LiteralPath $prevDir)) {
            try { Remove-Item -LiteralPath $prevDir -Recurse -Force -ErrorAction Stop }
            catch { Write-InstallerWarning "Could not remove previous installation directory '$prevDir': $($_.Exception.Message)" }
        }

        $currentPath = Join-Path $Destination 'current-installation.json'
        $currentRecord = [ordered]@{
            schemaVersion    = 1
            version          = $version
            zipName          = $zipName
            archiveSha256    = $archiveSha256
            sourceSha        = $sourceSha
            executableSha256 = $executableSha256
            mode             = $script:Mode
            installedAt      = $installedAt
            directory        = $target
        }
        Write-JsonAtomic -Path $currentPath -Object $currentRecord
        $script:Result.currentInstallationPath = $currentPath
        $script:Result.installedAt = $installedAt
        $script:Result.sourceSha = $sourceSha
        $script:Result.executableSha256 = $executableSha256
        $script:Result.installation = $installRecord
        $script:Result.reused = $false

        if (-not $NoShortcut) {
            $desktopLnk = Join-Path $effectiveShortcutDir 'Clowder AI.lnk'
            $startMenuLnk = Join-Path (Join-Path $effectiveStartMenuDir 'Clowder AI') 'Clowder AI.lnk'
            $exePath = Join-Path $target 'desktop-dist\Clowder AI.exe'
            $iconPath = Join-Path $target 'desktop\assets\icon.ico'
            New-ClowderShortcut -LnkPath $desktopLnk -TargetExe $exePath -WorkingDirectory $target -IconLocation $iconPath
            New-ClowderShortcut -LnkPath $startMenuLnk -TargetExe $exePath -WorkingDirectory $target -IconLocation $iconPath
            $script:Result.desktopShortcut = $desktopLnk
            $script:Result.startMenuShortcut = $startMenuLnk
        }

        if (-not $NoLaunch) {
            $launchPid = Start-ClowderApplication -Target $target
            $script:Result.launched = $true
            $script:Result.launchPid = $launchPid
        }

        if ($script:LegacyNotice) { Write-InstallerLog $script:LegacyNotice }
        $script:Success = $true
        $script:Result.success = $true
        $script:Result.status = 'installed'
    }

    # Update state fields for both fresh and reused paths.
    $script:Result.reused = $reused
    $script:Result.directory = $target
    $script:Result.legacyInstallationsDetected = @($script:LegacyInstallations)
    if ($script:LegacyNotice) { $script:Result.legacyInstallationNotice = $script:LegacyNotice }
} catch {
    $script:Success = $false
    $message = $_.Exception.Message
    $script:Result.success = $false
    $script:Result.status = 'failed'
    $script:Result.reused = $false
    $script:Result.error = $message
    $script:Result.errorType = $_.Exception.GetType().FullName
    $script:Result.errorMessage = $message
    $script:Result.legacyInstallationsDetected = @($script:LegacyInstallations)
    if ($script:LegacyNotice) { $script:Result.legacyInstallationNotice = $script:LegacyNotice }
    Write-InstallerLog ("ERROR: " + $message)
} finally {
    if ($script:Success -and $script:StagingRoot -and (Test-Path -LiteralPath $script:StagingRoot)) {
        try {
            Remove-Item -LiteralPath $script:StagingRoot -Recurse -Force -ErrorAction Stop
            $script:Result.stagingPath = $null
        } catch {
            Write-InstallerWarning "Could not clean staging directory '$($script:StagingRoot)': $($_.Exception.Message)"
        }
    }
}

$json = $script:Result | ConvertTo-Json -Depth 10
if (-not [string]::IsNullOrWhiteSpace($ResultPath)) {
    try {
        $resultFull = ConvertTo-FullPath $ResultPath
        Write-Utf8NoBom -Path $resultFull -Text ($json + "`n")
    } catch {
        Write-InstallerWarning "Could not write -ResultPath '$ResultPath': $($_.Exception.Message)"
    }
}
[Console]::Out.WriteLine($json)
if (-not $script:Success) { exit 1 }
exit 0
