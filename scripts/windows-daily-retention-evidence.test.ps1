param([Parameter(Mandatory)][string]$ScratchRoot)
$ErrorActionPreference = 'Stop'
$root = Join-Path (Resolve-Path -LiteralPath $ScratchRoot).Path ([Guid]::NewGuid().ToString())
$build = Join-Path $root 'build'
$install = (New-Item -ItemType Directory -Path (Join-Path $root 'app')).FullName
$script = Join-Path $PSScriptRoot 'windows-daily-retention.ps1'
$old = 'a' * 40
$legacy = 'b' * 40
$daily = 'c' * 40
$next = 'd' * 40
$folders = @{}
$setups = @{}

function Write-FixtureReceipt([string]$Revision, [string]$Name, $Data) {
    $Data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $folders[$Revision] $Name)
}

foreach ($revision in @($old, $legacy, $daily, $next)) {
    $short = $revision.Substring(0, 12)
    $folders[$revision] = (New-Item -ItemType Directory -Path (Join-Path $build $short) -Force).FullName
    $path = Join-Path $folders[$revision] "ClowderAI-Setup-1.14.0-daily-$short.exe"
    $content = [Text.Encoding]::UTF8.GetBytes("test-$revision")
    $stream = [IO.MemoryStream]::new($content)
    $setups[$revision] = @{ path = $path; bytes = $content.Length; sha256 = (Get-FileHash -InputStream $stream).Hash }
    $stream.Dispose()
    if ($revision -ne $old) { [IO.File]::WriteAllBytes($path, $content) }
}

foreach ($revision in @($old, $legacy)) {
    $setup = $setups[$revision]
    Write-FixtureReceipt $revision 'candidate-receipt.json' @{
        sourceRevision = $revision; apiRevision = $revision; webRevision = $revision
        installerPath = $setup.path; sha256 = $setup.sha256; sizeBytes = $setup.bytes
        version = '1.14.0'; rollback = $setups[$old]
    }
}
Write-FixtureReceipt $legacy 'coordinator-graceful-exit.json' @{ from = $old; to = $legacy; rollbackChecked = $true }
Write-FixtureReceipt $legacy 'coordinator-install-identity.json' @{
    stamps = @($legacy, $legacy); exitCode = 0; setup = $setups[$legacy].path; size = $setups[$legacy].bytes
}
Write-FixtureReceipt $legacy 'coordinator-running.json' @{ revision = $legacy; ready = 'ready'; webHTTP = 200 }
$preservation = (New-Item -ItemType Directory -Path "$build/next-after-$($old.Substring(0, 12))/agent-phase2-fixture" -Force).FullName
@{ health = $legacy; ready = $true; matchedOriginalSeven = 7; matchedProtected = 4 } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $preservation 'coordinator-fixture-installed-preservation.json')

