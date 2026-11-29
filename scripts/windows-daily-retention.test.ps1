param([Parameter(Mandatory)][string]$ScratchRoot)
$ErrorActionPreference = 'Stop'
$root = Join-Path (Resolve-Path -LiteralPath $ScratchRoot).Path ([Guid]::NewGuid().ToString())
$build = Join-Path $root 'builds'
$install = Join-Path $root 'app'
$null = New-Item -ItemType Directory -Path "$install/packages/api/dist", "$install/packages/web/.next"
$current = 'a' * 40
$rollback = 'b' * 40
$old = 'c' * 40
$linked = 'd' * 40
$script = Join-Path $PSScriptRoot 'windows-daily-retention.ps1'

function New-FixtureSetup([string]$revision, [string]$previous) {
    $short = $revision.Substring(0, 12)
    $folder = (New-Item -ItemType Directory -Path "$build/$short/electron-builder-cache").Parent.FullName
    $exe = Join-Path $folder "ClowderAI-Setup-1.14.0-daily-$short.exe"
    [IO.File]::WriteAllText($exe, "test-$revision")
    [IO.File]::WriteAllText((Join-Path $folder 'electron-builder-cache/test.bin'), 'cache')
    [IO.File]::WriteAllText((Join-Path $folder 'leave-in-place.txt'), 'evidence')
    $digest = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    @{
        sourceRevision = $revision; apiRevision = $revision; webRevision = $revision
        version = '1.14.0'; installerPath = $exe; sha256 = $digest; sizeBytes = (Get-Item -LiteralPath $exe).Length
    } | ConvertTo-Json | Set-Content -LiteralPath "$folder/candidate-receipt.json"
    if ($previous) {
        @{ to = $revision; from = $previous; sha = $digest; exitCode = 0; installedStamps = @($revision, $revision) } |
            ConvertTo-Json | Set-Content -LiteralPath "$folder/coordinator-cutover-execution.json"
    }
    return $exe
}

$currentExe = New-FixtureSetup $current $rollback
$rollbackExe = New-FixtureSetup $rollback $old
$oldExe = New-FixtureSetup $old $linked
$linkedExe = New-FixtureSetup $linked ''
$null = New-Item -ItemType HardLink -Path "$root/extra-link.exe" -Target $linkedExe
$ready = @{ revision = $current; ready = 'ready'; protected = @(@{ matches = $true }) }
$inputArgs = @{ BuildRoot = $build; InstallRoot = $install; CurrentRevision = $current; SourceRef = 'test:fixture' }
$currentFolder = Split-Path $currentExe
$ready | ConvertTo-Json | Set-Content -LiteralPath "$currentFolder/coordinator-post-install-data.json"
$current | Set-Content -LiteralPath "$install/packages/api/dist/.build-commit", "$install/packages/web/.next/.build-commit"

# The child only simulates a build command line inside this isolated directory.
$probePath = Join-Path $root 'build-desktop.ps1'
@'
$until = [DateTime]::UtcNow.AddSeconds(20)
while (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'probe.done')) -and [DateTime]::UtcNow -lt $until) {
    Start-Sleep -Milliseconds 100
}
'@ | Set-Content -LiteralPath $probePath
$child = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @(
    '-NoProfile', '-File', ('"{0}"' -f $probePath)
) -WindowStyle Hidden -PassThru
try {
    $witness = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.Id)"
    if (!$witness.CommandLine -or !$witness.CommandLine.Contains($probePath)) { throw 'Build process fixture did not start.' }
    try {
        & $script @inputArgs -ReceiptPath "$root/active-build.jsonl" -RetireRevision $old -Apply -Confirm:$false
        throw 'An active build did not block retention.'
    } catch {
        if ($_.Exception.Message -notlike 'An installer, build or copy is active*' -or
            !(Test-Path -LiteralPath $oldExe) -or !(Test-Path -LiteralPath "$(Split-Path $oldExe)/electron-builder-cache/test.bin")) {
            throw
        }
    }
} finally {
    'done' | Set-Content -LiteralPath (Join-Path $root 'probe.done')
    if (!$child.WaitForExit(5000)) { throw 'Build process fixture did not exit.' }
}

