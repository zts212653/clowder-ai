import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { windowsPowerShellEnv, windowsPowerShellPath } from '../../../../../config/win32-fs-security.js';
import { powershellArgs } from '../../../../../utils/windows-job-native.js';
import { WINDOWS_VOLUME_IDENTITY_SCRIPT } from '../../../../cats/services/agents/providers/acp/bootstrap/acp-bootstrap-windows-volume.js';

const inspect = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
$parentOwners = $trusted + @('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$aclCache = @{}
$profileReader = $null

function Get-ProfileReader {
  if ($null -eq $script:profileReader) {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class ClaudeLocalProfileReader {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool LookupAccountName(string server, string name, byte[] sid, ref uint sidLen,
    System.Text.StringBuilder domain, ref uint domainLen, out int use);
  public static string GetSid() {
    string machine = Environment.MachineName, name = machine + @"\CodexSandboxUsers";
    var domain = new System.Text.StringBuilder(256);
    var sid = new byte[68];
    uint sidLen = (uint)sid.Length, domainLen = (uint)domain.Capacity;
    int use;
    return LookupAccountName(null, name, sid, ref sidLen, domain, ref domainLen, out use) && use == 4 &&
      String.Equals(domain.ToString(), machine, StringComparison.OrdinalIgnoreCase)
      ? new SecurityIdentifier(sid, 0).Value : "";
  }
}
'@
    $script:profileReader = [ClaudeLocalProfileReader]::GetSid()
  }
  $script:profileReader
}
function Get-AclMetadata([string] $path, [bool] $directory, [bool] $optional = $false) {
  if ($aclCache.ContainsKey($path)) { return $aclCache[$path] }
  try {
    $attributes = [IO.File]::GetAttributes($path)
  } catch {
    $cause = $_.Exception.GetBaseException()
    if ($optional -and ($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException])) { return }
    throw
  }
  if (($attributes -band 0x400) -or ([bool]($attributes -band 0x10) -ne $directory)) { throw 'Path kind' }
  $acl = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw 'Null DACL' }
  $outside = 0L
  $entries = @()
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
        $ace.AceQualifier -notin @('AccessAllowed', 'AccessDenied')) { throw 'ACL entry' }
    $sid = $ace.SecurityIdentifier.Value
    if ($ace.AceQualifier -ne 'AccessAllowed' -or $sid -in $trusted) { continue }
    $rights = ([long]$ace.AccessMask) -band 4294967295L
    if ($rights -band 0x10000000) { $rights = $rights -bor 0x1F01FF }
    if ($rights -band 0x80000000L) { $rights = $rights -bor 0x120089 }
    if ($rights -band 0x40000000) { $rights = $rights -bor 0x120116 }
    if ($rights -band 0x20000000) { $rights = $rights -bor 0x1200A0 }
    $flags = [int]$ace.AceFlags
    if ($sid -eq 'S-1-3-0' -and ($flags -band 8)) { continue }
    if (-not ($flags -band 8)) { $outside = $outside -bor $rights }
    $entries += @{ sid = $sid; rights = $rights -band 0x0FFFFFFF; flags = $flags }
  }
  $entry = @{ owner = $raw.Owner.Value; outside = $outside; entries = $entries }
  $aclCache[$path] = $entry
  $entry
}
function Assert-VolumeRoot([string] $path) {
  if (-not ('AcpVolumeIdentity' -as [type])) {
    ${WINDOWS_VOLUME_IDENTITY_SCRIPT}
  }
  if (-not [AcpVolumeIdentity]::IsRoot($path)) { throw 'Volume root' }
}
function Get-ParentMetadata([string] $path, [bool] $workspace = $false) {
  $dir = [IO.DirectoryInfo]::new($path).Parent
  if ($null -eq $dir) { return }
  [void](Get-ParentMetadata $dir.FullName $workspace)
  $entry = Get-AclMetadata $dir.FullName $true
  if ($entry.owner -notin $parentOwners -or ($entry.outside -band 0xC0000)) { throw 'Ancestor ACL' }
  if (($entry.outside -band 0x40) -or ($null -ne $dir.Parent -and ($entry.outside -band 0x10000))) {
    if (-not $workspace -or -not $request.allowLocalReader) { throw 'Ancestor replacement' }
    $script:needsLock = $true
  }
  if ($null -eq $dir.Parent -and ($entry.outside -band 0x10000)) { Assert-VolumeRoot $dir.FullName }
  $entry
}
function Assert-ProfileAcl($entry, [bool] $allowExplicitGroup) {
  if ($entry.owner -notin $trusted) { throw 'Profile owner' }
  foreach ($rule in $entry.entries) {
    $inheritanceOk = if ($allowExplicitGroup) { ($rule.flags -band 3) -eq 3 } else { $rule.flags -band 16 }
    if (($rule.rights -band (-bnot 0x1200A9)) -or ($rule.flags -band 12) -or
        (-not $request.allowLocalReader) -or ($rule.sid -ne (Get-ProfileReader)) -or
        -not $inheritanceOk) {
      throw 'Profile private ACL'
    }
  }
}
try {
  [void](Get-ParentMetadata $request.profile)
  Assert-ProfileAcl (Get-AclMetadata $request.profile $true) $true
  foreach ($path in $request.profileFiles) {
    [void](Get-ParentMetadata $path)
    $entry = Get-AclMetadata $path $false $true
    if ($null -ne $entry) { Assert-ProfileAcl $entry $false }
  }
} catch {
  [Console]::Out.Write('profile_not_private')
  exit
}
try {
  # Inspect project/local candidates in cwd and its Git root. The user home
  # above a non-repository cwd is not a project settings directory.
  $working = [IO.DirectoryInfo]::new($request.cwd)
  $scopes = @($working)
  $repo = $working
  while ($null -ne $repo) {
    $git = [IO.Path]::Combine($repo.FullName, '.git')
    if ([IO.Directory]::Exists($git) -or [IO.File]::Exists($git)) {
      if ($repo.FullName -ne $working.FullName) { $scopes += $repo }
      break
    }
    $repo = $repo.Parent
  }
  $hasSettings = $false
  $writable = $false
  $script:needsLock = $false
  foreach ($workspace in $scopes) {
    $parent = Get-ParentMetadata $workspace.FullName $true
    $entry = Get-AclMetadata $workspace.FullName $true
    if ($entry.owner -notin $parentOwners -or ($entry.outside -band 0xC0000)) { throw 'Workspace ACL' }
    if ($null -ne $parent -and ($entry.outside -band 0x10000) -and ($parent.outside -band 4)) {
      if (-not $request.allowLocalReader) { throw 'Workspace replacement' }
      $script:needsLock = $true
    }
    $configuration = [IO.Path]::Combine($workspace.FullName, '.claude')
    $dir = Get-AclMetadata $configuration $true $true
    if ($entry.outside -band 0xD0156) { $writable = $true }
    if ($null -ne $dir) {
      if ($dir.owner -notin $trusted -or ($dir.outside -band 0xD0156)) { $writable = $true }
      foreach ($file in @('settings.json', 'settings.local.json')) {
        $settings = Get-AclMetadata ([IO.Path]::Combine($configuration, $file)) $false $true
        if ($null -ne $settings) {
          $hasSettings = $true
          if ($settings.owner -notin $trusted -or ($settings.outside -band 0xD0116) -or
              ($entry.outside -band 0xD0156)) { $writable = $true }
        }
      }
    }
  }
  if (($writable -or $needsLock) -and $hasSettings) { throw 'Workspace settings' }
  if ($needsLock) { Assert-VolumeRoot $working.Root.FullName; [Console]::Out.Write('user_locked') }
  elseif ($writable) { [Console]::Out.Write('user') } else { [Console]::Out.Write('user,project,local') }
} catch {
  [Console]::Out.Write('workspace_unsafe')
}
`;

async function inspectPosixWorkspaceSettings(
  profile: string,
  profileFiles: readonly string[],
  cwd: string,
): Promise<'user' | 'user,project,local' | 'profile_not_private' | 'workspace_unsafe'> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const checkAncestors = async (target: string): Promise<boolean> => {
    let dir = dirname(target);
    const seen = new Set<string>();
    while (dir && !seen.has(dir)) {
      seen.add(dir);
      const info = await lstat(dir).catch(() => undefined);
      if (!info || info.isSymbolicLink()) return false;
      if (uid !== undefined && info.uid !== 0 && info.uid !== uid) return false;
      if ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) {
        return false;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return true;
  };
  const isPrivateEntry = async (target: string, directory: boolean, optional: boolean): Promise<boolean> => {
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (optional && error.code === 'ENOENT') return null;
      return undefined;
    });
    if (info === null) return true;
    if (!info || (directory ? !info.isDirectory() : !info.isFile())) return false;
    if (uid !== undefined && info.uid !== uid) return false;
    if ((info.mode & 0o077) !== 0) return false;
    return (await realpath(target)) === target;
  };
  if (!(await checkAncestors(profile)) || !(await isPrivateEntry(profile, true, false))) {
    return 'profile_not_private';
  }
  for (const file of profileFiles) {
    if (!(await checkAncestors(file)) || !(await isPrivateEntry(file, false, true))) {
      return 'profile_not_private';
    }
  }
  try {
    const scopes = [cwd];
    let cursor = cwd;
    while (cursor) {
      if (existsSync(join(cursor, '.git'))) {
        if (cursor !== cwd) scopes.push(cursor);
        break;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    let hasSettings = false;
    let writable = false;
    for (const scope of scopes) {
      if (!(await checkAncestors(scope))) return 'workspace_unsafe';
      const entry = await lstat(scope);
      if (!entry.isDirectory() || entry.isSymbolicLink()) return 'workspace_unsafe';
      if (uid !== undefined && entry.uid !== 0 && entry.uid !== uid) return 'workspace_unsafe';
      if ((entry.mode & 0o022) !== 0) writable = true;
      const claudeDir = join(scope, '.claude');
      const dirInfo = await lstat(claudeDir).catch(() => undefined);
      if (dirInfo) {
        if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return 'workspace_unsafe';
        if ((uid !== undefined && dirInfo.uid !== 0 && dirInfo.uid !== uid) || (dirInfo.mode & 0o022) !== 0) {
          writable = true;
        }
        for (const name of ['settings.json', 'settings.local.json']) {
          const settingsInfo = await lstat(join(claudeDir, name)).catch(() => undefined);
          if (settingsInfo) {
            if (!settingsInfo.isFile()) return 'workspace_unsafe';
            hasSettings = true;
            if (
              (uid !== undefined && settingsInfo.uid !== 0 && settingsInfo.uid !== uid) ||
              (settingsInfo.mode & 0o022) !== 0
            ) {
              writable = true;
            }
          }
        }
      }
    }
    if (writable && hasSettings) return 'workspace_unsafe';
    return writable ? 'user' : 'user,project,local';
  } catch {
    return 'workspace_unsafe';
  }
}

/** Metadata only. This policy is confined to the pinned native Claude profile lease. */
export async function claudeNativeWorkspaceSettings(
  profile: string,
  cwd: string,
  allowLocalReader: boolean,
  signal?: AbortSignal,
) {
  const profileFiles = [
    join(profile, 'settings.json'),
    join(profile, '.credentials.json'),
    join(profile, '.claude.json'),
    join(homedir(), '.claude.json'),
  ];
  if (process.platform !== 'win32') {
    signal?.throwIfAborted();
    return inspectPosixWorkspaceSettings(profile, profileFiles, cwd);
  }
  const policy = await new Promise<string>((resolve) => {
    const child = execFile(
      windowsPowerShellPath(),
      powershellArgs(inspect),
      { env: windowsPowerShellEnv(), encoding: 'utf8', timeout: 10_000, maxBuffer: 8192, windowsHide: true, signal },
      (error, stdout) => {
        if (!error) return resolve(stdout.trim());
        const timedOut = error.killed && error.signal === 'SIGTERM' && error.code === null;
        resolve(timedOut ? 'profile_acl_probe_timeout' : 'profile_acl_probe_failed');
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ profile, profileFiles, cwd, allowLocalReader }));
  });
  signal?.throwIfAborted();
  if (policy === 'workspace_unsafe' || policy === 'profile_not_private' || policy === 'profile_acl_probe_timeout')
    return policy;
  if (policy !== 'user' && policy !== 'user_locked' && policy !== 'user,project,local')
    return 'profile_acl_probe_failed';
  try {
    const files = await Promise.all(
      profileFiles.map((file) =>
        lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        }),
      ),
    );
    if (files.some((file) => file && file.nlink !== 1)) return 'profile_not_private';
  } catch {
    return 'profile_not_private';
  }
  return policy;
}
