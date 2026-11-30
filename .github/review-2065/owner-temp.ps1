. (Join-Path $PSScriptRoot 'runtime.ps1')
. (Join-Path $PSScriptRoot 'windows-actors.ps1')
$actors = @()
$phase = 'original-account-preflight'
try {
  Assert-Free
  foreach ($directory in @($croot,$root)) {
    $acl=Get-Acl -LiteralPath $directory
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    Set-Acl -LiteralPath $directory -AclObject $acl
  }
  $a=New-FixtureActor 'a'; $actors=@($a)
  $profileRoot=$a.profile; $fixtureCredential=$a.credential
  Assert-FixtureActor $a
  $external=Join-Path $root 'ordinary-a-data'
  Set-FixtureAcl $external $a.sid
  $null=Invoke-ActorCode '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $d=[IO.DirectoryInfo]$env:FIXTURE_PRIVATE_ROOT; $acl=$d.GetAccessControl(); $acl.SetOwner($sid); $d.SetAccessControl($acl)' 'a-own-root' @{FIXTURE_PRIVATE_ROOT=$external}
  if ((Get-Acl -LiteralPath $external).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $a.sid) { throw 'External root owner is not A' }
  $setup=Expand-Candidate
  $log=Join-Path $evidence 'owner-temp-setup.log'
  $phase='actual-elevated-setup-helper'
  $p=Start-Owned $setup @('/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-','/NOICONS','/NoAutoStart=1',"/DIR=$install","/LOG=$log","/DesktopDataRoot=$external") 'owner-temp-setup' -Credential $null
  $helper=$null
  $deadline=[DateTime]::UtcNow.AddSeconds(120)
  while ([DateTime]::UtcNow -lt $deadline -and -not $p.HasExited) {
    if (Test-Path -LiteralPath $log) {
      $text=Get-Content -LiteralPath $log -Raw
      if ($text -match 'Extracting temporary file: ([^\r\n]+configure-desktop-instance\.ps1)') {
        $candidate=$Matches[1].Trim()
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $helper=$candidate;break }
      }
    }
    Start-Sleep -Milliseconds 200
  }
  if (-not $helper) { throw 'Driver did not observe the actual extracted helper while Setup was alive' }
  if (-not $helper.StartsWith($croot+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Setup helper was outside the isolated fixture temp root' }
  $acl=Get-Acl -LiteralPath (Split-Path $helper -Parent)
  Save-Receipt 'actual-inno-helper' @{ helper=$helper; directorySddl=$acl.Sddl; directoryOwner=$acl.Owner; actualElevatedSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; originalOrdinarySid=$a.sid; actualInteractiveUac=$false; method='Actual C Setup temp directory plus actual A token; source-level UAC composition is separate'; sha256=(Get-FileHash -LiteralPath $helper).Hash }
  # Same bytes in A's protected fixture directory are a positive read control.
  $control=Join-Path $a.profile 'same-helper-control.ps1'
  Copy-Item -LiteralPath $helper -Destination $control
  $readCode='try { $b=[IO.File]::ReadAllBytes($env:FIXTURE_HELPER); @{readable=$true;length=$b.Length} | ConvertTo-Json -Compress } catch { @{readable=$false;errorType=$_.Exception.GetBaseException().GetType().FullName} | ConvertTo-Json -Compress }'
  $positive=Invoke-ActorCode $readCode 'a-readable-helper-control' @{FIXTURE_HELPER=$control} | ConvertFrom-Json
  Save-Receipt 'a-readable-helper-control' $positive
  if (-not $positive.readable) { throw 'Driver positive control is unreadable to A' }
  $access=Invoke-ActorCode $readCode 'a-actual-inno-helper' @{FIXTURE_HELPER=$helper} | ConvertFrom-Json
  Save-Receipt 'a-actual-inno-helper-access' $access
  try { Wait-Success $p 180 }
  catch {
    if ($_.Exception.Message -ne 'Owned command exit 7') { throw }
    Save-Receipt 'c-setup-terminal' @{message=$_.Exception.Message;expectedWrongOriginalCaller=$true}
  }
  if (-not $access.readable) {
    if ($access.errorType -ne 'System.UnauthorizedAccessException') { throw 'Driver could not distinguish access denial from an expired helper path' }
    $phase='original-account-helper-access'
    throw 'P1: actual ordinary A cannot read the helper extracted by elevated Setup C'
  }
  Save-Receipt 'result' @{status='passed';originalAccountCanReadActualHelper=$true;actualInteractiveUac=$false}
} catch {
  Save-Receipt 'failure' @{phase=$phase;message=$_.Exception.Message;scriptStack=$_.ScriptStackTrace}
  throw
} finally {
  try { Cleanup-Owned } finally { Remove-FixtureActors $actors }
}
