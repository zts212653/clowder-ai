[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$BuildRoot,
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$CurrentRevision,
    [Parameter(Mandatory)][string]$ReceiptPath,
    [ValidatePattern('^[0-9a-f]{40}$')][string[]]$RetireRevision = @(),
    [ValidatePattern('^[0-9a-f]{40}$')][string[]]$KeepRevision = @(),
    [string]$SourceRef,
    [switch]$Apply
)
$ErrorActionPreference = 'Stop'
if ($Apply -and (!$RetireRevision.Count -or [string]::IsNullOrWhiteSpace($SourceRef))) {
    throw 'Apply requires an explicit set of retired revisions and a source reference for that decision.'
}

function Get-PlainItem([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    $parent = $item
    while ($parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Reparse point in path: $($parent.FullName)"
        }
        $parent = if ($parent.PSIsContainer) { $parent.Parent } else { $parent.Directory }
    }
    return $item
}

function Read-RetentionJson([string]$Path) {
    $file = Get-PlainItem $Path
    return Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Get-RevisionFolder([string]$Revision) {
    if ($Revision -notmatch '^[0-9a-f]{40}$') { throw 'Invalid revision in cutover chain.' }
    return Join-Path $BuildRoot $Revision.Substring(0, 12)
}

function Get-PreservationFiles([string]$RollbackRevision) {
    $preservationRoot = Join-Path $BuildRoot ("next-after-$($RollbackRevision.Substring(0, 12))")
    if (!(Test-Path -LiteralPath $preservationRoot -PathType Container)) { return @() }
    return @(
        Get-ChildItem -LiteralPath $preservationRoot -Directory -Filter 'agent-phase2-*' -ErrorAction SilentlyContinue |
            ForEach-Object {
                Get-ChildItem -LiteralPath $_.FullName -File -Filter 'coordinator-*-installed-preservation.json' -ErrorAction SilentlyContinue
            }
    )
}

function Read-ReleaseCandidate([string]$Revision) {
    $folder = Get-RevisionFolder $Revision
    $candidate = Read-RetentionJson (Join-Path $folder 'candidate-receipt.json')
    if ($null -ne $candidate.revision) {
        $manifestPath = Join-Path $folder 'payload-build-manifest.json'
        if ($candidate.PSObject.Properties['payloadManifest']) {
            $recordedPath = $candidate.payloadManifest
            $prefix = $BuildRoot.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
            if ($recordedPath -isnot [string] -or !$recordedPath -or
                [IO.Path]::GetFullPath($recordedPath) -ne $recordedPath -or
                !$recordedPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or
                [IO.Path]::GetFileName($recordedPath) -ne 'payload-build-manifest.json') {
                throw "Invalid recorded payload manifest path: $Revision"
            }
            $manifestPath = $recordedPath
        }
        $manifest = Read-RetentionJson $manifestPath
        if ($manifest.sourceSha -ne $Revision -or $manifest.diagnosticOnly -ne $false) {
            throw "Invalid release build manifest: $Revision"
        }
        $rollbackSha = $candidate.retainedRollback.sha256
        $legacySha = $candidate.retainedRollback.sha
        if ($null -eq $rollbackSha) { $rollbackSha = $legacySha }
        if ($rollbackSha -notmatch '^[0-9a-f]{64}$' -or ($null -ne $legacySha -and $rollbackSha -ne $legacySha)) {
            throw "Missing or conflicting rollback digest: $Revision"
        }
        $candidate = [ordered]@{
            sourceRevision = $candidate.revision
            apiRevision = $manifest.buildIdentity.api.value
            webRevision = $manifest.buildIdentity.web.value
            version = $manifest.version
            installerPath = $candidate.setup
            sha256 = $candidate.sha256
            sizeBytes = $candidate.bytes
            rollback = @{
                path = $candidate.retainedRollback.path
                bytes = $candidate.retainedRollback.bytes
                sha256 = $rollbackSha
            }
        }
    }
    if ($candidate.sourceRevision -ne $Revision -or $candidate.apiRevision -ne $Revision -or
        $candidate.webRevision -ne $Revision -or $candidate.sha256 -notmatch '^[0-9a-f]{64}$' -or
        $candidate.sizeBytes -le 0 -or $candidate.version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+[a-zA-Z0-9.-]*$') {
        throw "Invalid build receipt: $Revision"
    }
    $path = Join-Path $folder "ClowderAI-Setup-$($candidate.version)-daily-$($Revision.Substring(0, 12)).exe"
    if ([IO.Path]::GetFullPath($candidate.installerPath) -ne $path) { throw "Unexpected Setup path: $path" }
    return $candidate
}

function Assert-RollbackEvidence($Candidate, [string]$RollbackRevision) {
    $rollback = Read-ReleaseCandidate $RollbackRevision
    if ($Candidate.rollback.path -ne $rollback.installerPath -or
        $Candidate.rollback.bytes -ne $rollback.sizeBytes -or
        $Candidate.rollback.sha256 -ne $rollback.sha256) {
        throw "Invalid unique rollback evidence: $RollbackRevision"
    }
}

function Read-DailyReleaseEvidence([string]$Revision, $Receipts) {
    $folder = Get-RevisionFolder $Revision
    $candidate = Read-ReleaseCandidate $Revision
    $before, $graceful, $identity, $running = @($Receipts | ForEach-Object {
        Read-RetentionJson (Join-Path $folder $_)
    })
    if ($before.targetRevision -ne $Revision -or $before.mainPid -le 0 -or
        $graceful.mainPid -ne $before.mainPid -or $graceful.portsReleased -ne $true -or
        $before.rdbBytes -le 0 -or $graceful.rdbBytes -ne $before.rdbBytes) {
        throw "Invalid daily graceful-exit evidence: $Revision"
    }

    $stamp = @($identity.stamps)
    if ($stamp.Count -ne 2 -or ($stamp | Where-Object { $_ -ne $Revision })) {
        throw "Installed revision stamps do not match: $Revision"
    }
    if ($null -eq $identity.exitCode -or $identity.exitCode -ne 0 -or
        $identity.setup -ne $candidate.installerPath -or $identity.sha256 -ne $candidate.sha256 -or
        $identity.destination -ne $InstallRoot -or $identity.catalogUnchanged -ne $true) {
        throw "Invalid daily install identity evidence: $Revision"
    }
    if ($running.installedRevision -ne $Revision -or $running.healthRevision -ne $Revision -or
        $running.health -ne 'ok' -or $running.ready -ne 'ready' -or $running.web -ne 200) {
        throw "Invalid daily running-state evidence: $Revision"
    }
    $times = @($before.at, $graceful.at, $identity.start, $identity.finish, $running.time)
    if ($times -contains $null -or $times -contains '' -or
        [datetimeoffset]$times[0] -gt [datetimeoffset]$times[1] -or
        [datetimeoffset]$times[1] -gt [datetimeoffset]$times[2] -or
        [datetimeoffset]$times[2] -gt [datetimeoffset]$times[3] -or
        [datetimeoffset]$times[3] -gt [datetimeoffset]$times[4]) {
        throw "Invalid daily release receipt order: $Revision"
    }

    $protected = @($before.protected)
    $matched = @($identity.protected)
    if ($protected.Count -ne 4 -or @($protected.path | Sort-Object -Unique).Count -ne 4 -or
        ($protected | Where-Object { !$_.path -or [IO.Path]::GetFullPath($_.path) -ne $_.path -or $_.sha -notmatch '^[0-9a-f]{64}$' }) -or
        $matched.Count -ne $protected.Count -or ($matched | Where-Object { $_.matched -isnot [bool] -or !$_.matched }) -or
        (Compare-Object $protected.path $matched.path)) {
        throw "Protected-file readback does not match the pre-upgrade inventory: $Revision"
    }

    $previous = $before.previous
    if ($previous -notmatch '^(?:[0-9a-f]{12}|[0-9a-f]{40})$') { throw "Invalid recorded predecessor: $Revision" }
    $rollbackFolder = Join-Path $BuildRoot $previous.Substring(0, 12)
    $rollbackReceipt = Read-RetentionJson (Join-Path $rollbackFolder 'candidate-receipt.json')
    $rollbackRevision = $rollbackReceipt.sourceRevision
    if ($null -eq $rollbackRevision) { $rollbackRevision = $rollbackReceipt.revision }
    if ($rollbackRevision -notmatch '^[0-9a-f]{40}$' -or $rollbackRevision -eq $Revision -or
        !$rollbackRevision.StartsWith($previous, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Invalid recorded predecessor: $Revision"
    }
    Assert-RollbackEvidence $candidate $rollbackRevision
    return [ordered]@{
        to = $Revision
        from = $rollbackRevision
        sha = $candidate.sha256
        source = 'daily-release-evidence'
        protected = $protected
    }
}

function Read-ReleaseEvidence([string]$Revision, [switch]$AllowMissing) {
    $folder = Get-RevisionFolder $Revision
    $candidate = Read-ReleaseCandidate $Revision
    $graceful = Read-RetentionJson (Join-Path $folder 'coordinator-graceful-exit.json')
    $identity = Read-RetentionJson (Join-Path $folder 'coordinator-install-identity.json')
    $running = Read-RetentionJson (Join-Path $folder 'coordinator-running.json')
    if ($graceful.from -notmatch '^[0-9a-f]{40}$' -or $graceful.from -eq $Revision -or
        !(($graceful.to -eq $Revision) -or ($graceful.to -match '^[0-9a-f]{12,40}$' -and $Revision.StartsWith($graceful.to))) -or
        $graceful.rollbackChecked -ne $true) {
        throw "Invalid graceful-exit evidence: $Revision"
    }
    if ($null -eq $identity.exitCode -or $identity.exitCode -ne 0 -or $identity.setup -ne $candidate.installerPath -or
        $identity.size -ne $candidate.sizeBytes) {
        throw "Invalid install identity evidence: $Revision"
    }
    $stamp = @($identity.stamps)
    if ($stamp.Count -ne 2 -or ($stamp | Where-Object { $_ -ne $Revision })) {
        throw "Installed revision stamps do not match: $Revision"
    }
    if ($running.revision -ne $Revision -or $running.ready -ne 'ready' -or $running.webHTTP -ne 200) {
        throw "Invalid running-state evidence: $Revision"
    }

    $rollbackRevision = $graceful.from
    Assert-RollbackEvidence $candidate $rollbackRevision
    $preservationFiles = @(Get-PreservationFiles $rollbackRevision)
    if ($AllowMissing -and $preservationFiles.Count -eq 0) { return }
    if ($preservationFiles.Count -ne 1) {
        throw "Composite release evidence missing: unique installed-preservation receipt for rollback $rollbackRevision"
    }
    $preservation = Read-RetentionJson $preservationFiles[0].FullName
    if ($preservation.health -ne $Revision -or $preservation.ready -ne $true -or
        $preservation.matchedOriginalSeven -ne 7 -or $preservation.matchedProtected -ne 4) {
        throw "Invalid installed-preservation evidence: $($preservationFiles[0].FullName)"
    }

    return [ordered]@{
        to = $Revision
        from = $rollbackRevision
        exitCode = $identity.exitCode
        installedStamps = @($stamp)
        sha = $candidate.sha256
        source = 'composite-release-evidence'
        preservationPath = $preservationFiles[0].FullName
    }
}

function Read-Cutover([string]$Revision, [switch]$AllowMissing) {
    $folder = Get-RevisionFolder $Revision
    $canonicalPath = Join-Path $folder 'coordinator-cutover-execution.json'
    if (!(Test-Path -LiteralPath $canonicalPath -PathType Leaf)) {
        $dailyReceipts = @('e-before-upgrade.json', 'e-graceful-exit.json', 'e-install-identity.json', 'e-live-readiness.json')
        $daily = @($dailyReceipts | Where-Object { Test-Path -LiteralPath (Join-Path $folder $_) }).Count -gt 0
        $required = if ($daily) {
            $dailyReceipts
        } else {
            @('coordinator-graceful-exit.json', 'coordinator-install-identity.json', 'coordinator-running.json')
        }
        foreach ($name in @('candidate-receipt.json') + $required) {
            $path = Join-Path $folder $name
            if (!(Test-Path -LiteralPath $path -PathType Leaf)) {
                if ($AllowMissing -and !(Test-Path -LiteralPath $path)) { return }
                throw "Release evidence missing or not a file: $path"
            }
        }
        if ($daily) { return Read-DailyReleaseEvidence $Revision $dailyReceipts }
        return Read-ReleaseEvidence $Revision -AllowMissing:$AllowMissing
    }
    $cutover = Read-RetentionJson $canonicalPath
    $stamp = @($cutover.installedStamps)
    if ($cutover.to -ne $Revision -or $null -eq $cutover.exitCode -or $cutover.exitCode -ne 0 -or
        $stamp.Count -ne 2 -or ($stamp | Where-Object { $_ -ne $Revision }) -or
        $cutover.from -notmatch '^[0-9a-f]{40}$' -or $cutover.from -eq $Revision) {
        throw "Unverified cutover: $Revision"
    }
    return $cutover
}

function Read-PostInstall([string]$Revision, $Cutover) {
    $folder = Get-RevisionFolder $Revision
    $canonicalPath = Join-Path $folder 'coordinator-post-install-data.json'
    if (Test-Path -LiteralPath $canonicalPath -PathType Leaf) {
        $postInstall = Read-RetentionJson $canonicalPath
        if ($postInstall.revision -ne $Revision -or $postInstall.ready -ne 'ready' -or
            !@($postInstall.protected | Where-Object { $_.matches -eq $true }).Count -or
            @($postInstall.protected | Where-Object { $_.matches -ne $true }).Count) {
            throw 'Post-install acceptance and protected-file readback are required.'
        }
        return $postInstall
    }
    if ($Cutover.source -eq 'daily-release-evidence') {
        $protected = @($Cutover.protected | ForEach-Object {
            [ordered]@{ path = $_.path; sha256 = $_.sha; matches = $true }
        })
        return [ordered]@{ revision = $Revision; ready = 'ready'; protected = $protected }
    }
    if (!$Cutover.preservationPath) {
        throw 'Post-install acceptance and protected-file readback are required.'
    }
    $preservation = Read-RetentionJson $Cutover.preservationPath
    $protected = @($preservation.files | ForEach-Object { [ordered]@{ path = $_.path; sha256 = $_.sha; matches = $true } })
    if (!$protected.Count) { throw 'Post-install protected-file readback is empty.' }
    return [ordered]@{
        revision = $Revision
        ready = 'ready'
        protected = $protected
        source = 'composite-release-evidence'
    }
}

function Get-Setup([string]$Revision, [switch]$Required, [switch]$VerifyDigest) {
    $candidate = Read-ReleaseCandidate $Revision
    $path = $candidate.installerPath
    if (!$Required -and !(Test-Path -LiteralPath $path)) { return $null }
    $item = Get-PlainItem $path
    if ($item.PSIsContainer -or $item.Length -ne $candidate.sizeBytes) { throw "Setup size mismatch: $path" }
    if ($VerifyDigest) {
        $observed = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($observed -ne $candidate.sha256) { throw "Setup digest mismatch: $path" }
    }
    return [ordered]@{ path = $item.FullName; bytes = $item.Length; recordedSha256 = $candidate.sha256 }
}

function Assert-CurrentInstallation {
    foreach ($stamp in @('packages/api/dist/.build-commit', 'packages/web/.next/.build-commit')) {
        $file = Get-PlainItem (Join-Path $InstallRoot $stamp)
        if ((Get-Content -LiteralPath $file.FullName -Raw).Trim() -ne $CurrentRevision) {
            throw "Installed revision does not match $CurrentRevision."
        }
    }
}

function Get-CacheTree([string]$Root) {
    # Walk one level at a time. A junction is rejected before listing its contents.
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($Root)
    while ($pending.Count) {
        $directory = Get-PlainItem ($pending.Pop())
        $directory
        foreach ($item in Get-ChildItem -LiteralPath $directory.FullName -Force) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Reparse point in builder cache: $($item.FullName)"
            }
            if ($item.PSIsContainer) { $pending.Push($item.FullName) } else { $item }
        }
    }
}

