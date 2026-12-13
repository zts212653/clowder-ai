[CmdletBinding()]
param(
  [ValidateSet('start','stop','status')][string]$Action='start',
  [ValidatePattern('^m3[23]-[a-zA-Z0-9_-]+$')][string]$Instance='m33-experience',
  [ValidateSet('full','none','panels','carriers','setup','slow','timeout','workflow','alternate','empty')][string]$Flavor='carriers',
  [string]$Bundle='.'
)
$ErrorActionPreference='Stop'
$base=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if(!(Test-Path -LiteralPath (Join-Path $base 'src/host/index.mjs'))){throw 'Missing isolated Host checkout'}
Push-Location -LiteralPath $base
try {
  . ./env.ps1
  $webPort=[int]$env:SPIKE_WEB_PORT
  if($webPort -lt 1024 -or $webPort -gt 65534){throw 'Set SPIKE_WEB_PORT to an unprivileged port with its successor free'}
  $adminPort=$webPort+1
  $data=Join-Path $base "local-data\$Instance"
  $admin="http://127.0.0.1:$adminPort/api"
  $log=Join-Path $base ".tmp\$Instance-preview"
  function Get-IsolatedV2Listeners {
    Get-NetTCPConnection -LocalPort $webPort,$adminPort -State Listen -ErrorAction SilentlyContinue
  }
  function Get-VerifiedV2Pid {
    $listeners=@(Get-IsolatedV2Listeners)
    if($listeners.Count -eq 0){return 0}
    if($listeners.Count -ne 2 -or ($listeners|Where-Object LocalAddress -ne '127.0.0.1')){throw 'Unexpected listener'}
    $last=Get-Content -LiteralPath "$data\receipts.jsonl" -Encoding UTF8 | ConvertFrom-Json | Where-Object kind -eq listening | Select-Object -Last 2
    if($last.Count -ne 2 -or ($listeners | Where-Object OwningProcess -ne $last[0].pid) -or $last[0].pid -ne $last[1].pid){throw 'Port ownership mismatch'}
    $health=Invoke-RestMethod -NoProxy -Uri "$admin/health" -TimeoutSec 5
    if ($health.pid -ne $last[0].pid){throw 'Health PID mismatch'}
    return $health.pid
  }
  if ($Action -eq 'start') {
    if (@(Get-IsolatedV2Listeners).Count){throw 'V2 ports are busy. Verify the running instance before stopping it.'}
    $bundleRoot=(Resolve-Path -LiteralPath $Bundle).Path
    if($bundleRoot -ne $base -and !$bundleRoot.StartsWith($base+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Bundle outside Spike'}
    $exe=if($bundleRoot -eq $base){(Get-Command node.exe).Source}else{Join-Path $bundleRoot 'node.exe'}
    $hostProcess=Start-Process -WindowStyle Hidden -FilePath $exe -ArgumentList @(('"'+(Join-Path $bundleRoot 'scripts/m32-launch.mjs')+'"'),$Instance,('"' + $bundleRoot + '"'),$Flavor) -WorkingDirectory $base -RedirectStandardOutput "$log-out.txt" -RedirectStandardError "$log-err.txt" -PassThru
    Write-Output "Started $Instance PID=$($hostProcess.Id)"
    $ready=$false
    for($attempt=0;$attempt -lt 120;$attempt++){
      if ($hostProcess.HasExited){throw "Host exited. See $log-err.txt"}
      if(Test-Path -LiteralPath "$data\receipts.jsonl"){
        $found=Get-Content -LiteralPath "$data\receipts.jsonl" -Encoding UTF8 -Tail 80 | Where-Object {$_ -match '"kind":"listening"'} | ConvertFrom-Json
        if (@($found | Where-Object pid -eq $hostProcess.Id).Count -eq 2){$ready=$true;break}
      }
      Start-Sleep -Milliseconds 300
    }
    if (!$ready) {
      if (!$hostProcess.HasExited) { $hostProcess.Kill($true); $hostProcess.WaitForExit() }
      throw 'V2 initialization timed out'
    }
  }
  $owner=Get-VerifiedV2Pid
  if (!$owner){Write-Output 'V2 stopped';return}
  if ($Action -eq 'stop') {
    $hostProcess=Get-Process -Id $owner
    $token=Get-Content -LiteralPath "$data\admin.key" -Raw
    $reply=Invoke-RestMethod -NoProxy -Method Post -Uri "$admin/shutdown" -Headers @{Authorization="Bearer $token"} -TimeoutSec 5
    if($reply.pid -ne $owner -or !$hostProcess.WaitForExit(20000)){throw 'Shutdown unconfirmed'}
    if(@(Get-IsolatedV2Listeners).Count){throw 'Unexpected remaining listener'}
    Write-Output "Stopped $Instance PID=$owner"
    return
  }
  Write-Output "http://127.0.0.1:$webPort  $Instance  PID=$owner"
} finally {
  Pop-Location
}
