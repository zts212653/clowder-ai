<#
.SYNOPSIS
  Builds a Windows release from a clean detached worktree based on a frozen ref.

.DESCRIPTION
  Resolves the real Host repository root from -HostRepoDir or this script's
  location, freezes -Ref to a 40-character commit, creates a detached temporary
  git worktree outside the repository, optionally cherry-picks local adaptation
  commits there, and runs desktop/scripts/build-desktop.ps1 with Windows
  PowerShell 5.1. Original worktree dirt and concurrent branch changes are not
  part of the build input.

.PARAMETER HostRepoDir
  Any directory inside the Host repository (or linked worktree). Defaults to
  this script's directory.

.PARAMETER Ref
  Commit or branch to freeze. Defaults to the current HEAD.

.PARAMETER CherryPick
  Comma-separated local adaptation commits to cherry-pick onto the detached
  worktree. The originals are recorded in release-summary.json.

.PARAMETER FeedbackVariant
  Bundled feedback package: public or intern.

.PARAMETER SkipPortableZip
  Build only the installer EXE and record portableZip as null.

.PARAMETER SkipInstaller
  Build only the portable ZIP plus install-clowder scripts and SHA256SUMS.txt.
  Requires a portable ZIP; cannot be combined with -SkipPortableZip.

.PARAMETER OfflineCacheDir
  Flat offline cache passed to build-desktop.ps1.

.PARAMETER OutDir
  Output directory outside the repository. Defaults to clowder-release-out
  beside the repository worktree.

.PARAMETER PreflightOnly
  Run build-desktop.ps1 -PreflightOnly in the isolated worktree.

.PARAMETER KeepWorktree
  Retain the detached temporary worktree for inspection.
#>
param(
    [string]$HostRepoDir,
    [string]$Ref = 'HEAD',
    [string[]]$CherryPick = @(),
    [ValidateSet('public', 'intern')]
    [string]$FeedbackVariant = 'public',
    [switch]$SkipPortableZip,
    [switch]$SkipInstaller,
    [string]$OfflineCacheDir,
    [string]$OutDir,
    [switch]$PreflightOnly,
    [switch]$KeepWorktree
)

$ErrorActionPreference = 'Stop'
$FeedbackVariant = $FeedbackVariant.ToLowerInvariant()
$script:Utf8NoBom = [Text.UTF8Encoding]::new($false)
$script:StartedAt = Get-Date
$script:Stopwatch = [Diagnostics.Stopwatch]::StartNew()
$script:InvocationDirectory = (Get-Location).Path
$script:ReleaseLogPath = $null
$script:WorktreeCreated = $false
$script:WorktreePath = $null
$script:WorktreeParent = $null

