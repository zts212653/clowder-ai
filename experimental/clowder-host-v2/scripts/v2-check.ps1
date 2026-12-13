[CmdletBinding()]
param(
 [Parameter(Mandatory)][ValidatePattern('^m3[23]-[a-zA-Z0-9_-]+$')][string]$Run,
 [Parameter(Mandatory)][ValidatePattern('^dist/[a-zA-Z0-9_-]+$')][string]$Bundle,
 [Parameter(Mandatory)][ValidatePattern('^m3[23]/[a-zA-Z0-9_-]+$')][string]$Seal,
 [Parameter(Mandatory)][ValidatePattern('^m3[23]/[a-zA-Z0-9_-]+$')][string]$Evidence,
 [string]$Suites='six,timeout,slow,normal,setup,panels,member,workflow,workspace,context,server,alternate,grants1,grants2,bridges,landing,delay,partial'
)
$ErrorActionPreference='Stop'
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..')
try {
  . ./env.ps1
  $webPort=[int]$env:SPIKE_WEB_PORT
  if($webPort -lt 1024 -or $webPort -gt 65534){throw 'Set SPIKE_WEB_PORT to an unprivileged port with its successor free'}
  $adminPort=$webPort+1
  $previous=$env:SPIKE_EVIDENCE
  $env:SPIKE_EVIDENCE=$Evidence
  $root=$PWD.Path
  $out=Join-Path $root "reports/$Evidence/runs"
  [void][IO.Directory]::CreateDirectory($out)
  $utf=[Text.UTF8Encoding]::new($false)
  $flavors=@{six='full';timeout='timeout';slow='slow';normal='carriers';setup='setup';panels='panels';
    member='carriers';workflow='workflow';workspace='none';context='carriers';server='carriers';alternate='alternate';grants1='full';grants2='full';bridges='full'
    landing='none';delay='timeout';partial='slow'
    talk='carriers';switch='carriers';handoff='carriers';input='carriers';fault='carriers';privacy='carriers';sibling='carriers'
    queue='none';control='carriers';debate='carriers';followup='carriers';desk='carriers';history='carriers'}
  function Confirm-HostDigest([string]$point) {
    node scripts/v2-freeze.mjs verify $Bundle $Seal "$instance-$point"
    if($LASTEXITCODE){throw 'Host hash changed'}
  }
  function Start-CheckedHost {
    . ./env.ps1
    & ./scripts/v2.ps1 -Action start -Instance $instance -Flavor $flavors[$suite] -Bundle $Bundle
    $h=Invoke-RestMethod -Uri "http://127.0.0.1:$adminPort/api/health" -NoProxy -TimeoutSec 5
    $record.pids+=@($h.pid)
    if($h.integrity -ne 'ok' -or $h.journalMode -ne 'wal'){throw 'WAL/integrity failure'}
    $record.abi=$h.abi
    $record.wal=$true
    $record.digest=(Get-Content -LiteralPath "$root/reports/$Seal/host-freeze-manifest.json" -Raw|ConvertFrom-Json).sha256
  }
  function Stop-CheckedHost {
    & ./scripts/v2.ps1 -Action stop -Instance $instance
    # Hash both Host streams after exit and before a later launch could truncate them.
    $record.console+=@(foreach ($stream in 'out','err') {
      $path=Join-Path $root ".tmp\$instance-preview-$stream.txt"
      $matches50=@(Select-String -LiteralPath $path -Pattern '"level"\s*:\s*"?50"?(?=[,\s}])')
      [ordered]@{stream=$stream;pid=$record.pids[-1];sha256=(Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash
        bytes=(Get-Item -LiteralPath $path).Length;level50=$matches50.Count}
    })
  }
  function Restart-CheckedHost {
    Stop-CheckedHost
    Confirm-HostDigest 'mid'
    Start-CheckedHost
    if($record.pids[0] -eq $record.pids[-1]){throw 'Restart must produce a new Host PID'}
  }
  function Invoke-SuiteCheck([string]$test,[string[]]$argv) {
    $prefix=if($test.StartsWith('m33-')){''}else{'m32-'}
    node "test/$prefix$test.mjs" @argv
    if($LASTEXITCODE -ne 0){throw "$test $argv exit $LASTEXITCODE"}
    $record.tests+=@("$test $argv")
  }
  $failures=@()
  foreach($suite in $Suites.Split(',')){
    if(!$flavors.ContainsKey($suite)){throw "No such suite $suite"}
    $instance="$Run-$suite"
    $dir=Join-Path $root "local-data/$instance"
    $profile=Join-Path $root ".tmp/profiles-$instance"
    $file=Join-Path $out "$instance.json"
    if((Test-Path -LiteralPath $dir) -or (Test-Path -LiteralPath $profile) -or (Test-Path -LiteralPath $file)){throw "Use a new run ID for $suite"}
    $record=[ordered]@{suite=$suite;instance=$instance;flavor=$flavors[$suite];started=[DateTime]::UtcNow.ToString('o')
      initialDataFiles=0;initialProfileFiles=0;console=@();tests=@();pids=@();status='RUNNING'}
    Confirm-HostDigest 'before'
    try {
      Start-CheckedHost
      switch($suite) {
        talk {Invoke-SuiteCheck m33-live @($instance,'discussion')}
        'switch' {Invoke-SuiteCheck m33-live @($instance,'compare')}
        handoff {
          # Provision the local operator in the empty browser first. Both tasks belong to that operator, in separate projects.
          Invoke-SuiteCheck m33-console @($instance,'handoff')
          Invoke-SuiteCheck m33-live @($instance,'handoff')
        }
        input {
          Invoke-SuiteCheck m33-live @($instance,'append')
          Invoke-SuiteCheck m33-live @($instance,'wave')
          Invoke-SuiteCheck m33-live @($instance,'interrupt')
        }
        fault {Invoke-SuiteCheck m33-live @($instance,'failure')}
        privacy {Invoke-SuiteCheck m33-live @($instance,'private');Restart-CheckedHost;Invoke-SuiteCheck m33-live @($instance,'resume')}
        sibling {Invoke-SuiteCheck m33-sibling @($instance)}
        queue {Invoke-SuiteCheck m33-queue-browser @($instance)}
        desk {Invoke-SuiteCheck m33-desk @($instance)}
        history {Invoke-SuiteCheck m33-history-browser @($instance)}
        {$_ -in 'control','debate','followup'} {Invoke-SuiteCheck m33-console @($instance,$suite)}
        six {Invoke-SuiteCheck real @($instance,'fresh');Restart-CheckedHost;Invoke-SuiteCheck real @($instance,'restart')}
        timeout {Invoke-SuiteCheck probes @($instance,'all-timeout')}
        slow {Invoke-SuiteCheck probes @($instance,'cold');Restart-CheckedHost;Invoke-SuiteCheck probes @($instance,'restart')}
        normal {Invoke-SuiteCheck j3 @('normal')}
        setup {Invoke-SuiteCheck j3 @('setup')}
        panels {Invoke-SuiteCheck ui @()}
        member {Invoke-SuiteCheck ui @('--member')}
        workflow {Invoke-SuiteCheck workflow @($instance)}
        workspace {Invoke-SuiteCheck workspace @()}
        context {Invoke-SuiteCheck context-live @($instance)}
        landing {Invoke-SuiteCheck onboarding @($instance,'empty')}
        delay {Invoke-SuiteCheck onboarding @($instance,'timeout')}
        partial {Invoke-SuiteCheck onboarding @($instance,'slow')}
        bridges {Invoke-SuiteCheck bridges @($instance,'first');Restart-CheckedHost;Invoke-SuiteCheck bridges @($instance,'reopen')}
        {$_ -in 'server','alternate'} {Invoke-SuiteCheck carriers @($instance,$suite)}
        {$_ -in 'grants1','grants2'} {
          Invoke-SuiteCheck capabilities @($instance,'codex','create')
          Restart-CheckedHost
          Invoke-SuiteCheck capabilities @($instance,'codex','verify')
          if($suite -eq 'grants1'){Invoke-SuiteCheck capabilities @($instance,'codex','custom')}
        }
      }
      if(!$record.tests.Count){throw 'No executed test'}
      $record.status='PASS'
    } catch {
      $record.status='FAIL'
      $record.error=$_.Exception.Message
      $failures+=@($suite)
      Write-Warning "$suite $($record.error)"
    } finally {
      if($record.pids.Count){Stop-CheckedHost}
      Confirm-HostDigest 'after'
      if(@(Get-NetTCPConnection -LocalPort $webPort,$adminPort -State Listen -ErrorAction SilentlyContinue).Count){throw 'Listeners remain'}
      $record.released=$true
      $record.finished=[DateTime]::UtcNow.ToString('o')
      [IO.File]::WriteAllText($file,($record|ConvertTo-Json -Depth 6)+[char]10,$utf)
      Write-Output "$instance $($record.status)"
    }
  }
  if($failures.Count){throw "Suites failed $failures"}
} finally {
  $env:SPIKE_EVIDENCE=$previous
  Pop-Location
}
