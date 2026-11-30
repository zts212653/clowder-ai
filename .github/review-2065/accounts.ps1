. (Join-Path $PSScriptRoot 'runtime.ps1')
. (Join-Path $PSScriptRoot 'windows-capability.ps1')
. (Join-Path $PSScriptRoot 'windows-actors.ps1')
. (Join-Path $PSScriptRoot 'legacy-warmup.ps1')
$phase = 'account-preflight'
$actors = @()
try {
  Assert-Free
  Record-WindowsInteractionCapability
  foreach ($directory in @($croot,$root)) {
    # Only fixture staging ancestors need normal shared read/traverse access.
    # Private profile roots are protected separately; product data ACLs are not replaced.
    $acl = Get-Acl -LiteralPath $directory
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'),'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))
    Set-Acl -LiteralPath $directory -AclObject $acl
  }
  foreach ($role in @('a','b')) { $actors += New-FixtureActor $role }
  Save-Receipt 'account-scope' @{ sourceHead=$env:CANDIDATE_HEAD; actualOrdinarySids=@($actors.sid); installerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; actualUacFlow=$false; syntheticProfilesRedirected=$true; samePhysicalInstallation=$install }
  foreach ($actor in $actors) {
    $profileRoot=$actor.profile; $fixtureCredential=$actor.credential
    Assert-FixtureActor $actor
    [IO.File]::WriteAllBytes((Join-Path $actor.workspace 'original-picture.png'),[Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6z9sAAAAASUVORK5CYII='))
    [IO.File]::WriteAllText((Join-Path $actor.workspace 'original-upload.txt'),('Private fixture ' + $actor.role + ' ' + [Guid]::NewGuid().ToString('N')))
  }
  $diagnosticBusinesses = @($actors.business)
  $phase='old-shared-setup'
  Invoke-Installer (Join-Path $root 'ClowderAI-Setup-0.14.1.exe') 'accounts-old'
  $exe=Join-Path $install 'desktop-dist\Clowder AI.exe'
  $oldVersion=(Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($oldVersion -notin @('0.14.1','0.14.1.0')) { throw 'Wrong old executable in account fixture' }
  if (Test-Path -LiteralPath (Join-Path $install 'desktop-data-root.json')) { throw 'Old account fixture unexpectedly has a data-root marker' }
  Save-Receipt 'accounts-old-executable' @{ version=$oldVersion; sha256=(Get-FileHash -LiteralPath $exe).Hash }
  $launch=@('--remote-debugging-port=35451','--remote-debugging-address=127.0.0.1')
  foreach ($actor in $actors) {
    $phase='old-' + $actor.role
    $profileRoot=$actor.profile; $fixtureCredential=$actor.credential; $business=$actor.business; $workspace=$actor.workspace
    @{ workspace=$workspace; writerVersion='0.14.1' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'scenario.json') -Encoding utf8
    $null=Start-Owned $exe $launch ($phase + '-app')
    try { Wait-Ready $phase } catch {
      Save-Receipt ($phase + '-first-launch-failure') @{ message=$_.Exception.Message; candidateReached=$false }
      Quit-Owned ($phase + '-before-warmup')
      Initialize-LegacyEvidence
      $null=Start-Owned $exe $launch ($phase + '-prepared-app')
      Wait-Ready ($phase + '-prepared')
    }
    Record-ActorProcesses $phase $actor
    Invoke-Browser 'seed' $phase
    Record-Redis $phase $business
    Quit-Owned $phase
    Copy-Item -LiteralPath (Join-Path $root 'expected.json') -Destination (Join-Path $root ($actor.role + '-expected.json'))
  }
  $a=$actors[0]; $b=$actors[1]
  $bBefore=Get-DataManifest $b.business
  Save-Receipt 'b-original-before-a-attach' $bBefore
  $phase='a-external-owner'
  $external=Join-Path $root 'ordinary-a-data'
  Set-FixtureAcl $external $a.sid
  $profileRoot=$a.profile; $fixtureCredential=$a.credential
  $null=Invoke-ActorCode '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; $d=[IO.DirectoryInfo]$env:FIXTURE_PRIVATE_ROOT; $acl=$d.GetAccessControl(); $acl.SetOwner($sid); $d.SetAccessControl($acl)' 'a-own-external-root' @{ FIXTURE_PRIVATE_ROOT=$external }
  if ((Get-Acl -LiteralPath $external).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $a.sid) { throw 'External root was not actually owned by ordinary A' }
  $destination=Join-Path $external 'Clowder AI'
  & robocopy.exe $a.business $destination /E /XJ /R:0 /W:0 /NFL /NDL /NP "/LOG:$(Join-Path $evidence 'account-copy.log')"
  if ($LASTEXITCODE -gt 7) { throw 'Account A library copy failed' }
  $mapping=Join-Path $external '.cat-cafe\workspace\linked-roots.json'
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($mapping)) | Out-Null
  Copy-Item -LiteralPath (Join-Path $a.business 'project\.cat-cafe\workspace\linked-roots.json') -Destination $mapping
  $diagnosticBusinesses += $destination
  $phase='elevated-c-setup-a-attach'
  $setup=Expand-Candidate
  # This VM starts Setup directly as administrator C. It must reject A's root;
  # that is a negative admission check, not the interactive original-A UAC flow.
  try { Invoke-Installer $setup 'accounts-wrong-c' @("/DesktopDataRoot=$external"); throw 'Setup admitted the wrong original caller' }
  catch {
    $rejection=Get-Content -LiteralPath (Join-Path $evidence 'accounts-wrong-c-setup.log') -Raw
    if ($_.Exception.Message -ne 'Owned command exit 7' -or $rejection -notlike '*owned by the Windows account that started Setup*') { throw }
    if (Test-Path -LiteralPath (Join-Path $install 'desktop-data-root.json')) { throw 'Rejected caller changed the saved root' }
    Save-Receipt 'wrong-c-admission-rejected' @{ installerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ownerSid=$a.sid; rejected=$true; actualOriginalAUac=$false }
  }
  # The following is an explicit component fixture for the saved-owner runtime
  # branch. It does not certify initial /DesktopDataRoot admission or UAC.
  $phase='saved-owner-component-fixture'
  $component=Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'desktop\scripts\configure-desktop-instance.ps1'
  $expectedComponentHash='F276DA6FD931E30AAAAA94142AFDBD0AA534B1E5DAD6F692277DF2099EA95121'
  if ((Get-FileHash -LiteralPath $component -Algorithm SHA256).Hash -ne $expectedComponentHash) { throw 'Configuration component is not the exact reviewed source' }
  $componentApp=Join-Path $root 'owner-state-component'
  Set-FixtureAcl $componentApp $a.sid
  $null=Invoke-ActorCode '& $env:FIXTURE_CONFIG_SCRIPT -AppDir $env:FIXTURE_APP_DIR -DataRoot $env:FIXTURE_PRIVATE_ROOT -ExistingInstallation' 'a-saved-owner-component' @{ FIXTURE_CONFIG_SCRIPT=$component; FIXTURE_APP_DIR=$componentApp; FIXTURE_PRIVATE_ROOT=$external }
  $componentRecord=Join-Path $componentApp 'desktop-data-root.json'
  $componentBody=Get-Content -LiteralPath $componentRecord -Raw | ConvertFrom-Json
  if ($componentBody.ownerSid -ne $a.sid -or $componentBody.dataRoot -ne $external) { throw 'Configuration component did not bind the actual ordinary owner' }
  Copy-Item -LiteralPath $componentRecord -Destination (Join-Path $install 'desktop-data-root.json')
  Save-Receipt 'saved-owner-component-fixture' @{ componentSha256=$expectedComponentHash; actualWriterSid=$a.sid; preparedInstallRecord=$true; represents='saved-owner runtime fixture only'; actualInitialDesktopDataRootAdmission=$false; actualUacFlow=$false }
  $phase='elevated-c-preserve-existing-root'
  Invoke-Installer $setup 'accounts-new'
  $newVersion=(Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
  if ($newVersion -notin @('1.14.0','1.14.0.0')) { throw 'Wrong new executable in account fixture' }
  Save-Receipt 'accounts-new-executable' @{ version=$newVersion; sha256=(Get-FileHash -LiteralPath $exe).Hash }
  $saved=Get-Content -LiteralPath (Join-Path $install 'desktop-data-root.json') -Raw | ConvertFrom-Json
  Save-Receipt 'account-attachment-config' $saved
  if ($saved.ownerSid -ne $a.sid -or $saved.dataRoot -ne $external) { throw 'Elevated setup bound its own account instead of A' }
  foreach ($actor in $actors) {
    $phase='new-' + $actor.role
    $profileRoot=$actor.profile; $fixtureCredential=$actor.credential; $business=$actor.business; $workspace=$actor.workspace
    Copy-Item -LiteralPath (Join-Path $root ($actor.role + '-expected.json')) -Destination (Join-Path $root 'expected.json') -Force
    $scenario=@{ workspace=$workspace; writerVersion='0.14.1' }
    if ($actor.role -eq 'b') {
      $bAfter=Get-DataManifest $b.business
      Save-Receipt 'b-original-after-a-attach' $bAfter
      if (($bBefore | ConvertTo-Json -Depth 4 -Compress) -cne ($bAfter | ConvertTo-Json -Depth 4 -Compress)) { throw 'A attachment modified B original library before B startup' }
      $scenario.forbidden = Get-Content -LiteralPath (Join-Path $root 'a-expected.json') -Raw | ConvertFrom-Json
    }
    $scenario | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $root 'scenario.json') -Encoding utf8
    $null=Start-Owned $exe $launch ($phase + '-app')
    Wait-Ready $phase
    Record-ActorProcesses $phase $actor
    Invoke-Browser 'read' $phase
    $expectedBusiness=if ($actor.role -eq 'a') { $destination } else { $actor.business }
    Record-Redis $phase $expectedBusiness
    Quit-Owned $phase
  }
  $phase='actual-b-file-access'
  $profileRoot=$b.profile; $fixtureCredential=$b.credential
  $denial=Invoke-ActorCode 'try { $null=[IO.File]::ReadAllBytes($env:FIXTURE_OTHER_FILE); @{denied=$false} | ConvertTo-Json -Compress } catch { @{denied=$_.Exception.GetBaseException() -is [UnauthorizedAccessException]; errorType=$_.Exception.GetBaseException().GetType().FullName} | ConvertTo-Json -Compress }' 'b-private-a-access' @{ FIXTURE_OTHER_FILE=$mapping }
  Save-Receipt 'actual-b-private-a-access' ($denial | ConvertFrom-Json)
  if (-not ($denial | ConvertFrom-Json).denied) { throw 'Ordinary B was not denied access to A private data' }
  Save-Receipt 'account-result' @{ status='passed'; actualOrdinarySids=@($actors.sid); samePhysicalInstall=$install; aExternalDataRoot=$external; bOriginalDataRoot=$b.business; actualUacFlow=$false; initialDesktopDataRootAdmission=$false; savedOwnerComponentFixture=$true; priorSessionsColdRead=$true }
} catch {
  Save-Receipt 'failure' @{ phase=$phase; message=$_.Exception.Message; scriptStack=$_.ScriptStackTrace }
  throw
} finally {
  try { Cleanup-Owned } finally { Remove-FixtureActors $actors }
}
