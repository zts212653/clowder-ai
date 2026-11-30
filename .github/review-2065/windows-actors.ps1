function Set-FixtureAcl([string]$Directory, [string]$Sid) {
  [IO.Directory]::CreateDirectory($Directory) | Out-Null
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($allowed in @($Sid,'S-1-5-18','S-1-5-32-544')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($allowed),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  }
  Set-Acl -LiteralPath $Directory -AclObject $acl
}
function New-FixtureActor([string]$Role) {
  if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Disposable GitHub-hosted VM required for synthetic accounts' }
  $name = 'pr2065' + $Role + [Guid]::NewGuid().ToString('N').Substring(0,8)
  $password = ConvertTo-SecureString ([Guid]::NewGuid().ToString('N') + 'aA7!') -AsPlainText -Force
  $user = New-LocalUser -Name $name -Password $password -AccountNeverExpires -PasswordNeverExpires
  try {
    $users = Get-LocalGroup -SID ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'))
    Add-LocalGroupMember -Group $users -Member $user
    $profile = Join-Path $croot ('profile-' + $Role)
    Set-FixtureAcl $profile $user.SID.Value
    foreach ($relative in @('AppData\Local','AppData\Roaming','workspace')) { [IO.Directory]::CreateDirectory((Join-Path $profile $relative)) | Out-Null }
    return @{ role=$Role; name=$name; sid=$user.SID.Value; credential=[Management.Automation.PSCredential]::new($name,$password); profile=$profile; workspace=(Join-Path $profile 'workspace'); business=(Join-Path $profile 'AppData\Local\Clowder AI') }
  } catch {
    Remove-LocalUser -InputObject $user
    Save-Receipt ($Role + '-creation-rollback') @{ sid=$user.SID.Value; accountRemoved=$true }
    throw
  }
}
function Invoke-ActorCode([string]$Code, [string]$Label, [hashtable]$Extra = @{}) {
  # CreateProcessWithLogonW limits the entire command line to 1024 characters.
  # Keep arbitrary probe code in this actor's already protected fixture profile.
  $actorScript = Join-Path $profileRoot ('review-probe-' + [Guid]::NewGuid().ToString('N') + '.ps1')
  [IO.File]::WriteAllText($actorScript,$Code,[Text.UTF8Encoding]::new($true))
  try {
    $p = Start-Owned (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$actorScript) $Label $Extra
    try { Wait-Success $p 60 }
    catch { if (-not $p.HasExited) { $p.Kill(); $null=$p.WaitForExit(10000) }; throw }
    return $records[$records.Count-1].stdout.GetAwaiter().GetResult()
  } finally {
    Remove-Item -LiteralPath $actorScript -Force
  }
}
function Assert-FixtureActor($Actor) {
  $json = Invoke-ActorCode '$i=[Security.Principal.WindowsIdentity]::GetCurrent(); $p=[Security.Principal.WindowsPrincipal]::new($i); @{sid=$i.User.Value;administrator=$p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)} | ConvertTo-Json -Compress' ($Actor.role + '-identity')
  $actual = $json | ConvertFrom-Json
  Save-Receipt ($Actor.role + '-actual-identity') $actual
  if ($actual.sid -ne $Actor.sid -or $actual.administrator) { throw 'Fixture must run with its actual ordinary Windows token' }
}
function Record-ActorProcesses([string]$Label, $Actor) {
  $owners = @(Owned-Processes | ForEach-Object {
    $owner = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid
    @{ pid=$_.ProcessId; image=$_.ExecutablePath; sid=$owner.Sid; status=$owner.ReturnValue }
  })
  Save-Receipt ($Label + '-actual-process-owners') $owners
  if ($owners.Count -eq 0 -or @($owners | Where-Object { $_.status -ne 0 -or $_.sid -ne $Actor.sid }).Count) { throw 'Application process belongs to another Windows account' }
}
function Remove-FixtureActors($Actors) {
  $removed = @()
  foreach ($actor in $Actors) {
    $current = Get-LocalUser -Name $actor.name -ErrorAction SilentlyContinue
    if ($current -and $current.SID.Value -eq $actor.sid) {
      $profiles = @(Get-CimInstance Win32_UserProfile -Filter "SID='$($actor.sid)'" | Select-Object LocalPath,Loaded)
      Remove-LocalUser -InputObject $current
      $removed += @{ name=$actor.name; sid=$actor.sid; accountRemoved=$true; nativeProfiles=$profiles; nativeProfileDisposition='disposable hosted VM teardown' }
    }
  }
  Save-Receipt 'synthetic-account-cleanup' $removed
}