function ConvertTo-ClowderAbsolutePath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
    return [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

function Test-ClowderPathInside {
    param([string]$Path, [string]$Directory)
    $pathPrefix = [IO.Path]::GetFullPath($Path).TrimEnd('\') + '\'
    $dirPrefix = [IO.Path]::GetFullPath($Directory).TrimEnd('\') + '\'
    return $pathPrefix.StartsWith($dirPrefix, [StringComparison]::OrdinalIgnoreCase)
}

function Write-ClowderUtf8NoBom {
    param([string]$Path, [string]$Text)
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [IO.File]::WriteAllText($Path, $Text, $script:Utf8NoBom)
}

function Write-ReleaseLog {
    param([string]$Line)
    if (-not $script:ReleaseLogPath) { return }
    [IO.File]::AppendAllText($script:ReleaseLogPath, ($Line + "`r`n"), $script:Utf8NoBom)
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
    [void]$process.Start()
    $stdout = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    $code = $process.ExitCode
    $process.Dispose()
    if ($code -ne 0 -and -not $AllowFailure) {
        throw "$([IO.Path]::GetFileName($FilePath)) failed with exit code ${code}: $($stderr.Trim()) $($stdout.Trim())"
    }
    return [pscustomobject]@{ ExitCode = $code; StdOut = $stdout; StdErr = $stderr }
}

function Invoke-GitAt {
    param(
        [Parameter(Mandatory)][string]$Directory,
        [Parameter(Mandatory)][string[]]$Arguments,
        [switch]$AllowFailure
    )
    $gitArguments = @('-C', $Directory) + $Arguments
    return Invoke-CapturedProcess -FilePath $script:GitExe -ArgumentList $gitArguments -WorkingDirectory $Directory -AllowFailure:$AllowFailure
}

function Get-GitHead {
    param([Parameter(Mandatory)][string]$Directory)
    $result = Invoke-GitAt -Directory $Directory -Arguments @('rev-parse', 'HEAD')
    $value = ($result.StdOut | Select-Object -First 1).Trim()
    if ($value -notmatch '^[0-9a-f]{40}$') { throw "Could not resolve HEAD to a commit in $Directory" }
    return $value
}

function Get-FileSha256 {
    param([Parameter(Mandatory)][string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Resolve-Artifact {
    param(
        [Parameter(Mandatory)]$Record,
        [Parameter(Mandatory)][string]$Worktree,
        [Parameter(Mandatory)][string]$Kind
    )
    if ($null -eq $Record) { throw "$Kind record is missing from build-manifest.json" }
    $relative = [string]$Record.path
    if ([string]::IsNullOrWhiteSpace($relative)) { throw "$Kind record has no path" }
    $full = [IO.Path]::GetFullPath((Join-Path $Worktree ($relative -replace '/', '\')))
    if (-not (Test-ClowderPathInside $full $Worktree)) { throw "$Kind path escapes the isolated worktree: $relative" }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "$Kind artifact is missing: $relative" }
    $item = Get-Item -LiteralPath $full
    $sha256 = Get-FileSha256 $full
    if ($item.Length -ne [long]$Record.sizeBytes) {
        throw "$Kind size mismatch: manifest=$($Record.sizeBytes), actual=$($item.Length)"
    }
    if ($sha256 -ne ([string]$Record.sha256).ToLowerInvariant()) {
        throw "$Kind SHA-256 mismatch: manifest=$($Record.sha256), actual=$sha256"
    }
    $name = [IO.Path]::GetFileName($full)
    if ($Kind -eq 'installer' -and $name -notmatch '^ClowderAI-Setup-.+\.exe$') {
        throw "Unexpected installer filename: $name"
    }
    if ($Kind -eq 'portableZip' -and $name -notmatch '^ClowderAI-.+\.zip$') {
        throw "Unexpected portable zip filename: $name"
    }
    return [pscustomobject]@{ Path = $full; File = $name; SizeBytes = [long]$item.Length; Sha256 = $sha256 }
}

function Get-WorktreeFileArtifact {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Kind
    )
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    $item = Get-Item -LiteralPath $Path -ErrorAction Stop
    return [pscustomobject]@{
        Path = $item.FullName
        File = $item.Name
        SizeBytes = [long]$item.Length
        Sha256 = Get-FileSha256 $item.FullName
    }
}

function Remove-CreatedWorktree {
    if (-not $script:WorktreeCreated -or -not $script:WorktreePath) { return }
    $full = [IO.Path]::GetFullPath($script:WorktreePath)
    if (-not $script:WorktreeParent -or -not (Test-ClowderPathInside $full $script:WorktreeParent) -or
        [IO.Path]::GetFileName($full) -notlike 'clowder-release-*') {
        throw "Refusing to clean an unexpected worktree path: $full"
    }
    $removed = $false
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        if (-not (Test-Path -LiteralPath $full)) { $removed = $true; break }
        $result = Invoke-GitAt -Directory $script:RepositoryRoot -Arguments @('worktree', 'remove', '--force', $full) -AllowFailure
        if ($result.ExitCode -eq 0 -and -not (Test-Path -LiteralPath $full)) { $removed = $true; break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $removed -and (Test-Path -LiteralPath $full)) {
        Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
        if (Test-Path -LiteralPath $full) { throw "Could not remove temporary worktree: $full" }
    }
    [void](Invoke-GitAt -Directory $script:RepositoryRoot -Arguments @('worktree', 'prune') -AllowFailure)
    $list = (Invoke-GitAt -Directory $script:RepositoryRoot -Arguments @('worktree', 'list', '--porcelain')).StdOut
    $normalizedList = $list -replace '/', '\'
    if ($normalizedList.IndexOf($full, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        throw "Temporary worktree is still registered: $full"
    }
    Write-Host "Removed isolated worktree: $full"
}

try {
    if ($SkipInstaller -and $SkipPortableZip) {
        throw '-SkipInstaller and -SkipPortableZip cannot be used together; a portable ZIP is required when skipping the installer.'
    }
    $gitCommand = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $gitCommand) { throw 'git.exe is required' }
    $script:GitExe = $gitCommand.Source
    $script:PowerShellExe = Join-Path (Join-Path (Join-Path $env:SystemRoot 'System32') 'WindowsPowerShell\v1.0') 'powershell.exe'
    if (-not (Test-Path -LiteralPath $script:PowerShellExe -PathType Leaf)) {
        throw "Windows PowerShell 5.1 is required: $($script:PowerShellExe)"
    }
    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $nodeCommand) { throw 'node.exe is required' }
    $script:NodeExe = $nodeCommand.Source

    if ([string]::IsNullOrWhiteSpace($Ref)) { throw '-Ref must not be empty' }
    if ($Ref.StartsWith('-')) { throw 'Invalid -Ref value' }
    $lookupDir = if ([string]::IsNullOrWhiteSpace($HostRepoDir)) { $PSScriptRoot } else { $HostRepoDir }
    $lookupDir = [IO.Path]::GetFullPath($lookupDir)
    if (-not (Test-Path -LiteralPath $lookupDir -PathType Container)) {
        throw "Repository lookup directory does not exist: $lookupDir"
    }
    $topResult = Invoke-CapturedProcess -FilePath $script:GitExe -ArgumentList @('-C', $lookupDir, 'rev-parse', '--show-toplevel') `
        -WorkingDirectory $lookupDir -AllowFailure
    if ($topResult.ExitCode -ne 0 -or -not $topResult.StdOut.Trim()) {
        throw "Could not locate a Host git repository from '$lookupDir': $($topResult.StdErr.Trim())"
    }
    $script:RepositoryRoot = [IO.Path]::GetFullPath(($topResult.StdOut.Trim() -replace '/', '\')).TrimEnd('\')

    $refResult = Invoke-GitAt -Directory $script:RepositoryRoot -Arguments @('rev-parse', '--verify', '--quiet', ($Ref + '^{commit}')) -AllowFailure
    $upstreamBase = ($refResult.StdOut | Select-Object -First 1).Trim().ToLowerInvariant()
    if ($refResult.ExitCode -ne 0 -or $upstreamBase -notmatch '^[0-9a-f]{40}$') {
        throw "Ref '$Ref' does not resolve to a commit"
    }

    $cherryInputs = @()
    foreach ($raw in @($CherryPick)) {
        if ($null -eq $raw) { continue }
        foreach ($part in ($raw -split '[,;\s]+')) {
            if ($part) { $cherryInputs += $part }
        }
    }
    $cherryCandidates = @()
    foreach ($item in $cherryInputs) {
        if ($item.StartsWith('-')) { throw "Invalid -CherryPick commit: $item" }
        $resolved = Invoke-GitAt -Directory $script:RepositoryRoot -Arguments @('rev-parse', '--verify', '--quiet', ($item + '^{commit}')) -AllowFailure
        $sha = ($resolved.StdOut | Select-Object -First 1).Trim().ToLowerInvariant()
        if ($resolved.ExitCode -ne 0 -or $sha -notmatch '^[0-9a-f]{40}$') {
            throw "Cherry-pick commit '$item' was not found"
        }
        if (-not ($cherryCandidates -contains $sha)) { $cherryCandidates += $sha }
    }

    $originalHeadBefore = Get-GitHead -Directory $script:RepositoryRoot
    if ([string]::IsNullOrWhiteSpace($OutDir)) {
        $OutDir = Join-Path (Split-Path -Parent $script:RepositoryRoot) 'clowder-release-out'
    } elseif (-not [IO.Path]::IsPathRooted($OutDir)) {
        $OutDir = Join-Path $script:InvocationDirectory $OutDir
    }
    $OutDir = ConvertTo-ClowderAbsolutePath $OutDir
    if ($OutDir -ieq $script:RepositoryRoot -or (Test-ClowderPathInside $OutDir $script:RepositoryRoot)) {
        throw '-OutDir must be outside the Host repository and its source worktrees'
    }
    if (-not (Test-Path -LiteralPath $OutDir -PathType Container)) {
        New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    }
    $logsDir = Join-Path $OutDir 'logs'
    if (-not (Test-Path -LiteralPath $logsDir -PathType Container)) {
        New-Item -ItemType Directory -Path $logsDir -Force | Out-Null
    }
    $logName = if ($PreflightOnly) { 'preflight.log' } else { 'build.log' }
    $script:ReleaseLogPath = Join-Path $logsDir $logName
    Write-ClowderUtf8NoBom -Path $script:ReleaseLogPath -Text ''

    if (-not [string]::IsNullOrWhiteSpace($OfflineCacheDir)) {
        if (-not [IO.Path]::IsPathRooted($OfflineCacheDir)) {
            $OfflineCacheDir = Join-Path $script:InvocationDirectory $OfflineCacheDir
        }
        $OfflineCacheDir = ConvertTo-ClowderAbsolutePath $OfflineCacheDir
        if (-not (Test-Path -LiteralPath $OfflineCacheDir -PathType Container)) {
            throw "Offline cache directory does not exist: $OfflineCacheDir"
        }
    }

    Write-ReleaseLog "Clowder AI isolated Windows release build"
    Write-ReleaseLog "Started: $($script:StartedAt.ToUniversalTime().ToString('o'))"
    Write-ReleaseLog "Requested ref: $Ref"
    Write-ReleaseLog "Frozen upstreamBase: $upstreamBase"
    Write-ReleaseLog "Cherry-pick candidates: $($cherryCandidates -join ', ')"
    Write-ReleaseLog "Feedback variant: $FeedbackVariant"
    Write-ReleaseLog "Skip portable zip: $([bool]$SkipPortableZip)"
    Write-ReleaseLog "Skip installer: $([bool]$SkipInstaller)"
    Write-ReleaseLog "Preflight only: $([bool]$PreflightOnly)"

    $tempRoot = [IO.Path]::GetTempPath()
    if ($tempRoot -ieq $script:RepositoryRoot -or (Test-ClowderPathInside $tempRoot $script:RepositoryRoot)) {
        $tempRoot = Split-Path -Parent $script:RepositoryRoot
    }
    $script:WorktreeParent = Join-Path $tempRoot 'clowder-release-worktrees'
    if (-not (Test-Path -LiteralPath $script:WorktreeParent -PathType Container)) {
        New-Item -ItemType Directory -Path $script:WorktreeParent -Force | Out-Null
    }
    $worktreeId = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $script:WorktreePath = Join-Path $script:WorktreeParent ("clowder-release-$worktreeId")
    if (Test-Path -LiteralPath $script:WorktreePath) { throw "Temporary worktree already exists: $($script:WorktreePath)" }
    if (Test-ClowderPathInside $OutDir $script:WorktreePath) {
        throw '-OutDir must not be placed inside the isolated temporary worktree'
    }

    $addResult = Invoke-GitAt -Directory $script:RepositoryRoot -Arguments @('worktree', 'add', '--detach', $script:WorktreePath, $upstreamBase) -AllowFailure
    if ($addResult.ExitCode -ne 0) {
        throw "Could not create isolated detached worktree: $($addResult.StdErr.Trim())"
    }
    $script:WorktreeCreated = $true
    Write-ReleaseLog "Detached worktree created."
    if ((Get-GitHead -Directory $script:WorktreePath) -ne $upstreamBase) {
        throw 'New worktree did not start at upstreamBase'
    }

    $appliedCherryPicks = @()
    foreach ($sha in $cherryCandidates) {
        $ancestor = Invoke-GitAt -Directory $script:WorktreePath -Arguments @('merge-base', '--is-ancestor', $sha, 'HEAD') -AllowFailure
        if ($ancestor.ExitCode -eq 0) {
            Write-ReleaseLog "Skipped $sha (already included in the worktree history)"
            continue
        }
        if ($ancestor.ExitCode -ne 1) {
            throw "Could not inspect cherry-pick ancestor $sha`: $($ancestor.StdErr.Trim())"
        }
        $pick = Invoke-GitAt -Directory $script:WorktreePath -Arguments @(
            '-c', 'user.name=Clowder Release Build',
            '-c', 'user.email=release-build@localhost',
            '-c', 'commit.gpgsign=false',
            'cherry-pick', '--no-gpg-sign', $sha
        ) -AllowFailure
        if ($pick.ExitCode -ne 0) {
            throw "Cherry-pick $sha failed: $($pick.StdErr.Trim()) $($pick.StdOut.Trim())"
        }
        $appliedCherryPicks += $sha
        Write-ReleaseLog "Cherry-picked $sha onto detached worktree"
    }
    $expectedHead = Get-GitHead -Directory $script:WorktreePath
    Write-ReleaseLog "Final source HEAD (detached): $expectedHead"

    $tsconfigRelative = 'packages/web/tsconfig.json'
    $tsconfigPath = Join-Path $script:WorktreePath 'packages\web\tsconfig.json'
    $tsconfigBefore = $null
    if (Test-Path -LiteralPath $tsconfigPath -PathType Leaf) { $tsconfigBefore = Get-FileSha256 $tsconfigPath }
    $cleanBefore = Invoke-GitAt -Directory $script:WorktreePath -Arguments @('status', '--porcelain', '--untracked-files=no')
    if ($cleanBefore.StdOut.Trim()) {
        throw "Detached worktree is not clean before building: $($cleanBefore.StdOut.Trim())"
    }
    if ((Get-GitHead -Directory $script:WorktreePath) -ne $expectedHead) {
        throw 'HEAD changed before the build started'
    }

    # The optional deployment policy is recommended UNTRACKED (bundled/ is ignored).
    # A committed policy in the frozen ref is also supported: use its committed bytes
    # instead of overwriting it from the original worktree, so a policy commit cannot
    # turn into post-build tracked-source drift and abort artifact archiving.
    $policyRelative = 'bundled/team-defaults-policy.json'
    $policySource = Join-Path $script:RepositoryRoot $policyRelative
    $policyTarget = Join-Path $script:WorktreePath $policyRelative
    $policyTrackedResult = Invoke-GitAt -Directory $script:WorktreePath -Arguments @('ls-files', '--error-unmatch', '--', $policyRelative) -AllowFailure
    $policyTracked = ($policyTrackedResult.ExitCode -eq 0 -and $policyTrackedResult.StdOut.Trim())
    if ($policyTracked) {
        Write-ReleaseLog "Tracked optional team defaults policy present at frozen ref; using committed bytes (not overwriting from original worktree)."
    } elseif (Test-Path -LiteralPath $policySource -PathType Leaf) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $policyTarget) -Force | Out-Null
        Copy-Item -LiteralPath $policySource -Destination $policyTarget -Force
        Write-ReleaseLog "Copied optional untracked team defaults policy into the isolated build input."
    }

    $buildScript = Join-Path $script:WorktreePath 'desktop\scripts\build-desktop.ps1'
    if (-not (Test-Path -LiteralPath $buildScript -PathType Leaf)) {
        throw "build-desktop.ps1 is missing at the frozen ref: $buildScript"
    }
    $buildArguments = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $buildScript,
        '-FeedbackVariant', $FeedbackVariant
    )
    if ($SkipPortableZip) { $buildArguments += '-SkipPortableZip' }
    if ($SkipInstaller) { $buildArguments += '-SkipInstaller' }
    if ($OfflineCacheDir) { $buildArguments += @('-OfflineCacheDir', $OfflineCacheDir) }
    if ($PreflightOnly) { $buildArguments += '-PreflightOnly' }

    $argumentString = (($buildArguments | ForEach-Object { ConvertTo-WindowsArgument ([string]$_) }) -join ' ')
    Write-ReleaseLog "Invoking Windows PowerShell 5.1 build-desktop.ps1 in the detached worktree."
    $buildPsi = New-Object System.Diagnostics.ProcessStartInfo
    $buildPsi.FileName = $script:PowerShellExe
    $buildPsi.Arguments = $argumentString
    $buildPsi.WorkingDirectory = $script:WorktreePath
    $buildPsi.UseShellExecute = $false
    $buildPsi.RedirectStandardOutput = $true
    $buildPsi.RedirectStandardError = $true
    $buildPsi.CreateNoWindow = $true
    $buildProcess = New-Object System.Diagnostics.Process
    $buildProcess.StartInfo = $buildPsi
    [void]$buildProcess.Start()
    $stdoutTask = $buildProcess.StandardOutput.ReadToEndAsync()
    $stderrTask = $buildProcess.StandardError.ReadToEndAsync()
    $buildProcess.WaitForExit()
    $stdoutText = $stdoutTask.Result
    $stderrText = $stderrTask.Result
    $buildExitCode = $buildProcess.ExitCode
    $buildProcess.Dispose()

    Write-ReleaseLog '--- build-desktop stdout ---'
    if ($stdoutText) { [IO.File]::AppendAllText($script:ReleaseLogPath, $stdoutText, $script:Utf8NoBom) }
    Write-ReleaseLog ''
    Write-ReleaseLog '--- build-desktop stderr ---'
    if ($stderrText) { [IO.File]::AppendAllText($script:ReleaseLogPath, $stderrText, $script:Utf8NoBom) }
    Write-ReleaseLog ''
    Write-ReleaseLog "build-desktop exit code: $buildExitCode"

    foreach ($line in @($stdoutText -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 80)) { Write-Host $line }
    foreach ($line in @($stderrText -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 60)) { Write-Host $line -ForegroundColor Yellow }

    $headAfterBuild = Get-GitHead -Directory $script:WorktreePath
    if ($headAfterBuild -ne $expectedHead) {
        throw "HEAD drifted during the build: expected $expectedHead, got $headAfterBuild"
    }
    if ($buildExitCode -ne 0) {
        throw "build-desktop.ps1 failed with exit code $buildExitCode. See logs/$logName"
    }
    $cleanAfter = Invoke-GitAt -Directory $script:WorktreePath -Arguments @('status', '--porcelain', '--untracked-files=no')
    $cleanAfterLines = @($cleanAfter.StdOut -split "`r?`n" | Where-Object { $_.Trim() })
    $policyDrift = @($cleanAfterLines | Where-Object { $_ -match '^.{1,2}\s+bundled/team-defaults-policy\.json$' })
    $otherDrift = @($cleanAfterLines | Where-Object { $_ -notmatch '^.{1,2}\s+bundled/team-defaults-policy\.json$' })
    if ($otherDrift.Count -gt 0) {
        throw "The build modified tracked source files:`n$($otherDrift -join "`n")"
    }
    if ($policyDrift.Count -gt 0) {
        Write-ReleaseLog "Tracked team defaults policy was normalized by the build; policy-only drift is allowed (artifacts remain valid)."
    }
    if ($tsconfigBefore) {
        $tsconfigAfter = Get-FileSha256 $tsconfigPath
        if ($tsconfigAfter -ne $tsconfigBefore) {
            throw "packages/web/tsconfig.json changed during the build"
        }
    }
    $originalHeadAfter = Get-GitHead -Directory $script:RepositoryRoot
    Write-ReleaseLog "Original worktree HEAD after build: $originalHeadAfter"
    Write-ReleaseLog "Tracked source status after build: clean"
    Write-ReleaseLog "Post-build HEAD check: PASS ($headAfterBuild)"

    if ($PreflightOnly) {
        $preflightSummary = [ordered]@{
            schemaVersion = 1
            generatedAt = [DateTime]::UtcNow.ToString('o')
            preflightOnly = $true
            preflightPassed = $true
            upstreamBase = $upstreamBase
            cherryPickedCommits = @($appliedCherryPicks)
            finalSourceSha = $expectedHead
            sourceRef = $Ref
            feedbackVariant = $FeedbackVariant
            skipPortableZip = [bool]$SkipPortableZip
            skipInstaller = [bool]$SkipInstaller
            originalHeadBefore = $originalHeadBefore
            originalHeadAfter = $originalHeadAfter
            elapsedSeconds = [math]::Round($script:Stopwatch.Elapsed.TotalSeconds, 2)
            logs = [ordered]@{ preflight = "logs/$logName" }
            worktreeRetained = [bool]$KeepWorktree
        }
        $summaryPath = Join-Path $OutDir 'preflight-summary.json'
        Write-ClowderUtf8NoBom -Path $summaryPath -Text (($preflightSummary | ConvertTo-Json -Depth 8) + "`n")
        Write-ReleaseLog "Preflight summary: $summaryPath"
        Write-Host ''
        Write-Host "Preflight PASS ($([math]::Round($script:Stopwatch.Elapsed.TotalSeconds, 2)) s)" -ForegroundColor Green
        Write-Host "Summary: $summaryPath"
        Write-Host "Log: $($script:ReleaseLogPath)"
        return
    }

    $manifestPath = Join-Path $script:WorktreePath 'dist\build-manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "build-manifest.json is missing: $manifestPath"
    }
    $manifest = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($null -eq $manifest.PSObject.Properties['diagnosticOnly'] -or [bool]$manifest.diagnosticOnly) {
        throw 'Refusing a diagnostic build: build-manifest.json diagnosticOnly must be false'
    }
    if ([string]$manifest.feedbackVariant -ne $FeedbackVariant) {
        throw "Manifest feedbackVariant '$($manifest.feedbackVariant)' does not match '$FeedbackVariant'"
    }
    if ([string]$manifest.sourceSha -ne $expectedHead) {
        throw "Manifest sourceSha '$($manifest.sourceSha)' does not match isolated HEAD '$expectedHead'"
    }
    $installerRecord = $manifest.installer
    $installerIsNull = ($null -eq $installerRecord)
    if ($SkipInstaller -and -not $installerIsNull) {
        throw 'Expected manifest installer to be null when -SkipInstaller is supplied'
    }
    if (-not $SkipInstaller -and $installerIsNull) {
        throw 'installer record is missing from build-manifest.json'
    }
    $installerArtifact = $null
    if (-not $installerIsNull) {
        $installerArtifact = Resolve-Artifact -Record $installerRecord -Worktree $script:WorktreePath -Kind 'installer'
    }
    $portableRecord = $manifest.portableZip
    $portableIsNull = ($null -eq $portableRecord)
    if ($SkipPortableZip -and -not $portableIsNull) {
        throw 'Expected manifest portableZip to be null when -SkipPortableZip is supplied'
    }
    if (-not $SkipPortableZip -and $portableIsNull) {
        throw 'Expected a portable ZIP manifest record when -SkipPortableZip is not supplied'
    }
    $portableArtifact = $null
    if (-not $portableIsNull) {
        $portableArtifact = Resolve-Artifact -Record $portableRecord -Worktree $script:WorktreePath -Kind 'portableZip'
    }

    $portableInstallerArtifact = $null
    $portableLauncherArtifact = $null
    if ($portableArtifact) {
        $portableInstallerArtifact = Get-WorktreeFileArtifact -Path (Join-Path $script:WorktreePath 'desktop\scripts\install-clowder.ps1') -Kind 'portableInstaller'
        $portableLauncherArtifact = Get-WorktreeFileArtifact -Path (Join-Path $script:WorktreePath 'desktop\scripts\install-clowder.bat') -Kind 'portableLauncher'
        if ($SkipInstaller) {
            if (-not $portableInstallerArtifact) { throw 'Pure portable release requires desktop/scripts/install-clowder.ps1 in the isolated worktree' }
            if (-not $portableLauncherArtifact) { throw 'Pure portable release requires desktop/scripts/install-clowder.bat in the isolated worktree' }
        } elseif (-not $portableInstallerArtifact -or -not $portableLauncherArtifact) {
            Write-ReleaseLog 'Portable installer scripts are not present at this ref; archiving the ZIP without them.'
        }
    }

    Write-ReleaseLog "Manifest verified: feedbackVariant=$FeedbackVariant; diagnosticOnly=false; installer=$($installerIsNull -eq $false); portableZip=$($portableIsNull -eq $false)"
    if ($installerArtifact) {
        Write-ReleaseLog "Installer artifact verified: $($installerArtifact.File) $($installerArtifact.SizeBytes) bytes sha256=$($installerArtifact.Sha256)"
    } else {
        Write-ReleaseLog 'Installer artifact: null (skipped)'
    }
    if ($portableArtifact) {
        Write-ReleaseLog "Portable artifact verified: $($portableArtifact.File) $($portableArtifact.SizeBytes) bytes sha256=$($portableArtifact.Sha256)"
    }
    if ($portableInstallerArtifact) {
        Write-ReleaseLog "Portable installer verified: $($portableInstallerArtifact.File) $($portableInstallerArtifact.SizeBytes) bytes sha256=$($portableInstallerArtifact.Sha256)"
    }
    if ($portableLauncherArtifact) {
        Write-ReleaseLog "Portable launcher verified: $($portableLauncherArtifact.File) $($portableLauncherArtifact.SizeBytes) bytes sha256=$($portableLauncherArtifact.Sha256)"
    }

    $feedbackVerifier = Join-Path $script:WorktreePath 'desktop\scripts\verify-bundled-feedback.mjs'
    $deployedApi = Join-Path $script:WorktreePath 'bundled\deploy\api'
    if (-not (Test-Path -LiteralPath $feedbackVerifier -PathType Leaf)) {
        throw "verify-bundled-feedback.mjs is missing: $feedbackVerifier"
    }
    $feedback = Invoke-CapturedProcess -FilePath $script:NodeExe `
        -ArgumentList @($feedbackVerifier, $deployedApi, $FeedbackVariant) `
        -WorkingDirectory $script:WorktreePath -AllowFailure
    Write-ReleaseLog '--- verify-bundled-feedback.mjs stdout ---'
    if ($feedback.StdOut) { [IO.File]::AppendAllText($script:ReleaseLogPath, $feedback.StdOut, $script:Utf8NoBom) }
    if ($feedback.StdErr) { [IO.File]::AppendAllText($script:ReleaseLogPath, $feedback.StdErr, $script:Utf8NoBom) }
    Write-ReleaseLog "verify-bundled-feedback exit code: $($feedback.ExitCode)"
    if ($feedback.StdOut.Trim()) { Write-Host $feedback.StdOut.Trim() }
    if ($feedback.StdErr.Trim()) { Write-Host $feedback.StdErr.Trim() -ForegroundColor Yellow }
    if ($feedback.ExitCode -ne 0) {
        throw "verify-bundled-feedback.mjs failed for variant '$FeedbackVariant'"
    }

    if ((Get-GitHead -Directory $script:WorktreePath) -ne $expectedHead) {
        throw 'HEAD changed after artifact verification'
    }
    if ((Get-GitHead -Directory $script:RepositoryRoot) -ne $originalHeadAfter) {
        $originalHeadAfter = Get-GitHead -Directory $script:RepositoryRoot
    }

    $archiveStage = Join-Path $OutDir ('.release-stage-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $archiveStage -Force | Out-Null
    try {
        if ($installerArtifact) {
            Copy-Item -LiteralPath $installerArtifact.Path -Destination (Join-Path $archiveStage $installerArtifact.File) -Force
        }
        if ($portableArtifact) {
            Copy-Item -LiteralPath $portableArtifact.Path -Destination (Join-Path $archiveStage $portableArtifact.File) -Force
        }
        if ($portableInstallerArtifact) {
            Copy-Item -LiteralPath $portableInstallerArtifact.Path -Destination (Join-Path $archiveStage $portableInstallerArtifact.File) -Force
        }
        if ($portableLauncherArtifact) {
            Copy-Item -LiteralPath $portableLauncherArtifact.Path -Destination (Join-Path $archiveStage $portableLauncherArtifact.File) -Force
        }
        Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $archiveStage 'build-manifest.json') -Force

        $archivedInstallerSha = $null
        if ($installerArtifact) {
            $archivedInstaller = Join-Path $archiveStage $installerArtifact.File
            $archivedInstallerSha = Get-FileSha256 $archivedInstaller
            if ($archivedInstallerSha -ne $installerArtifact.Sha256) { throw 'Archived installer hash mismatch' }
        }
        $archivedPortableSha = $null
        if ($portableArtifact) {
            $archivedPortable = Join-Path $archiveStage $portableArtifact.File
            $archivedPortableSha = Get-FileSha256 $archivedPortable
            if ($archivedPortableSha -ne $portableArtifact.Sha256) { throw 'Archived portable zip hash mismatch' }
        }
        $archivedPortableInstallerSha = $null
        if ($portableInstallerArtifact) {
            $archivedPortableInstaller = Join-Path $archiveStage $portableInstallerArtifact.File
            $archivedPortableInstallerSha = Get-FileSha256 $archivedPortableInstaller
            if ($archivedPortableInstallerSha -ne $portableInstallerArtifact.Sha256) { throw 'Archived portable installer hash mismatch' }
        }
        $archivedPortableLauncherSha = $null
        if ($portableLauncherArtifact) {
            $archivedPortableLauncher = Join-Path $archiveStage $portableLauncherArtifact.File
            $archivedPortableLauncherSha = Get-FileSha256 $archivedPortableLauncher
            if ($archivedPortableLauncherSha -ne $portableLauncherArtifact.Sha256) { throw 'Archived portable launcher hash mismatch' }
        }
        $archivedManifest = Join-Path $archiveStage 'build-manifest.json'
        $archivedManifestSha = Get-FileSha256 $archivedManifest

        $archivedNames = @()
        if ($installerArtifact) { $archivedNames += $installerArtifact.File }
        if ($portableArtifact) { $archivedNames += $portableArtifact.File }
        if ($portableInstallerArtifact) { $archivedNames += $portableInstallerArtifact.File }
        if ($portableLauncherArtifact) { $archivedNames += $portableLauncherArtifact.File }
        $archivedNames += 'build-manifest.json'
        foreach ($name in $archivedNames) {
            $sourceFile = Join-Path $archiveStage $name
            $destinationFile = Join-Path $OutDir $name
            if (Test-Path -LiteralPath $destinationFile -PathType Container) {
                throw "Output path is a directory: $destinationFile"
            }
            if (Test-Path -LiteralPath $destinationFile -PathType Leaf) {
                Remove-Item -LiteralPath $destinationFile -Force
            }
            Move-Item -LiteralPath $sourceFile -Destination $destinationFile -ErrorAction Stop
        }

        $finalInstaller = $null
        $finalInstallerSha = $null
        if ($installerArtifact) {
            $finalInstaller = Join-Path $OutDir $installerArtifact.File
            $finalInstallerSha = Get-FileSha256 $finalInstaller
            if ($finalInstallerSha -ne $installerArtifact.Sha256) { throw 'Final archived installer hash mismatch' }
        }
        if ($portableArtifact) {
            $finalPortableSha = Get-FileSha256 (Join-Path $OutDir $portableArtifact.File)
            if ($finalPortableSha -ne $portableArtifact.Sha256) { throw 'Final archived portable zip hash mismatch' }
        }
        if ($portableInstallerArtifact) {
            $finalPortableInstallerSha = Get-FileSha256 (Join-Path $OutDir $portableInstallerArtifact.File)
            if ($finalPortableInstallerSha -ne $portableInstallerArtifact.Sha256) { throw 'Final archived portable installer hash mismatch' }
        }
        if ($portableLauncherArtifact) {
            $finalPortableLauncherSha = Get-FileSha256 (Join-Path $OutDir $portableLauncherArtifact.File)
            if ($finalPortableLauncherSha -ne $portableLauncherArtifact.Sha256) { throw 'Final archived portable launcher hash mismatch' }
        }
        $finalManifestSha = Get-FileSha256 (Join-Path $OutDir 'build-manifest.json')
        if ($finalManifestSha -ne $archivedManifestSha) { throw 'Final archived manifest hash mismatch' }

        Write-ReleaseLog 'Artifact hash verification after archive: PASS'
        if ($installerArtifact) {
            Write-ReleaseLog "Archived installer: $($installerArtifact.File) ($($installerArtifact.SizeBytes) bytes, sha256=$finalInstallerSha)"
        } else {
            Write-ReleaseLog 'Archived installer: null (skipped)'
        }
        if ($portableArtifact) {
            Write-ReleaseLog "Archived portable zip: $($portableArtifact.File) ($($portableArtifact.SizeBytes) bytes, sha256=$archivedPortableSha)"
        } else {
            Write-ReleaseLog 'Archived portable zip: null (skipped)'
        }
        if ($portableInstallerArtifact) {
            Write-ReleaseLog "Archived portable installer: $($portableInstallerArtifact.File) ($($portableInstallerArtifact.SizeBytes) bytes, sha256=$archivedPortableInstallerSha)"
        }
        if ($portableLauncherArtifact) {
            Write-ReleaseLog "Archived portable launcher: $($portableLauncherArtifact.File) ($($portableLauncherArtifact.SizeBytes) bytes, sha256=$archivedPortableLauncherSha)"
        }

        # Generate SHA-256 sums only after every archive file is in $OutDir, then
        # read the file back and verify each listed file and the exact file set.
        $checksumEntries = New-Object System.Collections.ArrayList
        if ($installerArtifact) { [void]$checksumEntries.Add([ordered]@{ file = $installerArtifact.File; sha256 = $archivedInstallerSha }) }
        if ($portableArtifact) { [void]$checksumEntries.Add([ordered]@{ file = $portableArtifact.File; sha256 = $archivedPortableSha }) }
        if ($portableInstallerArtifact) { [void]$checksumEntries.Add([ordered]@{ file = $portableInstallerArtifact.File; sha256 = $archivedPortableInstallerSha }) }
        if ($portableLauncherArtifact) { [void]$checksumEntries.Add([ordered]@{ file = $portableLauncherArtifact.File; sha256 = $archivedPortableLauncherSha }) }
        [void]$checksumEntries.Add([ordered]@{ file = 'build-manifest.json'; sha256 = $archivedManifestSha })
        $checksumText = ((@($checksumEntries | ForEach-Object { "$($_.sha256)  $($_.file)" })) -join "`n") + "`n"
        $sumsPath = Join-Path $OutDir 'SHA256SUMS.txt'
        $sumsTemp = Join-Path $OutDir ('.SHA256SUMS.' + [guid]::NewGuid().ToString('N') + '.tmp')
        try {
            [IO.File]::WriteAllText($sumsTemp, $checksumText, $script:Utf8NoBom)
            if (Test-Path -LiteralPath $sumsPath -PathType Leaf) {
                [IO.File]::Replace($sumsTemp, $sumsPath, [NullString]::Value)
            } else {
                [IO.File]::Move($sumsTemp, $sumsPath)
            }
        } finally {
            if (Test-Path -LiteralPath $sumsTemp) { Remove-Item -LiteralPath $sumsTemp -Force -ErrorAction SilentlyContinue }
        }
        $verifiedSums = @([IO.File]::ReadAllLines($sumsPath, [Text.Encoding]::UTF8) | Where-Object { $_ -ne '' })
        if ($verifiedSums.Count -ne $checksumEntries.Count) {
            throw 'SHA256SUMS.txt read-back entry count mismatch'
        }
        $seenChecksumFiles = @{}
        foreach ($line in $verifiedSums) {
            if ($line -notmatch '^([0-9a-f]{64})  ([^\\/:]+)$') { throw "Invalid SHA256SUMS.txt line: $line" }
            $expectedSha = [string]$Matches[1]
            $fileName = [string]$Matches[2]
            if ($seenChecksumFiles.ContainsKey($fileName)) { throw "Duplicate SHA256SUMS.txt entry: $fileName" }
            $filePath = Join-Path $OutDir $fileName
            if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) { throw "SHA256SUMS.txt entry does not exist: $fileName" }
            $actualSha = Get-FileSha256 $filePath
            if ($actualSha -ne $expectedSha) { throw "SHA256SUMS.txt read-back hash mismatch: $fileName" }
            $seenChecksumFiles[$fileName] = $true
        }
        foreach ($entry in $checksumEntries) {
            if (-not $seenChecksumFiles.ContainsKey([string]$entry.file)) { throw "SHA256SUMS.txt is missing required entry: $($entry.file)" }
        }
        $finalSumsSha = Get-FileSha256 $sumsPath
        Write-ReleaseLog "SHA256SUMS.txt verification after archive: PASS ($($checksumEntries.Count) entries, sha256=$finalSumsSha)"

        $summary = [ordered]@{
            schemaVersion = 1
            generatedAt = [DateTime]::UtcNow.ToString('o')
            preflightOnly = $false
            upstreamBase = $upstreamBase
            cherryPickedCommits = @($appliedCherryPicks)
            finalSourceSha = $expectedHead
            sourceRef = $Ref
            feedbackVariant = $FeedbackVariant
            skipPortableZip = [bool]$SkipPortableZip
            skipInstaller = [bool]$SkipInstaller
            diagnosticOnly = [bool]$manifest.diagnosticOnly
            version = [string]$manifest.version
            originalHeadBefore = $originalHeadBefore
            originalHeadAfter = $originalHeadAfter
            elapsedSeconds = [math]::Round($script:Stopwatch.Elapsed.TotalSeconds, 2)
            artifacts = [ordered]@{
                installer = if ($installerArtifact) {
                    [ordered]@{
                        file = $installerArtifact.File
                        sizeBytes = $installerArtifact.SizeBytes
                        sha256 = $archivedInstallerSha
                    }
                } else { $null }
                portableZip = if ($portableArtifact) {
                    [ordered]@{
                        file = $portableArtifact.File
                        sizeBytes = $portableArtifact.SizeBytes
                        sha256 = $archivedPortableSha
                    }
                } else { $null }
                portableInstaller = if ($portableInstallerArtifact) {
                    [ordered]@{
                        file = $portableInstallerArtifact.File
                        sizeBytes = $portableInstallerArtifact.SizeBytes
                        sha256 = $archivedPortableInstallerSha
                    }
                } else { $null }
                portableLauncher = if ($portableLauncherArtifact) {
                    [ordered]@{
                        file = $portableLauncherArtifact.File
                        sizeBytes = $portableLauncherArtifact.SizeBytes
                        sha256 = $archivedPortableLauncherSha
                    }
                } else { $null }
            }
            checksumManifest = [ordered]@{
                file = 'SHA256SUMS.txt'
                sha256 = $finalSumsSha
                entries = $checksumEntries.Count
            }
            manifest = [ordered]@{
                file = 'build-manifest.json'
                sha256 = $archivedManifestSha
                sourceSha = [string]$manifest.sourceSha
                feedbackVariant = [string]$manifest.feedbackVariant
                diagnosticOnly = [bool]$manifest.diagnosticOnly
                portableZipIsNull = $portableIsNull
            }
            verification = [ordered]@{
                artifactHashes = 'PASS'
                feedbackDeployment = 'PASS'
                headStable = 'PASS'
                trackedSourcesClean = 'PASS'
                tsconfigUnchanged = 'PASS'
                sha256Sums = 'PASS'
            }
            logs = [ordered]@{
                build = "logs/$logName"
            }
            worktreeRetained = [bool]$KeepWorktree
        }
        $summaryStage = Join-Path $archiveStage 'release-summary.json'
        Write-ClowderUtf8NoBom -Path $summaryStage -Text (($summary | ConvertTo-Json -Depth 10) + "`n")
        $summaryPath = Join-Path $OutDir 'release-summary.json'
        if (Test-Path -LiteralPath $summaryPath -PathType Leaf) { Remove-Item -LiteralPath $summaryPath -Force }
        Move-Item -LiteralPath $summaryStage -Destination $summaryPath -ErrorAction Stop

        Write-ReleaseLog "Archived summary: release-summary.json"
        Write-ReleaseLog "Elapsed seconds: $([math]::Round($script:Stopwatch.Elapsed.TotalSeconds, 2))"

        Write-Host ''
        Write-Host 'Release artifacts verified' -ForegroundColor Green
        if ($installerArtifact) {
            Write-Host "  Installer: $finalInstaller"
            Write-Host "  Size: $($installerArtifact.SizeBytes) bytes"
            Write-Host "  SHA-256: $finalInstallerSha"
        } else {
            Write-Host '  Installer: null (skipped)'
        }
        if ($portableArtifact) {
            Write-Host "  Portable: $(Join-Path $OutDir $portableArtifact.File)"
            Write-Host "  Portable SHA-256: $archivedPortableSha"
        } else {
            Write-Host '  Portable ZIP: null (skipped)'
        }
        if ($portableInstallerArtifact) {
            Write-Host "  Portable installer: $(Join-Path $OutDir $portableInstallerArtifact.File)"
            Write-Host "  Portable launcher: $(Join-Path $OutDir $portableLauncherArtifact.File)"
        }
        Write-Host "  SHA256SUMS: $sumsPath"
        Write-Host "  Manifest: $(Join-Path $OutDir 'build-manifest.json')"
        Write-Host "  Summary: $(Join-Path $OutDir 'release-summary.json')"
        Write-Host "  Log: $($script:ReleaseLogPath)"
        Write-Host "  Elapsed: $([math]::Round($script:Stopwatch.Elapsed.TotalSeconds, 2)) s"
    } finally {
        if (Test-Path -LiteralPath $archiveStage) {
            Remove-Item -LiteralPath $archiveStage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
} finally {
    if ($script:WorktreeCreated) {
        if ($KeepWorktree) {
            Write-Host "Kept isolated worktree: $($script:WorktreePath)" -ForegroundColor Yellow
        } else {
            Remove-CreatedWorktree
        }
    }
}