# The remaining cases arrange their own synthetic candidates.
function Get-CimInstance { param($ClassName, $Property) @() }
function Read-Status([string]$name) {
    return (Get-Content -LiteralPath "$root/$name.jsonl" |
        ForEach-Object { $_ | ConvertFrom-Json } |
        Where-Object { $_.event -eq 'revision' }).status
}

try {
    'stale' | Set-Content -LiteralPath "$install/packages/api/dist/.build-commit"
    & $script @inputArgs -ReceiptPath "$root/stale.jsonl" -RetireRevision $old -Apply -Confirm:$false
    throw 'Stale installation was not blocked.'
} catch {
    if ($_.Exception.Message -notlike 'Installed revision does not match*' -or !(Test-Path -LiteralPath $oldExe)) { throw }
} finally {
    $current | Set-Content -LiteralPath "$install/packages/api/dist/.build-commit"
}
$junction = Join-Path (Split-Path $oldExe) 'electron-builder-cache/foreign'
$null = New-Item -ItemType Junction -Path $junction -Target (Split-Path $rollbackExe)
& $script @inputArgs -ReceiptPath "$root/junction.jsonl" -RetireRevision $old
if ((Read-Status 'junction') -ne 'blocked' -or !(Test-Path -LiteralPath $rollbackExe)) { throw 'Junction was not blocked.' }
[IO.Directory]::Delete($junction)

& $script @inputArgs -ReceiptPath "$root/plan.jsonl" -RetireRevision $old -KeepRevision $old
if ((Read-Status 'plan') -ne 'retained' -or !(Test-Path -LiteralPath $oldExe)) { throw 'Pin was ignored.' }
& $script @inputArgs -ReceiptPath "$root/removed.jsonl" -RetireRevision $old -Apply -Confirm:$false
if ((Read-Status 'removed') -ne 'removed' -or (Test-Path -LiteralPath $oldExe) -or
    (Test-Path -LiteralPath "$(Split-Path $oldExe)/electron-builder-cache") -or
    !(Test-Path -LiteralPath "$(Split-Path $oldExe)/leave-in-place.txt") -or
    !(Test-Path -LiteralPath $currentExe) -or !(Test-Path -LiteralPath $rollbackExe)) { throw 'Wrong retirement scope.' }
& $script @inputArgs -ReceiptPath "$root/retry.jsonl" -RetireRevision $old -Apply -Confirm:$false
if ((Read-Status 'retry') -ne 'already-absent') { throw 'Retirement retry was not idempotent.' }
try {
    & $script @inputArgs -ReceiptPath "$root/linked.jsonl" -RetireRevision $linked -Apply -Confirm:$false
    throw 'Hard-linked Setup was not blocked.'
} catch {
    if ((Read-Status 'linked') -ne 'blocked' -or !(Test-Path -LiteralPath $linkedExe)) { throw }
}
try {
    & $script @inputArgs -ReceiptPath "$root/rollback.jsonl" -RetireRevision $rollback -Apply -Confirm:$false
    throw 'Rollback was not protected.'
} catch {
    if ($_.Exception.Message -notlike 'Revision is retained*') { throw }
}

. (Join-Path (Split-Path $PSScriptRoot) 'desktop/scripts/desktop-build-storage.ps1')
$free = Assert-DesktopBuildStorage -BuildPaths $ScratchRoot -BuildMinimumBytes 1 -SystemMinimumBytes 1
if ($free.ok -contains $false) { throw 'Available volume rejected.' }
try {
    Assert-DesktopBuildStorage -BuildPaths $ScratchRoot -BuildMinimumBytes ([long]::MaxValue)
    throw 'Low disk check did not block the build.'
} catch {
    if ($_.Exception.Message -ne 'Insufficient free space for the Windows desktop build.') { throw }
}
Write-Output "PASS: active build blocked, stale install blocked, junction blocked, retained, removed, already-absent, hard-link blocked, rollback protected, low-space blocked. Receipts: $root"
