param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Metadata,
    [Parameter(Mandatory)][int]$Observer
)
$ErrorActionPreference = 'Stop'
if ($Root -notmatch '^[A-Za-z]:\\' -or $Metadata -notmatch '^[A-Za-z]:\\') { throw 'Expected local Windows paths' }
Add-Type -Path (Join-Path $PSScriptRoot 'worktree-windows-probe.cs')
$targets = @($Root, $Metadata) | Where-Object { $_ }
$processes = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine)
if (!($processes.ProcessId -contains $Observer)) { throw 'Process observations unavailable' }
$wrappers = @($PID, $Observer)
$ancestor = $processes | Where-Object ProcessId -eq $Observer
while ($ancestor.ParentProcessId) {
    $ancestor = $processes | Where-Object ProcessId -eq $ancestor.ParentProcessId
    if (!$ancestor -or $ancestor.ProcessId -in $wrappers) { break }
    if ($ancestor.Name -match '^(cmd|powershell|pwsh|bash|node)\.exe$' -and
        $ancestor.CommandLine -match 'worktree-(finish|retire-merged)\.mjs|worktree:finish') {
        $wrappers += $ancestor.ProcessId
    } else { break }
}
foreach ($processInfo in $processes) {
    if ($processInfo.ProcessId -in $wrappers -or !$processInfo.CommandLine) { continue }
    $command = $processInfo.CommandLine.Replace('/', '\')
    foreach ($target in $targets) {
        if ($command -match ('(?:^|[\s"''=])' + [regex]::Escape($target) + '(?:$|[\\\s"''])')) {
            @{ state = 'busy'; kind = 'argv'; pid = $processInfo.ProcessId } | ConvertTo-Json -Compress
            exit 0
        }
    }
}
foreach ($target in $targets) {
    $code = [WorktreeWindowsProbe]::Scan($target)
    if ($code -in @(32,33)) {
        '{"state":"busy","kind":"handle"}'
        exit 0
    }
    if ($code -ne 0) { throw "Worktree handle observation failed (Win32 $code)" }
}
'{"state":"idle"}'
exit 0