function Assert-IdleSingleLink($Item, $Processes) {
    $path = $Item.FullName
    if ($Processes.Where({ ($_.CommandLine -replace '/', '\').IndexOf($path, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count) {
        throw "Process references $path"
    }
    if ($Item.PSIsContainer) { return }
    $links = @(& "$env:SystemRoot\System32\fsutil.exe" hardlink list $path 2>$null)
    if ($LASTEXITCODE -ne 0 -or $links.Count -ne 1) { throw "File link count is not one: $path" }
    [IO.File]::Open($path, 'Open', 'Read', 'None').Dispose()
}

$BuildRoot = (Get-PlainItem $BuildRoot).FullName
$InstallRoot = (Get-PlainItem $InstallRoot).FullName
$ReceiptPath = [IO.Path]::GetFullPath($ReceiptPath)
$null = Get-PlainItem ([IO.Path]::GetDirectoryName($ReceiptPath))
Assert-CurrentInstallation
$cutover = Read-Cutover $CurrentRevision
$postInstall = Read-PostInstall $CurrentRevision $cutover
$rollbackRevision = $cutover.from
$protected = @(
    (Get-Setup $CurrentRevision -Required -VerifyDigest),
    (Get-Setup $rollbackRevision -Required -VerifyDigest)
)
if ($protected[0].recordedSha256 -ne $cutover.sha) { throw 'Current Setup digest differs from the cutover receipt.' }
$keep = @($CurrentRevision, $rollbackRevision) + $KeepRevision
$older = [Collections.Generic.List[string]]::new()
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$null = $seen.Add($CurrentRevision)
$cursor = $rollbackRevision
$historyBoundary = $null
while ($true) {
    $previousCutover = Read-Cutover $cursor -AllowMissing
    if (!$previousCutover) {
        $historyBoundary = "No complete cutover/composite evidence for $cursor."
        break
    }
    if (!$seen.Add($cursor)) { throw 'Repeated revision in cutover chain.' }
    if ($cursor -eq $rollbackRevision -and $previousCutover.sha -ne $protected[1].recordedSha256) {
        throw 'Rollback Setup digest differs from its cutover receipt.'
    }
    $cursor = $previousCutover.from
    if ($seen.Contains($cursor)) { throw 'Repeated revision in cutover chain.' }
    $older.Add($cursor)
}
if (!$historyBoundary) { $historyBoundary = "No complete cutover/composite evidence for $cursor." }
if (!$RetireRevision.Count) { $RetireRevision = @($older) }
foreach ($revision in $RetireRevision) {
    if ($revision -in $keep -or $revision -notin $older) {
        if ($Apply) { throw "Revision is retained or outside the verified N-2 chain: $revision" }
    }
}

$volume = [IO.Path]::GetPathRoot($BuildRoot)
$drive = [IO.DriveInfo]::new($volume)
$journalFile = [IO.File]::Open($ReceiptPath, 'CreateNew', 'Write', 'Read')
$journal = [IO.StreamWriter]::new($journalFile, [Text.UTF8Encoding]::new($false))
$journal.AutoFlush = $true
$blocked = $false
try {
    $journal.WriteLine((([ordered]@{
        event = 'plan'; at = [DateTime]::UtcNow.ToString('o'); apply = [bool]$Apply
        current = $CurrentRevision; rollback = $rollbackRevision; retained = $keep; protectedSetups = $protected
        cutoverEvidence = $cutover.source; protectedFilesVerified = @($postInstall.protected).Count
        source = $SourceRef; volume = $volume; freeBefore = $drive.AvailableFreeSpace; historyBoundary = $historyBoundary
    }) | ConvertTo-Json -Depth 6 -Compress))
    $processes = @(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine | Where-Object { $_.ProcessId -ne $PID })
    if ($Apply -and ($processes.Name -match '^(iscc|robocopy|ClowderAI-Setup.*)\.exe$' -or
        $processes.CommandLine -match 'build-daily-setup\.ps1|prepare-snapshot-copy\.ps1|build-desktop\.ps1')) {
        throw 'An installer, build or copy is active. Run retention in a separate window after it exits.'
    }
    foreach ($revision in ($RetireRevision | Select-Object -Unique)) {
        $result = [ordered]@{ event = 'revision'; revision = $revision; deleted = @(); status = 'retained'; reason = $null }
        try {
            if ($revision -in $keep -or $revision -notin $older) {
                $result.reason = 'retained or outside verified N-2 chain'
                continue
            }
            $folder = Get-RevisionFolder $revision
            $setup = Get-Setup $revision
            $cacheRoot = Join-Path $folder 'electron-builder-cache'
            $cache = if (Test-Path -LiteralPath $cacheRoot) { @(Get-CacheTree $cacheRoot) }
            $files = @($cache | Where-Object { $_ -and !$_.PSIsContainer })
            $result.setup = $setup
            $result.cache = [ordered]@{ path = $cacheRoot; files = $files.Count; bytes = ($files | Measure-Object Length -Sum).Sum }
            if (!$setup -and !$cache) { $result.status = 'already-absent'; continue }
            if ($setup) { Assert-IdleSingleLink (Get-PlainItem $setup.path) $processes }
            foreach ($item in $cache) { if ($item) { Assert-IdleSingleLink $item $processes } }
            $result.status = 'eligible'
            if (!$Apply -or !$PSCmdlet.ShouldProcess($folder, 'Retire old Setup and electron-builder cache')) { continue }
            Assert-CurrentInstallation
            $journal.WriteLine((@{ event = 'removing'; revision = $revision; setup = $setup; cache = $result.cache } |
                ConvertTo-Json -Depth 4 -Compress))
            if ($setup) {
                $item = Get-PlainItem $setup.path
                $observedDigest = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
                if ($observedDigest -ne $setup.recordedSha256) { throw "Setup digest mismatch: $($setup.path)" }
                Assert-IdleSingleLink $item $processes
                Remove-Item -LiteralPath $setup.path
                if (Test-Path -LiteralPath $setup.path) { throw "Setup still exists: $($setup.path)" }
                $result.deleted += $setup.path
            }
            foreach ($item in ($cache | Sort-Object { $_.FullName.Length } -Descending)) {
                $currentItem = Get-PlainItem $item.FullName
                Assert-IdleSingleLink $currentItem $processes
                if ($currentItem.PSIsContainer) {
                    [IO.Directory]::Delete($item.FullName)
                } else {
                    Remove-Item -LiteralPath $item.FullName
                }
                $result.deleted += $item.FullName
            }
            if (Test-Path -LiteralPath $cacheRoot) { throw "Cache still exists: $cacheRoot" }
            $result.status = 'removed'
        } catch {
            $result.status = 'blocked'
            $result.reason = $_.Exception.Message
            $blocked = $true
            Write-Warning "$revision : $($result.reason)"
        } finally {
            $journal.WriteLine(($result | ConvertTo-Json -Depth 6 -Compress))
        }
    }
} catch {
    $journal.WriteLine((@{ event = 'blocked'; reason = $_.Exception.Message } | ConvertTo-Json -Compress))
    throw
} finally {
    $journal.WriteLine((@{ event = 'end'; at = [DateTime]::UtcNow.ToString('o'); freeAfter = $drive.AvailableFreeSpace } | ConvertTo-Json -Compress))
    $journal.Dispose()
}
if ($Apply -and $blocked) { throw 'Retention incomplete. See the receipt for affected paths.' }
