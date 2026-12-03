$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:GITHUB_REPOSITORY -ne 'zts212653/clowder-ai' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Disposable official GitHub-hosted VM required'
}
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$root = Join-Path $env:RUNNER_TEMP ('pr2194-' + [Guid]::NewGuid().ToString('N'))
$evidence = Join-Path $env:RUNNER_TEMP 'pr2194-evidence'
$node = (Get-Command node.exe).Source
$actors = @()
$receipts = @()
[IO.Directory]::CreateDirectory($root) | Out-Null
[IO.Directory]::CreateDirectory($evidence) | Out-Null

function Grant-Private([string]$Directory, [string]$Sid) {
  [IO.Directory]::CreateDirectory($Directory) | Out-Null
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
  foreach ($allowed in @($Sid, 'S-1-5-18', 'S-1-5-32-544')) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($allowed), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  }
  Set-Acl -LiteralPath $Directory -AclObject $acl
}
function New-Actor([string]$Role) {
  $name = 'p2194' + $Role + [Guid]::NewGuid().ToString('N').Substring(0, 7)
  $password = ConvertTo-SecureString ([Guid]::NewGuid().ToString('N') + 'Aa7!') -AsPlainText -Force
  $user = New-LocalUser -Name $name -Password $password -AccountNeverExpires -PasswordNeverExpires
  $users = Get-LocalGroup -SID ([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'))
  Add-LocalGroupMember -Group $users -Member $user
  $profile = Join-Path $root ('profile-' + $Role)
  Grant-Private $profile $user.SID.Value
  foreach ($child in @('AppData\Local', 'AppData\Roaming', 'temp')) {
    [IO.Directory]::CreateDirectory((Join-Path $profile $child)) | Out-Null
  }
  return @{ name = $name; sid = $user.SID.Value; profile = $profile; password = $password; role = $Role }
}
function Invoke-Actor($Actor, [string]$Label, [string]$Operation, [int]$ExpectedExit = 0) {
  $inputFile = Join-Path $root ($Label + '.json')
  @{ repo = $repo; sid = $Actor.sid; operation = $Operation; executable = $executable; dataRoot = $data; bindingSid = $actors[0].sid } |
    ConvertTo-Json | Set-Content -LiteralPath $inputFile -Encoding utf8
  $start = [Diagnostics.ProcessStartInfo]::new($node)
  $start.UseShellExecute = $false
  $start.WorkingDirectory = $root
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.UserName = $Actor.name
  $start.Domain = $env:COMPUTERNAME
  $start.Password = $Actor.password
  $start.LoadUserProfile = $true
  $start.Environment.Clear()
  foreach ($key in @('SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT')) {
    $start.Environment[$key] = (Get-Item "Env:$key").Value
  }
  $start.Environment['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
  foreach ($pair in @{ HOME=$Actor.profile; USERPROFILE=$Actor.profile; LOCALAPPDATA=(Join-Path $Actor.profile 'AppData\Local'); APPDATA=(Join-Path $Actor.profile 'AppData\Roaming'); TEMP=(Join-Path $Actor.profile 'temp'); TMP=(Join-Path $Actor.profile 'temp') }.GetEnumerator()) {
    $start.Environment[$pair.Key] = $pair.Value
  }
  $start.ArgumentList.Add((Join-Path $PSScriptRoot 'probe.cjs'))
  $start.ArgumentList.Add($inputFile)
  $process = [Diagnostics.Process]::Start($start)
  $out = $process.StandardOutput.ReadToEndAsync()
  $err = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(60000)) { $process.Kill($true); throw "Owned probe timeout: $Label" }
  $stdout = $out.GetAwaiter().GetResult()
  $stderr = $err.GetAwaiter().GetResult()
  $record = @{ label=$Label; sid=$Actor.sid; exitCode=$process.ExitCode; stdout=$stdout; stderr=$stderr }
  $script:receipts += $record
  $record | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence ($Label + '.json')) -Encoding utf8
  if ($process.ExitCode -ne $ExpectedExit) { throw "Probe $Label exit $($process.ExitCode): $stderr" }
  return $stdout | ConvertFrom-Json
}
try {
  $acl = Get-Acl -LiteralPath $root
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'), 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  Set-Acl -LiteralPath $root -AclObject $acl
  $actors += New-Actor 'a'
  $actors += New-Actor 'b'
  $data = Join-Path $root 'external'
  Grant-Private $data $actors[0].sid
  $witness = Join-Path $data 'synthetic-old-conversation.txt'
  [IO.File]::WriteAllText($witness, 'isolated original conversation ' + [Guid]::NewGuid().ToString('N'))
  $before = (Get-FileHash -LiteralPath $witness).Hash
  $install = Join-Path $root 'installation'
  [IO.Directory]::CreateDirectory($install) | Out-Null
  $executable = Join-Path $install 'desktop-dist\Clowder AI.exe'
  $marker = Join-Path $install 'desktop-data-root.json'
  $legacy = @{ dataRoot=$data } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($marker, $legacy)
  $a = Invoke-Actor $actors[0] 'a-legacy-group-owned' 'resolve'
  if ($a.config.dataRoot -ne $data) { throw 'Ordinary A did not select its real private root' }
  $null = Invoke-Actor $actors[0] 'a-original-token-helper' 'validate'
  $baselineAcl = Get-Acl -LiteralPath $data
  $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
  & $icacls $data '/grant' ('*' + $actors[1].sid + ':(RA)') | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Pure root attribute ACE setup failed' }
  $pureRules = @((Get-Acl -LiteralPath $data).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.IdentityReference.Value -eq $actors[1].sid })
  if ($pureRules.Count -ne 1 -or [int]$pureRules[0].FileSystemRights -ne 0x80) {
    throw 'Pure ReadAttributes must be observed as 0x80'
  }
  @{ numericRights=[int]$pureRules[0].FileSystemRights; inheritance=$pureRules[0].InheritanceFlags.ToString() } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence 'root-pure-attribute-probe-acl.json') -Encoding utf8
  $pure = Invoke-Actor $actors[0] 'a-pure-attribute-runtime' 'resolve'
  if ($pure.config.dataRoot -ne $data) { throw 'Pure attribute probe changed A root' }
  $null = Invoke-Actor $actors[0] 'a-pure-attribute-helper' 'validate'
  $null = Invoke-Actor $actors[1] 'b-pure-attribute-read-write-list-denied' 'cannot-read'
  Set-Acl -LiteralPath $data -AclObject $baselineAcl
  $acl = Get-Acl -LiteralPath $data
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new($actors[1].sid), 'ReadAttributes', 'None', 'None', 'Allow'))
  Set-Acl -LiteralPath $data -AclObject $acl
  $observedAcl = Get-Acl -LiteralPath $data
  $syncRules = @($observedAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.IdentityReference.Value -eq $actors[1].sid })
  if ($syncRules.Count -ne 1 -or [int]$syncRules[0].FileSystemRights -ne 0x100080) {
    throw 'The actual .NET Allow rule must contain ReadAttributes and Synchronize'
  }
  @{ owner=$observedAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value; sddl=$observedAcl.Sddl; rules=@(
    $observedAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object {
      @{ sid=$_.IdentityReference.Value; rights=$_.FileSystemRights.ToString(); numericRights=[int]$_.FileSystemRights; inheritance=$_.InheritanceFlags.ToString(); propagation=$_.PropagationFlags.ToString(); type=$_.AccessControlType.ToString() }
    }
  ) } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence 'root-attribute-probe-acl.json') -Encoding utf8
  $fixed = Invoke-Actor $actors[0] 'a-attribute-only-runtime-fixed' 'resolve'
  if ($fixed.config.dataRoot -ne $data) { throw 'The .NET attribute rule changed A root' }
  $null = Invoke-Actor $actors[0] 'a-attribute-only-helper-fixed' 'validate'
  $null = Invoke-Actor $actors[1] 'b-sync-attribute-read-write-list-denied' 'cannot-read'
  foreach ($case in @(
    @{ name='directory-list'; rights='ReadAttributes,ListDirectory'; inheritance='None' },
    @{ name='inheritable-attributes'; rights='ReadAttributes'; inheritance='ContainerInherit,ObjectInherit' }
  )) {
    Set-Acl -LiteralPath $data -AclObject $baselineAcl
    $invalidAcl = Get-Acl -LiteralPath $data
    $invalidAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($actors[1].sid), $case.rights, $case.inheritance, 'None', 'Allow'))
    Set-Acl -LiteralPath $data -AclObject $invalidAcl
    $null = Invoke-Actor $actors[0] ('a-' + $case.name + '-runtime-rejected') 'resolve' 1
    $null = Invoke-Actor $actors[0] ('a-' + $case.name + '-helper-rejected') 'validate' 1
  }
  Set-Acl -LiteralPath $data -AclObject $baselineAcl
  [IO.File]::WriteAllText($marker, (@{ dataRoot=$data; ownerSid=$actors[0].sid } | ConvertTo-Json -Compress))
  $b = Invoke-Actor $actors[1] 'b-explicit-other-account' 'resolve'
  if (-not $b.config.rejectExistingRedis -or $b.config.PSObject.Properties['dataRoot']) { throw 'Ordinary B selected A storage' }
  [IO.File]::WriteAllText($marker, $legacy)
  $null = Invoke-Actor $actors[1] 'b-unbound-legacy-denied' 'prepare' 1
  $offline = $data + '-offline'
  Rename-Item -LiteralPath $data -NewName ([IO.Path]::GetFileName($offline))
  try { $null = Invoke-Actor $actors[0] 'a-disconnected-drive' 'prepare' 1 }
  finally { Rename-Item -LiteralPath $offline -NewName ([IO.Path]::GetFileName($data)) }
  if ([IO.File]::ReadAllText($marker) -cne $legacy) { throw 'Failure modified the saved marker' }
  $a = Invoke-Actor $actors[0] 'a-restored-drive' 'resolve'
  if ($a.config.dataRoot -ne $data -or (Get-FileHash -LiteralPath $witness).Hash -ne $before) { throw 'Original bytes or root changed' }
  [IO.File]::WriteAllText($marker, '{"dataRoot":')
  $null = Invoke-Actor $actors[0] 'a-invalid-marker' 'prepare' 1
  if ([IO.File]::ReadAllText($marker) -cne '{"dataRoot":') { throw 'Corrupt marker was overwritten' }
  @{ status='candidate-green'; finding='Pure ReadAttributes and ReadAttributes plus Synchronize accepted for ordinary A, with B read/write/list denied and broad/inheritable access rejected'; ordinarySids=@($actors.sid); sourceHead='be5120da037d96af7df78e0e8fba9abc2ea0063e'; actualInteractiveUac=$false; actualFullInstaller=$false; realNtfs=$true; originalWitnessPreserved=$true; scenarioCount=$receipts.Count } |
    ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $evidence 'result.json') -Encoding utf8
} finally {
  $removed = @()
  foreach ($actor in $actors) {
    $user = Get-LocalUser -Name $actor.name -ErrorAction SilentlyContinue
    if ($user -and $user.SID.Value -eq $actor.sid) { Remove-LocalUser -InputObject $user; $removed += $actor.sid }
  }
  @{ accountSidsRemoved=$removed; disposableNativeProfiles='hosted VM teardown'; fixtureRoot=$root } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $evidence 'cleanup.json') -Encoding utf8
}
