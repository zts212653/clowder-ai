param([Parameter(Mandatory)] [string]$HelperDirectory)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = Join-Path $PSHOME 'Modules'

Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class SetupFixtureLogon {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool LogonUser(string name, string domain, string password, int logonType, int provider,
    out SafeAccessTokenHandle token);
}
'@

function Test-HelperAccess {
  foreach ($name in 'configure-desktop-instance.ps1', 'resolve-install-path.ps1', 'stop-installed-desktop.ps1') {
    $file = Join-Path $HelperDirectory $name
    try { [IO.File]::OpenRead($file).Dispose() }
    catch [UnauthorizedAccessException] { return 32 }
    try {
      [IO.File]::Open($file, 'Open', 'Write', 'ReadWrite').Dispose()
      return 33
    } catch [UnauthorizedAccessException] {}
  }
  try { [IO.File]::OpenRead((Join-Path $HelperDirectory 'private-control.txt')).Dispose(); return 34 }
  catch [UnauthorizedAccessException] {}
  try { [void][IO.Directory]::GetFiles($HelperDirectory); return 35 }
  catch [UnauthorizedAccessException] {}
  return 0
}

$setupSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = 'ClowderR8' + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$password = 'v1!A' + [Guid]::NewGuid().ToString('N')
$user = New-LocalUser -Name $name -Password (ConvertTo-SecureString $password -AsPlainText -Force)
$token = $null
try {
  $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
  if (-not (Get-LocalGroupMember -SID $users | Where-Object SID -EQ $user.SID)) {
    Add-LocalGroupMember -SID $users -Member $user
  }
  # LOGON32_LOGON_INTERACTIVE provides a real local user token without a desktop or UAC prompt.
  if (-not [SetupFixtureLogon]::LogonUser($name, $env:COMPUTERNAME, $password, 2, 0, [ref]$token)) {
    throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $context = [Security.Principal.WindowsIdentity]::Impersonate($token.DangerousGetHandle())
  try {
    $reader = [Security.Principal.WindowsIdentity]::GetCurrent()
    $readerSid = $reader.User.Value
    if ($readerSid -ne $user.SID.Value -or
        [Security.Principal.WindowsPrincipal]::new($reader).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      throw 'Expected the different standard account token'
    }
    $exitCode = Test-HelperAccess
  } finally {
    $context.Dispose()
  }
  @{ setupSid = $setupSid; readerSid = $readerSid; exitCode = $exitCode } | ConvertTo-Json -Compress
  exit $exitCode
} finally {
  if ($token) { $token.Dispose() }
  Remove-LocalUser -SID $user.SID
}
