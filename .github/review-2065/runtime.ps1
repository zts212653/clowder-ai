$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'zts212653/clowder-ai') { throw 'Fresh official Windows runner required' }
$root = [IO.Path]::GetFullPath($env:CANDIDATE_ROOT)
$parent = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
if ([IO.Path]::GetDirectoryName($root) -ne $parent -or [IO.Path]::GetFileName($root) -notmatch '^pr2065-legacy-[A-Za-z0-9_-]+$') { throw 'Unexpected owned input root' }
$evidence = Join-Path $root 'evidence'
$node = (Get-Command node.exe).Source
$records = [Collections.Generic.List[object]]::new()
$fixtureCredential = $null
$diagnosticBusinesses = @()
$ports = @(3003,3004,6399,35451)
$croot = Join-Path 'C:\' ('pr2065-legacy-' + [Guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $croot) { throw 'Source fixture already exists' }
[IO.Directory]::CreateDirectory($croot) | Out-Null
[IO.File]::WriteAllText((Join-Path $croot 'owned-run.txt'), $env:GITHUB_RUN_ID)
$profileRoot = Join-Path $croot 'profile'
$install = Join-Path $croot 'program'
$business = Join-Path $profileRoot 'AppData\Local\Clowder AI'
$workspace = Join-Path $croot 'workspace'
foreach ($directory in @($workspace, (Join-Path $profileRoot 'AppData\Local'), (Join-Path $profileRoot 'AppData\Roaming'), (Join-Path $croot 'temp'))) { [IO.Directory]::CreateDirectory($directory) | Out-Null }

