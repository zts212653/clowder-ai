param(
  [Parameter(Mandatory)] [string]$AppDir,
  [string]$InstanceRoot,
  [string]$DataRoot,
  [switch]$InspectExternalRoot,
  [switch]$ValidateExternalOwner,
  [string]$ExpectedExternalRootKey,
  [string]$ExpectedExternalOwner,
  [string]$ExpectedExternalBindingSid = $ExpectedExternalOwner,
  [switch]$ExistingInstallation,
  [string]$FrontendPort,
  [string]$ApiPort,
  [string]$RedisPort
)
$ErrorActionPreference = 'Stop'
# Resolve existing ancestors by handle so junctions and short paths cannot hide
# data inside payloads. Missing suffixes are checked before creating any files.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DesktopBoundaryPath {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder result, uint size, uint flags);
  public static string Resolve(string path) {
    using (var handle = CreateFile(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception();
      var text = new StringBuilder(32768);
      uint count = GetFinalPathNameByHandle(handle, text, (uint)text.Capacity, 0);
      if (count == 0 || count >= text.Capacity) throw new System.ComponentModel.Win32Exception();
      var final = text.ToString();
      if (final.StartsWith(@"\\?\UNC\")) return @"\\" + final.Substring(8);
      return final.StartsWith(@"\\?\") ? final.Substring(4) : final;
    }
  }
}
'@
function Resolve-BoundaryPath([string]$path) {
  $existing = [IO.Path]::GetFullPath($path)
  $suffix = @()
  while (-not (Test-Path -LiteralPath $existing)) {
    $parent = [IO.Path]::GetDirectoryName($existing)
    if (-not $parent -or $parent -eq $existing) { throw 'Cannot resolve desktop data boundary' }
    $suffix = @([IO.Path]::GetFileName($existing)) + $suffix
    $existing = $parent
  }
  try {
    $canonical = [DesktopBoundaryPath]::Resolve($existing)
  } catch {
    # A junction created by the installer (scripts\node_modules) may reject a
    # direct directory handle on some Windows builds. Resolve its target with
    # the filesystem provider before applying the boundary comparison. This
    # keeps the check fail-closed for aliases while allowing a normal install
    # to write client-homes.json.
    $item = Get-Item -LiteralPath $existing -Force -ErrorAction Stop
    $isReparsePoint = (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    $target = @($item.Target) | Select-Object -First 1
    if (-not $isReparsePoint -or -not $target) { throw }
    if (-not [IO.Path]::IsPathRooted([string]$target)) {
      $target = Join-Path ([IO.Path]::GetDirectoryName($existing)) ([string]$target)
    }
    $canonical = Resolve-BoundaryPath ([IO.Path]::GetFullPath([string]$target))
  }
  foreach ($part in $suffix) { $canonical = Join-Path $canonical $part }
  return $canonical.TrimEnd('\')
}
function Assert-DataBoundary([string]$root) {
  $candidate = Resolve-BoundaryPath $root
  foreach ($directory in @('desktop-dist','packages','node','node_modules','scripts\node_modules')) {
    $payload = Resolve-BoundaryPath (Join-Path $AppDir $directory)
    if ($candidate.Equals($payload, [StringComparison]::OrdinalIgnoreCase) -or
        $candidate.StartsWith($payload + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw "Desktop instance root is inside the installation replacement boundary: $directory"
    }
  }
}
function Resolve-DataRoot([string]$root) {
  if ($root -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)') { throw 'Desktop data root must be absolute' }
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw 'Desktop data root must be an existing directory' }
  $canonical = Resolve-BoundaryPath $root
  $app = Resolve-BoundaryPath $AppDir
  if ($canonical.Equals($app, [StringComparison]::OrdinalIgnoreCase) -or
      $canonical.StartsWith($app + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Desktop data root must be outside the installation'
  }
  return $canonical
}
function Get-ExternalDataBinding([string]$root) {
  $sidType = [Security.Principal.SecurityIdentifier]
  $acl = ([IO.DirectoryInfo]$root).GetAccessControl([Security.AccessControl.AccessControlSections]'Owner, Access')
  $owner = $acl.GetOwner($sidType).Value
  if ($owner -ne 'S-1-5-32-544') { return @{ Owner = $owner; Sid = $owner } }
  # A group owner only identifies the binding when the ACL grants one account private access.
  $rules = $acl.GetAccessRules($true, $true, $sidType)
  $attributes = [Security.AccessControl.FileSystemRights]::ReadAttributes
  $accountRules = @($rules | Where-Object {
    $_.IdentityReference.Value -notin @('S-1-5-18', $owner) -and
    -not ($_.AccessControlType -eq 'Allow' -and $_.FileSystemRights -eq $attributes -and $_.InheritanceFlags -eq 'None')
  })
  $accounts = @($accountRules | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique)
  $full = [Security.AccessControl.FileSystemRights]::FullControl
  $children = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
  if ($accounts.Count -ne 1 -or
      @($rules | Where-Object { $_.AccessControlType -ne 'Allow' }).Count -gt 0 -or
      @($accountRules | Where-Object {
        ($_.FileSystemRights -band $full) -eq $full -and $_.InheritanceFlags -eq $children -and $_.PropagationFlags -eq 'None'
      }).Count -eq 0) {
    throw 'Administrators-owned desktop data root must grant private access to the attached account'
  }
  return @{ Owner = $owner; Sid = $accounts[0] }
}
function Get-DataRootKey([string]$root) {
  # Keep the canonical path round-trip independent of the console code page.
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($root))
}
if ($InspectExternalRoot -or $ValidateExternalOwner) {
  $actualRoot = Resolve-DataRoot $DataRoot
  $actual = Get-ExternalDataBinding $actualRoot
  if ($InspectExternalRoot) {
    Get-DataRootKey $actualRoot
    $actual.Owner
    $actual.Sid
    exit 0
  }
  # Compare the original user's view with the elevated Setup's view. A
  # per-user drive mapping may resolve the same input to a different root.
  $originalSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ((Get-DataRootKey $actualRoot) -cne $ExpectedExternalRootKey -or $actual.Owner -ne $ExpectedExternalOwner -or
      $actual.Sid -ne $ExpectedExternalBindingSid -or $actual.Sid -ne $originalSid) {
    throw 'The external desktop data root must resolve to the same directory assigned to the Windows account that started Setup'
  }
  exit 0
}
function Assert-Identity($identity) {
  if ($identity -isnot [pscustomobject] -or -not $identity.CAT_CAFE_DESKTOP_INSTANCE_ROOT -or
      -not [IO.Path]::IsPathRooted($identity.CAT_CAFE_DESKTOP_INSTANCE_ROOT)) { throw 'Invalid instance root' }
  Assert-DataBoundary $identity.CAT_CAFE_DESKTOP_INSTANCE_ROOT
  $ports = @($identity.FRONTEND_PORT, $identity.API_SERVER_PORT, $identity.REDIS_PORT)
  foreach ($text in $ports) {
    if ($text -notmatch '^\d+$') { throw 'Invalid isolated port' }
    $value = [int]$text
    if ($value -lt 1024 -or $value -gt 65535 -or $value -in @(3001,3002,3003,3004,6399)) { throw 'Unsafe isolated port' }
  }
  if (@($ports | ForEach-Object { [int]$_ } | Select-Object -Unique).Count -ne 3) { throw 'Ports must be distinct' }
}
$marker = Join-Path $AppDir 'desktop-instance.json'
$legacy = Join-Path $AppDir 'desktop-dist\desktop-instance.json'
$saved = $null
$body = $null
$existing = if (Test-Path -LiteralPath $marker) { $marker } elseif (Test-Path -LiteralPath $legacy) { $legacy } else { $null }
$dataMarker = Join-Path $AppDir 'desktop-data-root.json'
$hasDataMarker = Test-Path -LiteralPath $dataMarker
$installDataDirectory = Join-Path $AppDir 'user-state'
if (($hasDataMarker -or $DataRoot) -and ($existing -or $InstanceRoot)) {
  throw 'Choose either isolated instance or persistent data root'
}
if ($hasDataMarker) {
  $savedData = [IO.File]::ReadAllText($dataMarker, [Text.Encoding]::UTF8) | ConvertFrom-Json
  if ($savedData.mode -eq 'install') {
    if ($savedData.PSObject.Properties['dataRoot'] -or $savedData.PSObject.Properties['ownerSid']) {
      throw 'Conflicting desktop data root marker'
    }
    if ($DataRoot) { throw 'Explicit desktop data root conflicts with existing installation' }
    if (-not (Test-Path -LiteralPath $installDataDirectory -PathType Container) -or
        (Resolve-BoundaryPath $installDataDirectory) -ne (Join-Path (Resolve-BoundaryPath $AppDir) 'user-state')) {
      throw 'The installation data directory is missing or redirected'
    }
  } else {
    if ($savedData.dataRoot -isnot [string]) { throw 'Invalid desktop data root marker' }
    if ($savedData.PSObject.Properties['mode'] -and $savedData.mode -cne 'external') { throw 'Invalid desktop data root mode' }
    if ($savedData.PSObject.Properties['ownerSid'] -and
        ($savedData.ownerSid -isnot [string] -or $savedData.ownerSid -notmatch '^S-1-\d+(?:-\d+)+$' -or
          $savedData.ownerSid.StartsWith('S-1-5-32-'))) {
      throw 'Invalid external desktop data owner'
    }
    $savedDataRoot = Resolve-DataRoot $savedData.dataRoot
  }
}
if ($DataRoot) {
  $requestedDataRoot = Resolve-DataRoot $DataRoot
  if ($savedDataRoot -and $requestedDataRoot -ne $savedDataRoot) {
    throw 'Explicit desktop data root conflicts with existing installation'
  }
  $binding = Get-ExternalDataBinding $requestedDataRoot
  if ($ExpectedExternalOwner -and
      ((Get-DataRootKey $requestedDataRoot) -cne $ExpectedExternalRootKey -or
        $binding.Owner -ne $ExpectedExternalOwner -or $binding.Sid -ne $ExpectedExternalBindingSid)) {
    throw 'The external desktop data root changed after the owner check'
  }
  if ($savedData.ownerSid -and $savedData.ownerSid -ne $binding.Sid) {
    throw 'The external desktop data root owner has changed'
  }
}
if ($existing) {
  $body = [IO.File]::ReadAllText($existing, [Text.Encoding]::UTF8)
  $saved = $body | ConvertFrom-Json
  Assert-Identity $saved
}
if ($InstanceRoot) {
  $requested = [pscustomobject]@{
    CAT_CAFE_DESKTOP_INSTANCE_ROOT = [IO.Path]::GetFullPath($InstanceRoot)
    FRONTEND_PORT = $FrontendPort
    API_SERVER_PORT = $ApiPort
    REDIS_PORT = $RedisPort
  }
  if (-not [IO.Path]::IsPathRooted($InstanceRoot)) { throw 'InstanceRoot must be absolute' }
  Assert-Identity $requested
  if ($saved) {
    foreach ($key in @('CAT_CAFE_DESKTOP_INSTANCE_ROOT','FRONTEND_PORT','API_SERVER_PORT','REDIS_PORT')) {
      if ($requested.$key -ne $saved.$key) { throw 'Explicit instance settings conflict with existing installation' }
    }
  } else { $body = $requested | ConvertTo-Json -Compress }
} elseif ($FrontendPort -or $ApiPort -or $RedisPort) { throw 'InstanceRoot is required with isolated ports' }

function Write-DefaultClientHomes([string]$root) {
  if (-not $root) { return }
  $target = Join-Path $root 'client-homes.json'
  if (Test-Path -LiteralPath $target) { return }
  $profile = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
  $candidates = [ordered]@{
    claude = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $profile '.claude' }
    codex = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $profile '.codex' }
    dsh = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $profile '.dsh' }
    kimi = if ($env:KIMI_CODE_HOME) { $env:KIMI_CODE_HOME } else { Join-Path $profile '.kimi-code' }
    pi = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $profile '.pi/agent' }
    npmCache = if ($env:npm_config_cache) { $env:npm_config_cache } else { Join-Path $env:LOCALAPPDATA 'npm-cache' }
  }
  $homes = [ordered]@{}
  foreach ($entry in $candidates.GetEnumerator()) {
    if ($entry.Value -and (Test-Path -LiteralPath $entry.Value -PathType Container)) {
      $homes[$entry.Key] = [IO.Path]::GetFullPath($entry.Value)
    }
  }
  if ($homes.Count -eq 0) { return }
  [IO.Directory]::CreateDirectory($root) | Out-Null
  $temporary = "$target.$PID.tmp"
  try {
    [IO.File]::WriteAllText($temporary, ($homes | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $target
  } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary } }
}

Write-DefaultClientHomes $InstanceRoot
# A legacy marker is rebound only when the owner explicitly attaches the same root.
$replaceLegacyMarker = $DataRoot -and $hasDataMarker -and -not $savedData.ownerSid
if ($DataRoot -and (-not $hasDataMarker -or $replaceLegacyMarker)) {
  $marker = $dataMarker
  $body = @{ dataRoot = $requestedDataRoot; ownerSid = $binding.Sid } | ConvertTo-Json -Compress
} elseif (-not ($hasDataMarker -or $existing -or $InstanceRoot -or $ExistingInstallation) -and
          -not (Test-Path -LiteralPath (Join-Path $AppDir 'desktop-dist\Clowder AI.exe') -PathType Leaf)) {
  if (Test-Path -LiteralPath $installDataDirectory) { throw 'The installation data directory already exists without a marker' }
  [IO.Directory]::CreateDirectory($AppDir) | Out-Null
  # Setup runs elevated. Each account can create a private profile on first
  # launch, including when another administrator authorized the installation.
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @('S-1-5-18', 'S-1-5-32-544', 'S-1-3-0')) {
    $propagation = if ($sid -eq 'S-1-3-0') { 'InheritOnly' } else { 'None' }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit,ObjectInherit', $propagation, 'Allow'))
  }
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new('S-1-5-11'), 'ReadAndExecute,CreateDirectories', 'Allow'))
  [IO.Directory]::CreateDirectory($installDataDirectory, $acl) | Out-Null
  $marker = $dataMarker
  $body = @{ mode = 'install' } | ConvertTo-Json -Compress
}
if (-not $body -or ((Test-Path -LiteralPath $marker) -and -not $replaceLegacyMarker)) { exit 0 }
# Keep this install-owned record outside the payload replacement boundary.
# A failed extraction can be retried without losing the original instance.
[IO.Directory]::CreateDirectory($AppDir) | Out-Null
$temporary = "$marker.$PID.tmp"
try {
  [IO.File]::WriteAllText($temporary, $body, [Text.UTF8Encoding]::new($false))
  if ($replaceLegacyMarker) { [IO.File]::Replace($temporary, $marker, [NullString]::Value) }
  else { Move-Item -LiteralPath $temporary -Destination $marker }
} finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary } }
