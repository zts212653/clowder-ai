import { spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const windowsShell = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

// Windows PowerShell 5.1 exposes the atomic DirectorySecurity overload on .NET Framework.
const privateDirectory = `
function Require-PrivateDirectory([string]$root, [bool]$create) {
$ErrorActionPreference = 'Stop'
$sidType = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($create -and -not [IO.Directory]::Exists($root)) {
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($user)
  $security.SetAccessRuleProtection($true, $false)
  $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  [void][IO.Directory]::CreateDirectory($root, $security)
}
if (([IO.File]::GetAttributes($root) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'archive root is a reparse point' }
$acl = [IO.Directory]::GetAccessControl($root)
if ($acl.GetOwner($sidType).Value -ne $user.Value) { throw 'archive root owner mismatch' }
$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
if ($null -eq $descriptor.DiscretionaryAcl) { throw 'archive root has an untrusted ACL' }
foreach ($ace in $descriptor.DiscretionaryAcl) {
  if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback -or
      $ace.AceQualifier -notin @('AccessAllowed','AccessDenied') -or
      ($ace.AceQualifier -eq 'AccessAllowed' -and $ace.SecurityIdentifier.Value -notin $trusted)) {
    throw 'archive root grants untrusted access'
  }
}
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$privateInheritance = $acl.GetAccessRules($true,$true,$sidType) | Where-Object {
  $_.IdentityReference.Value -eq $user.Value -and $_.AccessControlType -eq 'Allow' -and
  ($_.InheritanceFlags -band $inherit) -eq $inherit -and $_.PropagationFlags -eq 'None' -and
  ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl
}
if (-not $privateInheritance) { throw 'archive root lacks private inheritable permissions' }
}
`;

export function requirePrivateArchiveRoot(root, create = false) {
  if (process.platform === 'win32') {
    const script = `[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
${privateDirectory}
try { Require-PrivateDirectory ([Console]::In.ReadToEnd()) ${create ? '$true' : '$false'} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    const result = spawnSync(windowsShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      input: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    if (result.status !== 0) throw new Error(result.stderr?.trim() || 'archive root ACL verification unavailable');
  } else {
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    if (lstatSync(root).uid !== process.getuid()) throw new Error('archive root owner mismatch');
  }
  if (realpathSync(root) !== root) throw new Error('archive root is a symlink');
  if (create && process.platform !== 'win32') chmodSync(root, 0o700);
}

export function windowsRestoreCommand(repo, path, head, archivePath, branch) {
  // The receipt survives removal of the worktree that supplied the finish tool.
  const subject = Buffer.from(JSON.stringify({ repo, path, head, archivePath, branch })).toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME,'Modules')
$subject = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${subject}')) | ConvertFrom-Json
${privateDirectory}
$archive = $subject.archivePath
Require-PrivateDirectory ([IO.Path]::GetDirectoryName($archive)) $false
if (([IO.File]::GetAttributes($archive) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'release archive is a reparse point' }
$root = $subject.path
if ([IO.Directory]::Exists($root) -or [IO.File]::Exists($root)) { throw 'Restore destination already exists' }
Require-PrivateDirectory $root $true
$attached = $false
if ($subject.branch) {
  $ref = "refs/heads/$($subject.branch)"
  $tip = git -C $subject.repo show-ref --verify --hash $ref 2>$null
  if ($LASTEXITCODE -ne 0 -or $tip -ne $subject.head) {
    [Console]::Error.WriteLine('Original branch no longer points at the archived commit.')
  } else {
    git -C $subject.repo worktree add --quiet --no-checkout --no-guess-remote -- $root $subject.branch
    $attached = $LASTEXITCODE -eq 0
  }
}
if (-not $attached) {
  git -C $subject.repo worktree add --detach --no-checkout -- $root $subject.head
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
$meta = git -C $root rev-parse --absolute-git-dir
if ($LASTEXITCODE) { exit $LASTEXITCODE }
[IO.File]::Copy([IO.Path]::Combine($archive,'git-metadata','config.worktree'),[IO.Path]::Combine($meta,'config.worktree'),$true)
$sparse = [IO.Path]::Combine($archive,'git-metadata','info','sparse-checkout')
if ([IO.File]::Exists($sparse)) {
  [void][IO.Directory]::CreateDirectory([IO.Path]::Combine($meta,'info'))
  [IO.File]::Copy($sparse,[IO.Path]::Combine($meta,'info','sparse-checkout'),$true)
}
# Only the archived commit may populate files, even if the branch tip changes.
git -C $root read-tree -mu $subject.head
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& ([IO.Path]::Combine($env:SystemRoot,'System32','robocopy.exe')) ([IO.Path]::Combine($archive,'files')) $root /E /SL /SJ /COPY:DAT /DCOPY:DAT /R:0 /W:0 /NFL /NDL /NJH /NJS
$copyExit = $LASTEXITCODE
if ($copyExit -ge 8) {
  [Console]::Error.WriteLine("Restore file copy did not finish (robocopy exit $copyExit). The linked checkout and any new files remain at: $root")
  [Console]::Error.WriteLine("After releasing the file lock, verify this path and HEAD $($subject.head) in the worktree list for $($subject.repo). Use git worktree move to keep it at a new path on the same volume, then run this receipt again. Keep the moved checkout and the archive: $archive")
  exit $copyExit
}
if ($subject.branch) {
  $actualRef = git -C $root symbolic-ref --quiet HEAD
  $actualHead = git -C $root rev-parse --verify --quiet HEAD
  if ($LASTEXITCODE -eq 0 -and $actualRef -ceq $ref -and $actualHead -eq $subject.head) { exit 0 }
  git -C $root update-ref --no-deref HEAD $subject.head
  if ($LASTEXITCODE) {
    [Console]::Error.WriteLine('Could not detach the restored checkout. Keep it and the archive. Verify HEAD with the branch owner before finishing.')
    exit $LASTEXITCODE
  }
  [Console]::Error.WriteLine('Restored checkout remains detached. Keep it and the archive. Coordinate with the branch owner, or publish a new branch from the restored commit before finishing.')
}
exit 0`;
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}