function Save-Receipt([string]$Name, $Value) {
  $Value | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath (Join-Path $evidence ($Name + '.json')) -Encoding utf8
}
function Start-Owned([string]$File, [string[]]$Arguments, [string]$Phase, [hashtable]$ExtraEnvironment = @{}, [string]$WorkingDirectory = $croot, [Management.Automation.PSCredential]$Credential = $fixtureCredential) {
  $start = [Diagnostics.ProcessStartInfo]::new($File)
  $start.UseShellExecute = $false
  $start.WorkingDirectory = $WorkingDirectory
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  if ($Credential) {
    $start.UserName = $Credential.UserName
    $start.Domain = $env:COMPUTERNAME
    $start.Password = $Credential.Password
    $start.LoadUserProfile = $true
  }
  $start.Environment.Clear()
  foreach ($key in @('SystemRoot','WINDIR','COMSPEC','PATHEXT','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','SystemDrive','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData')) {
    if (Test-Path "Env:$key") { $start.Environment[$key] = (Get-Item "Env:$key").Value }
  }
  $start.Environment['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
  foreach ($pair in @{ HOME=$profileRoot; USERPROFILE=$profileRoot; APPDATA=(Join-Path $profileRoot 'AppData\Roaming'); LOCALAPPDATA=(Join-Path $profileRoot 'AppData\Local'); TEMP=(Join-Path $croot 'temp'); TMP=(Join-Path $croot 'temp') }.GetEnumerator()) { $start.Environment[$pair.Key] = $pair.Value }
  foreach ($pair in $ExtraEnvironment.GetEnumerator()) { $start.Environment[$pair.Key] = [string]$pair.Value }
  foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
  $process = [Diagnostics.Process]::Start($start)
  $records.Add(@{ phase=$Phase; process=$process; stdout=$process.StandardOutput.ReadToEndAsync(); stderr=$process.StandardError.ReadToEndAsync() })
  Save-Receipt ($Phase + '-launch') @{ pid=$process.Id; file=$File; arguments=$Arguments; profile=$profileRoot; localAppData=$start.Environment['LOCALAPPDATA'] }
  return $process
}
function Wait-Success($Process, [int]$Seconds) {
  if (-not $Process.WaitForExit($Seconds * 1000)) { throw 'Owned command deadline exceeded' }
  if ($Process.ExitCode -ne 0) { throw "Owned command exit $($Process.ExitCode)" }
}
function Owned-Processes {
  @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and (
    $_.ExecutablePath.StartsWith($croot + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $_.ExecutablePath.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) })
}
function Assert-Free {
  foreach ($port in $ports) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw "Port $port already owned; will not stop its owner" }
  }
}
function Wait-Ready([string]$Label, [int]$Seconds = 180) {
  Write-Host "Waiting for durable API: $Label"
  $lastError = $null
  $lastHealth = $null
  $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      $health = Invoke-RestMethod 'http://127.0.0.1:3004/health' -TimeoutSec 3
      $lastHealth = $health
      if ($health.callbackAuth.backend -eq 'redis' -and $health.callbackAuth.durability -eq 'durable') {
        Save-Receipt ($Label + '-health') $health
        return
      }
    } catch { $lastError = $_.Exception.Message }
    Start-Sleep -Seconds 1
  }
  Save-Receipt ($Label + '-readiness-timeout') @{ lastError=$lastError; lastHealth=$lastHealth; processes=@(Owned-Processes | Select-Object ProcessId,ExecutablePath); listeners=@(Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in $ports } | Select-Object LocalAddress,LocalPort,OwningProcess) }
  throw "Installed app did not reach durable readiness: $Label"
}
function Record-Redis([string]$Label, [string]$ExpectedBusiness) {
  $listeners = @(Get-NetTCPConnection -LocalPort 6399 -State Listen)
  $owners = @($listeners.OwningProcess | Select-Object -Unique)
  if ($owners.Count -ne 1) { throw 'Redis listener ownership is ambiguous' }
  $server = Get-CimInstance Win32_Process -Filter "ProcessId=$($owners[0])"
  if (-not $server.ExecutablePath.StartsWith($install + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Redis is outside this fixture installation' }
  Save-Receipt ($Label + '-redis-owner') ($server | Select-Object ProcessId,ExecutablePath)
  & $node (Join-Path $PSScriptRoot 'redis.mjs') $Label (Join-Path $ExpectedBusiness 'data\redis')
  if ($LASTEXITCODE -ne 0) { throw 'Actual Redis data location/persistence check failed' }
}
function Quit-Owned([string]$Label) {
  $elapsed = [Diagnostics.Stopwatch]::StartNew()
  # The observed cold quit helper entered Electron main at 29.8s, at the old
  # verifier deadline. Preserve that failure and allow one bounded 60s launch.
  try { Wait-Success (Start-Owned $exe @('--quit-owned-installation') ($Label + '-quit')) 60 }
  catch {
    Save-Receipt ($Label + '-quit-deadline') @{ elapsedMs=$elapsed.ElapsedMilliseconds; helperDeadlineSeconds=60; message=$_.Exception.Message }
    throw
  }
  $helperMs = $elapsed.ElapsedMilliseconds
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  do {
    $left = @(Owned-Processes)
    if ($left.Count -eq 0) {
      Assert-Free
      Save-Receipt ($Label + '-normal-exit') @{ allOwnedProcessesStopped=$true; portsReleased=$true; exitEntry='--quit-owned-installation'; trayClick=$false; helperExitMs=$helperMs; totalExitMs=$elapsed.ElapsedMilliseconds; helperDeadlineSeconds=60 }
      return
    }
    Start-Sleep -Seconds 1
  } while ([DateTime]::UtcNow -lt $deadline)
  Save-Receipt ($Label + '-normal-exit') ($left | Select-Object ProcessId,ExecutablePath)
  throw 'Coordinated normal exit did not stop this owned instance'
}
function Invoke-Installer([string]$Setup, [string]$Label, [string[]]$Extra = @()) {
  Write-Host "Running actual Setup: $Label"
  $arguments = @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/NOICONS','/NoAutoStart=1',"/DIR=$install","/LOG=$(Join-Path $evidence ($Label + '-setup.log'))") + $Extra
  Wait-Success (Start-Owned $Setup $arguments $Label -Credential $null) 900
}
function Invoke-Browser([string]$Phase, [string]$Label) {
  & $node (Join-Path $PSScriptRoot 'browser.mjs') $Phase $Label
  if ($LASTEXITCODE -ne 0) { throw "Installed renderer check failed: $Label" }
}
function Expand-Candidate {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $root 'candidate-artifact.zip'))
  try {
    if ($zip.Entries.Count -ne 1) { throw 'Expected one candidate EXE' }
    $entry = $zip.Entries[0]
    & $node (Join-Path $PSScriptRoot 'contracts.mjs') --member $entry.FullName $zip.Entries.Count
    if ($LASTEXITCODE -ne 0) { throw 'Unsafe artifact member' }
    $setup = Join-Path $root $entry.FullName
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$setup,$false)
  } finally { $zip.Dispose() }
  Save-Receipt 'candidate-exe-sha256' (Get-FileHash -LiteralPath $setup -Algorithm SHA256)
  return $setup
}
function Get-DataManifest([string]$Directory) {
  # Do not follow bundled project junctions into the installation.
  @(Get-ChildItem -LiteralPath $Directory -File -Recurse -Force | Sort-Object FullName | ForEach-Object {
    [ordered]@{ path=[IO.Path]::GetRelativePath($Directory,$_.FullName); size=$_.Length; sha256=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }
  })
}
function Cleanup-Owned {
  # Stop this fixture first: an active native logger can deny file sharing.
  # Diagnostic collection must never prevent owned process cleanup.
  $remaining = @(Owned-Processes)
  foreach ($owned in $remaining) {
    $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($owned.ProcessId)"
    if ($current -and $current.ExecutablePath -eq $owned.ExecutablePath) { Stop-Process -Id $owned.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Save-Receipt 'emergency-cleanup' ($remaining | Select-Object ProcessId,ExecutablePath)
  foreach ($record in $records) {
    try { $null = $record.process.WaitForExit(5000) } catch { }
  }
  Save-Receipt 'cleanup' @{ remainingOwned=@(Owned-Processes).Count; fixtureOnly=$true }
  $logIndex = [Collections.Generic.List[object]]::new()
  $diskLogs = Join-Path $evidence 'owned-disk-logs'
  [IO.Directory]::CreateDirectory($diskLogs) | Out-Null
  $logDirectories = @((Join-Path $business 'data\logs'), (Join-Path $install '.installer-logs'), (Join-Path $profileRoot 'AppData\Roaming\Clowder AI'))
  $logDirectories += @($diagnosticBusinesses | ForEach-Object { Join-Path $_ 'data\logs' })
  foreach ($directory in @($logDirectories | Select-Object -Unique)) {
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) { continue }
    foreach ($file in Get-ChildItem -LiteralPath $directory -Recurse -Force -File -Filter '*.log') {
      if (-not ($file.FullName.StartsWith($croot + '\', [StringComparison]::OrdinalIgnoreCase) -or $file.FullName.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase))) { throw 'Diagnostic log outside owned roots' }
      try { $text = [IO.File]::ReadAllText($file.FullName) } catch {
        $logIndex.Add(@{ source=$file.FullName; readError=$_.Exception.Message })
        continue
      }
      $bounded = $text.Substring(0,[Math]::Min($text.Length,2097152))
      $safe = ($bounded -split "\r?\n" | Where-Object { $_ -notmatch '(?i)token|secret|password|authorization|cookie' }) -join [Environment]::NewLine
      $name = [string]$logIndex.Count + '-' + $file.Name
      [IO.File]::WriteAllText((Join-Path $diskLogs $name),$safe)
      $logIndex.Add(@{ source=$file.FullName; captured=$name; chars=$text.Length; truncated=($text.Length -gt 2097152) })
    }
  }
  Save-Receipt 'disk-log-index' @($logIndex)
  Save-Receipt 'owned-directory-witness' @(Get-ChildItem -LiteralPath $profileRoot -Directory -Recurse -Force | Select-Object -First 120 -ExpandProperty FullName)
  $streamStates = [Collections.Generic.List[object]]::new()
  foreach ($record in $records) {
    foreach ($stream in @('stdout','stderr')) {
      $task = $record[$stream]
      try { $finished = $task.Wait(5000) } catch { $finished = $false }
      $streamStates.Add(@{ phase=$record.phase; stream=$stream; completed=$finished; taskStatus=[string]$task.Status; processExited=$record.process.HasExited })
      if ($finished -and $task.IsCompletedSuccessfully) {
        $text = $task.Result
        $bounded = $text.Substring(0,[Math]::Min($text.Length,2097152))
        $safe = ($bounded -split "\r?\n" | Where-Object { $_ -notmatch '(?i)token|secret|password|authorization|cookie' }) -join [Environment]::NewLine
        [IO.File]::WriteAllText((Join-Path $evidence "$($record.phase)-$($record.process.Id)-$stream.log"),$safe)
      }
    }
  }
  Save-Receipt 'stream-states' @($streamStates)
  Save-Receipt 'cleanup' @{ remainingOwned=@(Owned-Processes).Count; fixtureOnly=$true }
}
