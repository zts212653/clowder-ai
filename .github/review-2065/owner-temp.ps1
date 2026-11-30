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
  # C owns this isolated input so the full Setup continues past its original
  # caller check. A is a different ordinary reader of the real extracted files.
  $cSid=[Security.Principal.WindowsIdentity]::GetCurrent().User
  Set-FixtureAcl $external $cSid.Value
  $acl=Get-Acl -LiteralPath $external
  $acl.SetOwner($cSid)
  Set-Acl -LiteralPath $external -AclObject $acl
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
        $stop=Join-Path (Split-Path $candidate -Parent) 'stop-installed-desktop.ps1'
        if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and (Test-Path -LiteralPath $stop -PathType Leaf)) {
          $readable=@(Get-Acl -LiteralPath $stop | Select-Object -ExpandProperty Access | Where-Object {
            $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-11' -and
            ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData)
          })
          if ($readable.Count) { $helper=$candidate;break }
        }
      }
    }
    Start-Sleep -Milliseconds 200
  }
  if (-not $helper) { throw 'Driver did not observe the actual extracted helper while Setup was alive' }
  if (-not $helper.StartsWith($croot+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Setup helper was outside the isolated fixture temp root' }
  $acl=Get-Acl -LiteralPath (Split-Path $helper -Parent)
  Save-Receipt 'actual-inno-helper' @{ helper=$helper; directorySddl=$acl.Sddl; directoryOwner=$acl.Owner; actualElevatedSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; originalOrdinarySid=$a.sid; actualInteractiveUac=$false; method='Actual C Setup temp directory plus actual A token; source-level UAC composition is separate'; sha256=(Get-FileHash -LiteralPath $helper).Hash }
  $privateControl=Join-Path (Split-Path $helper -Parent) 'private-review-control.txt'
  [IO.File]::WriteAllText($privateControl,'private synthetic control')
  # Same bytes in A's protected fixture directory are a positive read control.
  $control=Join-Path $a.profile 'same-helper-control.ps1'
  Copy-Item -LiteralPath $helper -Destination $control
  $readCode='try { $b=[IO.File]::ReadAllBytes($env:FIXTURE_HELPER); @{readable=$true;length=$b.Length} | ConvertTo-Json -Compress } catch { @{readable=$false;errorType=$_.Exception.GetBaseException().GetType().FullName} | ConvertTo-Json -Compress }'
  $positive=Invoke-ActorCode $readCode 'a-readable-helper-control' @{FIXTURE_HELPER=$control} | ConvertFrom-Json
  Save-Receipt 'a-readable-helper-control' $positive
  if (-not $positive.readable) { throw 'Driver positive control is unreadable to A' }
  $access=Invoke-ActorCode $readCode 'a-actual-inno-helper' @{FIXTURE_HELPER=$helper} | ConvertFrom-Json
  Save-Receipt 'a-actual-inno-helper-access' $access
  $negativeCode='$r=@{}; foreach($n in @("configure-desktop-instance.ps1","stop-installed-desktop.ps1")) { $f=Join-Path $env:FIXTURE_HELPER_DIR $n; $r[$n+"Read"]=$false; $r[$n+"WriteDenied"]=$false; try { $s=[IO.File]::OpenRead($f);$s.Dispose();$r[$n+"Read"]=$true } catch {}; try { $s=[IO.File]::Open($f,"Open","Write","ReadWrite");$s.Dispose() } catch { $r[$n+"WriteDenied"]=$_.Exception.GetBaseException() -is [UnauthorizedAccessException] } }; foreach($kind in @("list","sibling")) { try { if($kind -eq "list") { $null=[IO.Directory]::GetFiles($env:FIXTURE_HELPER_DIR) } else { $s=[IO.File]::OpenRead((Join-Path $env:FIXTURE_HELPER_DIR "private-review-control.txt"));$s.Dispose() };$r[$kind+"Denied"]=$false } catch { $r[$kind+"Denied"]=$_.Exception.GetBaseException() -is [UnauthorizedAccessException] } };$r | ConvertTo-Json -Compress'
  $controls=Invoke-ActorCode $negativeCode 'a-actual-helper-controls' @{FIXTURE_HELPER_DIR=(Split-Path $helper -Parent)} | ConvertFrom-Json
  Save-Receipt 'a-actual-helper-controls' $controls
  if (@($controls.PSObject.Properties | Where-Object { $_.Value -ne $true }).Count) { throw 'Named helper reads or read-only and sibling isolation controls failed' }
  Wait-Success $p 900
  if (-not $access.readable) {
    if ($access.errorType -ne 'System.UnauthorizedAccessException') { throw 'Driver could not distinguish access denial from an expired helper path' }
    $phase='original-account-helper-access'
    throw 'P1: actual ordinary A cannot read the helper extracted by elevated Setup C'
  }
  Save-Receipt 'result' @{status='passed';originalAccountCanReadActualHelper=$true;bothNamedHelpersReadOnly=$true;otherTempFilesAndListingDenied=$true;actualInteractiveUac=$false;installerDataRootOwnedByC=$true}
} catch {
  Save-Receipt 'failure' @{phase=$phase;message=$_.Exception.Message;scriptStack=$_.ScriptStackTrace}
  throw
} finally {
  try { Cleanup-Owned } finally { Remove-FixtureActors $actors }
}
