param(
  [ValidatePattern('^m31-[a-zA-Z0-9_-]+$')][string]$Instance='m31-preview',
  [ValidateRange(1024,65534)][int]$Port=$env:SPIKE_WEB_PORT,
  [switch]$NoPlugins,
  [switch]$Stop
)
$ErrorActionPreference='Stop'
$repo=Split-Path $PSScriptRoot
Set-Location -LiteralPath $repo
if ($Port -lt 1024 -or $Port -gt 65534) {throw 'Set SPIKE_WEB_PORT or supply -Port'}
$adminPort=$Port+1
. ./env.ps1
$localData=Join-Path $repo "local-data\$Instance"
$pidFile=Join-Path $localData 'host.pid.json'
$label=(Get-Content -LiteralPath 'reports\m31\current.txt' -Raw).Trim()
if ($label -notmatch '^seal-\d+$') {throw 'Invalid freeze label'}
$bundle=Join-Path $repo "dist-m31\$label"
function Get-SpikeListeners {
  @(Get-NetTCPConnection -State Listen -LocalPort $Port,$adminPort -ErrorAction SilentlyContinue)
}
if($Stop){
  $info=Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
  $hostProcess=Get-Process -Id $info.id -ErrorAction SilentlyContinue
  if(!$hostProcess){Write-Output 'Already stopped';return}
  $owners=@(Get-SpikeListeners)
  if($owners.Count -ne 2 -or @($owners|Where-Object OwningProcess -ne $info.id).Count -or
      $hostProcess.Path -ne $info.exe -or $hostProcess.StartTime.ToUniversalTime().Ticks.ToString() -ne $info.started){
    throw 'Listener identity changed; no process stopped'
  }
  $key=Get-Content -LiteralPath "$localData\admin.key" -Raw
  $r=Invoke-RestMethod -NoProxy -Method Post -Uri "http://127.0.0.1:$adminPort/api/shutdown" -Headers @{Authorization="Bearer $key"}
  if ($r.pid -ne $info.id -or !$hostProcess.WaitForExit(15000)) {throw 'Check recorded Host PID'}
  if (Get-SpikeListeners) {throw 'A listener is still active'}
  Write-Output "Stopped PID $($info.id)"
  return
}
if (Get-SpikeListeners){throw 'Requested port pair is occupied. No process was changed.'}
if(!(Test-Path -LiteralPath "$bundle\node.exe")){
  if(!(Test-Path -LiteralPath node_modules)) {
    npm.cmd ci --no-audit --no-fund --ignore-scripts --prefer-offline
    if($LASTEXITCODE){throw 'Package install failed'}
  }
  node scripts/build.mjs $bundle
  if($LASTEXITCODE){throw 'Build failed'}
}
& "$bundle\node.exe" scripts/m31-freeze.mjs check $label $bundle read-only
if($LASTEXITCODE){throw 'Host differs from frozen release'}
$packages=@()
if(!$NoPlugins) {
  $packages=Get-Content -Raw -LiteralPath reports/m31/plugins.json | ConvertFrom-Json
  New-Item -ItemType Directory -Force -Path packages-local | Out-Null
  foreach($p in $packages) {
    if($p.file -notmatch '^[\w.-]+\.tgz$'){throw 'Unexpected path'}
    $target=Join-Path $repo "packages-local\$($p.file)"
    if(!(Test-Path -LiteralPath $target)){throw 'Build the external archives with m31-pack.ps1 first'}
    if((Get-FileHash -LiteralPath $target).Hash -ne $p.sha256){throw 'Package differs from receipt'}
  }
}
New-Item -Type Directory -Force -Path $localData | Out-Null
$env:SPIKE_DATA=$localData
$env:SPIKE_WEB_PORT=[string]$Port
$hostProcess=Start-Process -PassThru -WindowStyle Hidden -FilePath "$bundle\node.exe" -WorkingDirectory $bundle -ArgumentList 'src/host/index.mjs' -RedirectStandardOutput "$env:TEMP\$Instance-out.log" -RedirectStandardError "$env:TEMP\$Instance-err.log"
@{id=$hostProcess.Id;exe=$hostProcess.Path;started=$hostProcess.StartTime.ToUniversalTime().Ticks.ToString()}|ConvertTo-Json|Set-Content -LiteralPath $pidFile -Encoding utf8NoBOM
$accepted=$false
try {
  for($tryNo=0;$tryNo -lt 60;$tryNo++){
    if($hostProcess.HasExited){throw "Host exited; see .tmp\$Instance-err.log"}
    $sockets=@(Get-SpikeListeners)
    if($sockets.Count -eq 2 -and !@($sockets|Where-Object OwningProcess -ne $hostProcess.Id).Count){break}
    Start-Sleep -Milliseconds 150
  }
  $health=Invoke-RestMethod -NoProxy -Uri "http://127.0.0.1:$Port/api/health"
  if($health.pid -ne $hostProcess.Id -or $health.journalMode -ne 'wal' -or $health.integrity -ne 'ok'){throw 'Unexpected host'}
  $key=Get-Content -LiteralPath "$localData\admin.key" -Raw
  foreach($p in $packages){
    $inputBody=@{action='install';file=$p.file;expected=$p} |ConvertTo-Json -Depth 6
    $result=Invoke-RestMethod -NoProxy -Method Post -Uri "http://127.0.0.1:$adminPort/api/plugins" -Headers @{Authorization="Bearer $key"} -ContentType 'application/json' -Body $inputBody
    if ($result.state -ne 'running' -or $result.sha256 -ne $p.sha256){throw 'Plugin activation failed'}
  }
  $accepted=$true
  Write-Output "http://127.0.0.1:$Port/   PID $($hostProcess.Id)   $localData"
} finally {
  if(!$accepted -and !$hostProcess.HasExited){$hostProcess.Kill($true);$hostProcess.WaitForExit()}
}
