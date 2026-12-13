[CmdletBinding()]
param(
 [Parameter(Mandatory)][ValidatePattern('^m33-[a-z0-9_-]+$')][string]$Run,
 [Parameter(Mandatory)][ValidatePattern('^dist/[a-zA-Z0-9_-]+$')][string]$Bundle,
 [Parameter(Mandatory)][ValidatePattern('^m33/[a-zA-Z0-9_-]+$')][string]$Seal,
 [Parameter(Mandatory)][ValidatePattern('^m33/[a-zA-Z0-9_-]+$')][string]$Evidence,
 [ValidatePattern('^[abc](,[abc])*$')][string]$Suites='a,b,c'
)
$ErrorActionPreference='Stop'
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$before=@($env:SPIKE_REGRESSION,$env:SPIKE_BUNDLE,$env:SPIKE_EVIDENCE,$env:SPIKE_SEAL)
try {
 . ./env.ps1
  $webPort=[int]$env:SPIKE_WEB_PORT
  if($webPort -lt 1024 -or $webPort -gt 65534){throw 'Set SPIKE_WEB_PORT to an unprivileged port with its successor free'}
  $adminPort=$webPort+1
 $env:SPIKE_REGRESSION=$Run
 $env:SPIKE_BUNDLE=(Resolve-Path -LiteralPath $Bundle).Path
 $env:SPIKE_EVIDENCE=$Evidence
 $env:SPIKE_SEAL=$Seal
 function Confirm-RegressionDigest([string]$point) {
   node scripts/v2-freeze.mjs verify $Bundle $Seal "$Run-$suite-$point"
   if($LASTEXITCODE){throw 'Frozen product mismatch'}
 }
 function Confirm-RegressionPorts {
   if(@(Get-NetTCPConnection -LocalPort $webPort,$adminPort -State Listen -ErrorAction SilentlyContinue).Count){throw 'Not taking an occupied port'}
 }
 $failed=@()
 $out="reports/$Evidence/regression/$Run"
 if(Test-Path -LiteralPath $out){throw 'Unique run key required'}
 foreach($suite in $Suites.Split(',')){
   Confirm-RegressionPorts
   Confirm-RegressionDigest 'before'
   node "test/m31-$suite.mjs"
   if($LASTEXITCODE){$failed+=@($suite)}
   Confirm-RegressionPorts
   Confirm-RegressionDigest 'after'
 }
 if($failed.Count){throw "Regression failed $failed"}
} finally {
 $env:SPIKE_REGRESSION,$env:SPIKE_BUNDLE,$env:SPIKE_EVIDENCE,$env:SPIKE_SEAL=$before
 Pop-Location
}