$protected = @(1..4 | ForEach-Object { @{ path = Join-Path $install "protected-$_.txt"; sha = 'e' * 64 } })
foreach ($release in @(@{current = $daily; prior = $legacy}, @{current = $next; prior = $daily})) {
    $revision = $release.current
    $setup = $setups[$revision]
    $rollback = $setups[$release.prior]
    $candidate = @{
        revision = $revision; setup = $setup.path; sha256 = $setup.sha256; bytes = $setup.bytes
        retainedRollback = @{ path = $rollback.path; bytes = $rollback.bytes; sha = $rollback.sha256 }
    }
    $manifestPath = Join-Path $folders[$revision] 'payload-build-manifest.json'
    if ($revision -eq $next) {
        $payloadFolder = (New-Item -ItemType Directory -Path "$build/next-after-fixture/final" -Force).FullName
        $manifestPath = Join-Path $payloadFolder 'payload-build-manifest.json'
        $candidate.payloadManifest = $manifestPath
        $candidate.retainedRollback.Remove('sha')
        $candidate.retainedRollback.sha256 = $rollback.sha256
    }
    Write-FixtureReceipt $revision 'candidate-receipt.json' $candidate
    @{
        sourceSha = $revision; diagnosticOnly = $false; version = '1.14.0'
        buildIdentity = @{ api = @{ value = $revision }; web = @{ value = $revision } }
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifestPath
    Write-FixtureReceipt $revision 'e-before-upgrade.json' @{
        at = '2026-11-30T01:00:00+08:00'; mainPid = 42; rdbBytes = 12
        previous = $release.prior.Substring(0, 12); targetRevision = $revision; protected = $protected
    }
    Write-FixtureReceipt $revision 'e-graceful-exit.json' @{
        at = '2026-11-30T01:01:00+08:00'; mainPid = 42; rdbBytes = 12; portsReleased = $true
    }
    Write-FixtureReceipt $revision 'e-install-identity.json' @{
        start = '2026-11-30T01:02:00+08:00'; finish = '2026-11-30T01:03:00+08:00'
        setup = $setup.path; sha256 = $setup.sha256; destination = $install
        exitCode = 0; stamps = @($revision, $revision); catalogUnchanged = $true
        protected = @($protected | ForEach-Object { @{ path = $_.path; matched = $true } })
    }
    Write-FixtureReceipt $revision 'e-live-readiness.json' @{
        time = '2026-11-30T01:04:00+08:00'; installedRevision = $revision; healthRevision = $revision
        health = 'ok'; ready = 'ready'; web = 200
    }
}

function Set-InstalledStamps([string]$Revision) {
    foreach ($name in @('packages/api/dist', 'packages/web/.next')) {
        $dir = (New-Item -ItemType Directory -Path (Join-Path $install $name) -Force).FullName
        Set-Content -LiteralPath (Join-Path $dir '.build-commit') -Value $Revision
    }
}
function Invoke-Preview([string]$Revision, [string]$Name) {
    $receipt = Join-Path $root "$Name.jsonl"
    & $script -BuildRoot $build -InstallRoot $install -CurrentRevision $Revision -ReceiptPath $receipt
    Get-Content -LiteralPath $receipt | ForEach-Object { $_ | ConvertFrom-Json }
}
function Assert-PreviewBlocked([string]$Name, [string]$Reason) {
    try {
        Invoke-Preview $next $Name
        throw 'Expected the preview to reject mismatched or incomplete evidence.'
    } catch {
        if ($_.Exception.Message -notlike $Reason -or (Test-Path -LiteralPath (Join-Path $root "$Name.jsonl"))) { throw }
    }
}

Set-InstalledStamps $daily
$rows = @(Invoke-Preview $daily 'daily')
if ($rows[0].apply -or $rows[0].protectedFilesVerified -ne 4 -or ($rows[0].retained -join ',') -ne "$daily,$legacy" -or
    $rows[1].revision -ne $old -or $rows[1].status -ne 'already-absent') {
    throw 'Daily to coordinator chain did not record the absent predecessor.'
}
Set-InstalledStamps $next
$rows = @(Invoke-Preview $next 'next')
if ($rows[0].apply -or ($rows[0].retained -join ',') -ne "$next,$daily" -or
    $rows[1].revision -ne $legacy -or $rows[1].status -ne 'eligible' -or
    !(Test-Path -LiteralPath $setups[$legacy].path)) {
    throw 'Next daily release did not follow the mixed historical chain in dry-run.'
}

$path = Join-Path $folders[$next] 'e-live-readiness.json'
$missing = [IO.File]::ReadAllText($path)
Remove-Item -LiteralPath $path
try {
    Assert-PreviewBlocked 'missing' '*evidence missing*e-live-readiness.json'
} finally {
    [IO.File]::WriteAllText($path, $missing)
}
foreach ($revision in @($next, $daily)) {
    $path = Join-Path $folders[$revision] 'e-install-identity.json'
    $original = [IO.File]::ReadAllText($path)
    $wrong = $original | ConvertFrom-Json
    $wrong.stamps[1] = $old
    Write-FixtureReceipt $revision 'e-install-identity.json' $wrong
    try {
        Assert-PreviewBlocked "wrong-$($revision.Substring(0, 12))" "Installed revision stamps do not match: $revision"
    } finally {
        [IO.File]::WriteAllText($path, $original)
    }
}
$path = Join-Path $folders[$next] 'candidate-receipt.json'
$original = [IO.File]::ReadAllText($path)
$wrong = $original | ConvertFrom-Json
$wrong.retainedRollback.sha256 = '0' * 64
Write-FixtureReceipt $next 'candidate-receipt.json' $wrong
try {
    Assert-PreviewBlocked 'wrong-rollback' "Invalid unique rollback evidence: $daily"
} finally {
    [IO.File]::WriteAllText($path, $original)
}
$wrong = $original | ConvertFrom-Json
$wrong.retainedRollback.PSObject.Properties.Remove('sha256')
Write-FixtureReceipt $next 'candidate-receipt.json' $wrong
try {
    Assert-PreviewBlocked 'missing-rollback-digest' "Missing or conflicting rollback digest: $next"
} finally {
    [IO.File]::WriteAllText($path, $original)
}
$wrong = $original | ConvertFrom-Json
$manifestPath = $wrong.payloadManifest
$manifest = [IO.File]::ReadAllText($manifestPath)
$wrong.payloadManifest = Join-Path $root 'payload-build-manifest.json'
[IO.File]::WriteAllText($wrong.payloadManifest, $manifest)
Write-FixtureReceipt $next 'candidate-receipt.json' $wrong
try {
    Assert-PreviewBlocked 'outside-manifest' "Invalid recorded payload manifest path: $next"
} finally {
    [IO.File]::WriteAllText($path, $original)
}
Remove-Item -LiteralPath $manifestPath
try {
    Assert-PreviewBlocked 'missing-referenced-manifest' '*payload-build-manifest.json*'
} finally {
    [IO.File]::WriteAllText($manifestPath, $manifest)
}
Write-Output "PASS: mixed release history, local/referenced manifests, retired Setup, missing receipt, stamp and digest mismatch, outside/missing manifest. Receipts: $root"
