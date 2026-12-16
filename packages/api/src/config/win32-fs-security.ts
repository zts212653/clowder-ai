import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { powershellArgs } from '../utils/windows-job-native.js';

const SECURITY_TOOL_TIMEOUT_MS = 10_000;
/**
 * Security reads are cached briefly so one launch cannot spawn a fresh PowerShell/whoami per check.
 * Entries are keyed by the normalized path AND the file identity (dev/ino/mtime); a changed
 * directory misses the cache, and errors are never cached.
 */
const SECURITY_CACHE_TTL_MS = 60_000;
const SID_SYSTEM = 'S-1-5-18';
const SID_ADMINISTRATORS = 'S-1-5-32-544';
const SID_CREATOR_OWNER = 'S-1-3-0';
const SID_PATTERN = /^S-\d+(?:-\d+)+$/;
const SHA256_HEX = /^[a-f0-9]{64}$/i;

export interface Win32DirectoryAclSnapshot {
  readonly currentUserSid: string;
  readonly ownerSid: string;
  readonly allowSids: readonly string[];
}

let cachedCurrentUserSid: string | undefined;
let pendingCurrentUserSid: Promise<string | null> | undefined;
const cachedLocalGroupSids = new Map<string, string>();

interface TimedValue<T> {
  readonly expiresAt: number;
  readonly signature: string;
  readonly value: T;
}

/** Per-path single-flight and short-TTL caches for the non-blocking Windows security APIs. */
const pendingAclInspection = new Map<string, Promise<Win32DirectoryAclSnapshot | null>>();
const cachedAclResults = new Map<string, TimedValue<boolean>>();
const pendingCreation = new Map<string, Promise<void>>();
const cachedCreations = new Map<string, TimedValue<true>>();
const pendingHardening = new Map<string, Promise<void>>();
const cachedHardening = new Map<string, TimedValue<true>>();
/**
 * Owner identity proven when this process created the directory (or already verified it with
 * PowerShell). `icacls /save` intentionally omits the owner, so a fast DACL read only becomes a
 * complete private-ACL verdict when the owner is already known for this exact stat identity.
 */
const cachedOwners = new Map<string, TimedValue<string>>();

function securityCacheKey(path: string): string {
  return normalizeWin32Path(path);
}

/** `dev/ino/mtime/ctime` identity; ACL/owner changes update ctime and invalidate cached facts. */
async function pathSignature(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return undefined;
  }
}

function fresh<T>(entry: TimedValue<T> | undefined, signature: string): entry is TimedValue<T> {
  return entry !== undefined && entry.signature === signature && entry.expiresAt > Date.now();
}

function timed<T>(signature: string, value: T): TimedValue<T> {
  return { expiresAt: Date.now() + SECURITY_CACHE_TTL_MS, signature, value };
}

function execFileText(
  file: string,
  args: readonly string[],
  options: {
    readonly timeout?: number;
    readonly maxBuffer?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolveResult) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: options.timeout ?? SECURITY_TOOL_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: options.maxBuffer ?? 64 * 1024,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (error, stdout) => resolveResult({ ok: !error, stdout: typeof stdout === 'string' ? stdout : '' }),
    );
  });
}

/**
 * Escape a PowerShell single-quoted string literal across all five Windows PowerShell 5.1
 * single-quote delimiters: ASCII `'` (U+0027) and Unicode curly single quotes
 * `‘` (U+2018), `’` (U+2019), `‚` (U+201A), and `‛` (U+201B).
 */
export function escapePowerShellSingleQuotedLiteral(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
}

function normalizeWin32Path(path: string): string {
  return resolve(path).replaceAll('/', '\\').toLowerCase();
}

/**
 * Expand Windows 8.3 short path segments (such as `RUNNER~1` -> `runneradmin`) to match
 * the long NTFS volume-relative paths returned by `fsutil hardlink list` and `FindFirstFileNameW`.
 */
export function canonicalWin32Path(path: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path);
}

export function windowsPowerShellPath(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Strip inherited PSModulePath when invoking Windows PowerShell 5.1 so a parent
 * PowerShell 7 (`pwsh`) shell (such as GitHub Actions windows-latest) cannot
 * poison .NET Framework 4.8 module loading.
 */
export function windowsPowerShellEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'));
}

function getCurrentWin32UserSid(): string | null {
  if (cachedCurrentUserSid) return cachedCurrentUserSid;
  const whoami = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    timeout: SECURITY_TOOL_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 16 * 1024,
  });
  if (!whoami.error && whoami.status === 0 && typeof whoami.stdout === 'string') {
    const match = whoami.stdout.match(/"(S-\d+(?:-\d+)+)"/);
    if (match?.[1]) {
      cachedCurrentUserSid = match[1];
      return cachedCurrentUserSid;
    }
  }
  const ps = spawnSync(
    windowsPowerShellPath(),
    powershellArgs(
      "$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    ),
    {
      encoding: 'utf8',
      timeout: SECURITY_TOOL_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 16 * 1024,
      env: windowsPowerShellEnv(),
    },
  );
  if (!ps.error && ps.status === 0 && typeof ps.stdout === 'string') {
    const sid = ps.stdout.replace(/^\uFEFF/, '').trim();
    if (SID_PATTERN.test(sid)) {
      cachedCurrentUserSid = sid;
      return cachedCurrentUserSid;
    }
  }
  return null;
}

/**
 * Non-blocking counterpart of `getCurrentWin32UserSid`. The resolved SID is cached for the
 * process, and concurrent cold callers share one `whoami`/PowerShell probe. A failed probe is
 * not cached, so a later call can retry without pinning a wrong identity.
 */
export function currentWindowsSidAsync(): Promise<string | null> {
  if (cachedCurrentUserSid) return Promise.resolve(cachedCurrentUserSid);
  pendingCurrentUserSid ??= (async () => {
    const whoami = await execFileText('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { maxBuffer: 16 * 1024 });
    if (whoami.ok) {
      const match = whoami.stdout.match(/"(S-\d+(?:-\d+)+)"/);
      if (match?.[1]) {
        cachedCurrentUserSid = match[1];
        return cachedCurrentUserSid;
      }
    }
    const ps = await execFileText(
      windowsPowerShellPath(),
      powershellArgs(
        "$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
      ),
      { maxBuffer: 16 * 1024, env: windowsPowerShellEnv() },
    );
    if (ps.ok) {
      const sid = ps.stdout.replace(/^\uFEFF/, '').trim();
      if (SID_PATTERN.test(sid)) {
        cachedCurrentUserSid = sid;
        return cachedCurrentUserSid;
      }
    }
    return null;
  })().finally(() => {
    pendingCurrentUserSid = undefined;
  });
  return pendingCurrentUserSid;
}

/** Resolve a machine-local group SID once so ACL checks can compare SIDs, not names. */
export async function getWin32LocalGroupSid(name: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  if (!/^[\w.-](?:[\w. -]{0,126}[\w.-])?$/.test(name)) return null;
  const cacheKey = name.toLowerCase();
  const cached = cachedLocalGroupSids.get(cacheKey);
  if (cached) return cached;
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
using System.Text;
public static class ClowderLocalGroupLookup {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  public static extern bool LookupAccountName(
    string systemName, string accountName, byte[] sid, ref uint sidSize,
    StringBuilder domain, ref uint domainSize, out int use);
}
"@
$machine = [Environment]::MachineName
$name = ${escapePowerShellSingleQuotedLiteral(name)}
$sid = [byte[]]::new(68)
$domain = [Text.StringBuilder]::new(256)
$sidSize = [uint32]$sid.Length
$domainSize = [uint32]$domain.Capacity
$use = 0
$found = [ClowderLocalGroupLookup]::LookupAccountName(
  $null, "$machine\$name", $sid, [ref]$sidSize, $domain, [ref]$domainSize, [ref]$use)
# SidTypeAlias identifies local groups. Machine qualification excludes domain groups and similarly named users.
if ($found -and $use -eq 4 -and $domain.ToString() -eq $machine) {
  [Console]::Out.Write([Security.Principal.SecurityIdentifier]::new($sid, 0).Value)
}
`;
  const sid = await new Promise<string | null>((resolve) => {
    execFile(
      windowsPowerShellPath(),
      powershellArgs(script),
      { encoding: 'utf8', timeout: SECURITY_TOOL_TIMEOUT_MS, windowsHide: true, env: windowsPowerShellEnv(), signal },
      (error, stdout) => resolve(error ? null : stdout.trim()),
    );
  });
  signal?.throwIfAborted();
  // LocalAccounts queries the local SAM, which also contains built-in groups.
  if (!sid || !/^S-1-5-21-(?:\d+-){3}\d+$/.test(sid)) return null;
  cachedLocalGroupSids.set(cacheKey, sid);
  return sid;
}

/**
 * Pure ACL evaluator: a private Windows directory must be owned by the current user,
 * SYSTEM, or Administrators, and must NOT grant Allow access to any other principal
 * (such as Everyone S-1-1-0, Authenticated Users S-1-5-11, Users S-1-5-32-545, or another user).
 */
export function isWin32AclSnapshotPrivate(snapshot: Win32DirectoryAclSnapshot | null): boolean {
  if (!snapshot) return false;
  if (!SID_PATTERN.test(snapshot.currentUserSid) || !SID_PATTERN.test(snapshot.ownerSid)) return false;
  const allowedOwners = new Set([snapshot.currentUserSid, SID_SYSTEM, SID_ADMINISTRATORS]);
  if (!allowedOwners.has(snapshot.ownerSid)) return false;
  const allowedPrincipals = new Set([snapshot.currentUserSid, SID_SYSTEM, SID_ADMINISTRATORS, SID_CREATOR_OWNER]);
  for (const sid of snapshot.allowSids) {
    if (!SID_PATTERN.test(sid) || !allowedPrincipals.has(sid)) return false;
  }
  return true;
}

/** SDDL aliases emitted by `icacls /save`; every unknown alias is ambiguous and falls back. */
const SDDL_TRUSTEE_SIDS = new Map<string, string>([
  ['SY', SID_SYSTEM],
  ['BA', SID_ADMINISTRATORS],
  ['CO', SID_CREATOR_OWNER],
]);
const SDDL_ACE = /\(([^;()]*);([^;()]*);([^;()]*);([^;()]*);([^;()]*);([^;()]*)\)/g;

export type SavedDaclVerdict =
  | { readonly private: true; readonly allowSids: readonly string[] }
  | { readonly private: false };

/**
 * Parse the SDDL that `icacls /save` writes. Owner is deliberately absent from that format
 * (Microsoft documents that SACLs, owner and integrity labels are not saved), so callers must
 * already know the owner for the directory's current stat identity.
 *
 * A saved line also carries the SACL after the DACL (`D:...S:AI(ML;...;;;ME)`). An integrity
 * label is not a DACL grant; scanning past `S:` used to classify every hardened directory as
 * ambiguous and fall back to a cold PowerShell, so only the `D:` section is parsed.
 */
export function parseSavedWin32Dacl(text: string, currentUserSid: string): SavedDaclVerdict | undefined {
  const line = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith('D:'));
  if (!line) return undefined;
  const saclAt = line.indexOf('S:', 2);
  const dacl = saclAt === -1 ? line : line.slice(0, saclAt);
  const allowSids: string[] = [];
  for (const match of dacl.matchAll(SDDL_ACE)) {
    const type = match[1];
    const trustee = match[6] ?? '';
    if (type === 'D') return { private: false };
    if (type !== 'A') return undefined;
    let sid = SDDL_TRUSTEE_SIDS.get(trustee);
    if (sid === undefined) {
      if (/^S-\d+(?:-\d+)+$/.test(trustee)) sid = trustee;
      // `LA` is the built-in local Administrator account (RID 500), which is this
      // user exactly when the current SID is RID 500; any other case is ambiguous.
      else if (trustee === 'LA' && currentUserSid.endsWith('-500')) sid = currentUserSid;
      if (sid === undefined) return undefined;
    }
    allowSids.push(sid);
  }
  return { private: true, allowSids };
}

async function readSavedWin32Dacl(dir: string, currentUserSid: string): Promise<SavedDaclVerdict | undefined> {
  const file = join(tmpdir(), `cat-cafe-icacls-${randomUUID()}.sddl`);
  try {
    const result = await execFileText('icacls.exe', [dir, '/save', file, '/c', '/q'], { maxBuffer: 64 * 1024 });
    if (!result.ok) return undefined;
    return parseSavedWin32Dacl(await readFile(file, 'utf16le'), currentUserSid);
  } catch {
    return undefined;
  } finally {
    await rm(file, { force: true }).catch(() => undefined);
  }
}

/**
 * Fast fail-closed DACL check. Returns `undefined` when the owner is not yet proven for this
 * stat identity or the saved SDDL is ambiguous, so the caller can fall back to PowerShell.
 */
async function inspectWin32DirectoryAclFastAsync(
  key: string,
  dir: string,
  signature: string,
): Promise<boolean | undefined> {
  const owner = cachedOwners.get(key);
  if (!fresh(owner, signature)) return undefined;
  const currentUserSid = await currentWindowsSidAsync();
  if (!currentUserSid) return undefined;
  const verdict = await readSavedWin32Dacl(dir, currentUserSid);
  if (!verdict) return undefined;
  if (!verdict.private) return false;
  return isWin32AclSnapshotPrivate({ currentUserSid, ownerSid: owner.value, allowSids: verdict.allowSids });
}

function rememberVerifiedOwner(path: string, signature: string, ownerSid: string): void {
  cachedOwners.set(securityCacheKey(path), timed(signature, ownerSid));
}

function buildInspectWin32DirectoryAclsScript(dirs: readonly string[]): string {
  const items = dirs.map(escapePowerShellSingleQuotedLiteral).join(', ');
  return [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$sidType = [System.Security.Principal.SecurityIdentifier]',
    '$allow = [System.Security.AccessControl.AccessControlType]::Allow',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    `$paths = @(${items})`,
    '$results = @()',
    'foreach ($target in $paths) {',
    '  try {',
    '    $acl = [System.IO.Directory]::GetAccessControl($target)',
    '    $ownerSid = $acl.GetOwner($sidType).Value',
    '    $seen = [System.Collections.Generic.HashSet[string]]::new()',
    '    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {',
    '      if ($rule.AccessControlType -eq $allow) {',
    '        [void]$seen.Add($rule.IdentityReference.Value)',
    '      }',
    '    }',
    '    $results += [ordered]@{ currentUserSid = $me; ownerSid = $ownerSid; allowSids = @($seen) }',
    '  } catch {',
    '    $results += $null',
    '  }',
    '}',
    'ConvertTo-Json -InputObject $results -Compress -Depth 4',
  ].join('\n');
}

function parseInspectWin32DirectoryAcls(
  stdout: string,
  expected: number,
): (Win32DirectoryAclSnapshot | null)[] | null {
  try {
    const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length !== expected) return null;
    return list.map((entry) => {
      if (!entry || typeof entry !== 'object') return null;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.currentUserSid !== 'string' || typeof obj.ownerSid !== 'string') return null;
      const rawSids = Array.isArray(obj.allowSids)
        ? obj.allowSids
        : typeof obj.allowSids === 'string'
          ? [obj.allowSids]
          : null;
      if (!rawSids) return null;
      const allowSids = rawSids.filter((v): v is string => typeof v === 'string');
      if (allowSids.length !== rawSids.length) return null;
      return { currentUserSid: obj.currentUserSid, ownerSid: obj.ownerSid, allowSids };
    });
  } catch {
    return null;
  }
}

function inspectWin32DirectoryAcls(dirs: readonly string[]): (Win32DirectoryAclSnapshot | null)[] | null {
  if (dirs.length === 0) return [];
  const result = spawnSync(windowsPowerShellPath(), powershellArgs(buildInspectWin32DirectoryAclsScript(dirs)), {
    encoding: 'utf8',
    timeout: SECURITY_TOOL_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 256 * 1024,
    env: windowsPowerShellEnv(),
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  return parseInspectWin32DirectoryAcls(result.stdout, dirs.length);
}

async function inspectWin32DirectoryAclsAsync(
  dirs: readonly string[],
  signal?: AbortSignal,
): Promise<(Win32DirectoryAclSnapshot | null)[] | null> {
  if (dirs.length === 0) return [];
  const result = await execFileText(
    windowsPowerShellPath(),
    powershellArgs(buildInspectWin32DirectoryAclsScript(dirs)),
    { maxBuffer: 256 * 1024, env: windowsPowerShellEnv(), ...(signal === undefined ? {} : { signal }) },
  );
  if (!result.ok) return null;
  return parseInspectWin32DirectoryAcls(result.stdout, dirs.length);
}

/** Test seam: production callers never pass overrides. */
export interface Win32AclAsyncOptions {
  readonly platform?: NodeJS.Platform;
  readonly inspect?: (dirs: readonly string[]) => Promise<(Win32DirectoryAclSnapshot | null)[] | null>;
  readonly signature?: (path: string) => Promise<string | undefined>;
}

/** One normalized directory's private-ACL decision, single-flight and keyed by stat identity. */
async function inspectSingleDirectoryAclPrivate(path: string, options: Win32AclAsyncOptions = {}): Promise<boolean> {
  const key = securityCacheKey(path);
  const signature = await (options.signature ?? pathSignature)(path);
  if (signature === undefined) return false;
  const cached = cachedAclResults.get(key);
  if (fresh(cached, signature)) return cached.value;
  const pending = pendingAclInspection.get(key);
  if (pending) {
    const snapshot = await pending;
    return isWin32AclSnapshotPrivate(snapshot);
  }
  // `icacls` is ~100x faster than a cold Windows PowerShell; it only answers once an owner
  // is proven for this exact stat identity (creation records it, PowerShell records it below).
  if (!options.inspect) {
    const fast = await inspectWin32DirectoryAclFastAsync(key, path, signature);
    if (fast !== undefined) {
      cachedAclResults.set(key, timed(signature, fast));
      return fast;
    }
  }
  const inspect = options.inspect ?? inspectWin32DirectoryAclsAsync;
  const inspection = inspect([path]).then((snapshots) => snapshots?.[0] ?? null);
  pendingAclInspection.set(key, inspection);
  try {
    const snapshot = await inspection;
    const value = isWin32AclSnapshotPrivate(snapshot);
    // Only a successful observation is cached; an inspection error stays fail-closed and retryable.
    if (snapshot !== null) {
      cachedAclResults.set(key, timed(signature, value));
      rememberVerifiedOwner(path, signature, snapshot.ownerSid);
    }
    return value;
  } catch {
    return false;
  } finally {
    if (pendingAclInspection.get(key) === inspection) pendingAclInspection.delete(key);
  }
}

/**
 * Non-blocking private-directory verification. Unlike the sync export it never starts a
 * blocking child process on the API thread; concurrent checks of one path share a probe.
 */
export async function areWin32DirectoriesAclPrivateAsync(
  dirs: readonly string[],
  options: Win32AclAsyncOptions = {},
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'win32' || dirs.length === 0) return true;
  const unique = [...new Set(dirs.map(securityCacheKey))];
  const results = await Promise.all(unique.map((path) => inspectSingleDirectoryAclPrivate(path, options)));
  return results.every(Boolean);
}

/** Test-only cache reset; no production caller needs to invalidate process-lifetime security facts. */
export function resetWin32SecurityCacheForTest(): void {
  cachedAclResults.clear();
  pendingAclInspection.clear();
  pendingCreation.clear();
  cachedCreations.clear();
  pendingHardening.clear();
  cachedHardening.clear();
  cachedOwners.clear();
  pendingCurrentUserSid = undefined;
  cachedCurrentUserSid = undefined;
}

/**
 * Harden a newly created private Windows directory by disabling inheritance and granting
 * full control ONLY to SYSTEM, Administrators, and the current user SID (locale-independent).
 */
export function hardenWin32PrivateDirectoryAcl(dir: string): void {
  if (process.platform !== 'win32') return;
  const userSid = getCurrentWin32UserSid();
  if (!userSid) throw new Error('agy_account_directory_unsafe');
  const result = spawnSync(
    'icacls.exe',
    [
      dir,
      '/inheritance:r',
      '/grant:r',
      `*${SID_SYSTEM}:(OI)(CI)F`,
      '/grant:r',
      `*${SID_ADMINISTRATORS}:(OI)(CI)F`,
      '/grant:r',
      `*${userSid}:(OI)(CI)F`,
    ],
    {
      encoding: 'utf8',
      timeout: SECURITY_TOOL_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    },
  );
  if (result.error || result.status !== 0) throw new Error('agy_account_directory_unsafe');
}

function privateDirectoryAclArgs(dir: string, userSid: string): string[] {
  return [
    dir,
    '/inheritance:r',
    '/grant:r',
    `*${SID_SYSTEM}:(OI)(CI)F`,
    '/grant:r',
    `*${SID_ADMINISTRATORS}:(OI)(CI)F`,
    '/grant:r',
    `*${userSid}:(OI)(CI)F`,
  ];
}

/** Locale-independent private DACL: SYSTEM, Administrators and this user only. */
async function applyPrivateDirectoryAclAsync(dir: string, userSid: string): Promise<void> {
  const result = await execFileText('icacls.exe', privateDirectoryAclArgs(dir, userSid), { maxBuffer: 64 * 1024 });
  if (!result.ok) throw new Error('agy_account_directory_unsafe');
}

/** Non-blocking ACL hardening; concurrent callers share one `icacls` invocation per path. */
export async function hardenWin32PrivateDirectoryAclAsync(dir: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const key = securityCacheKey(dir);
  const signature = await pathSignature(dir);
  if (signature !== undefined) {
    const cached = cachedHardening.get(key);
    if (fresh(cached, signature)) return;
  }
  const pending = pendingHardening.get(key);
  if (pending) return pending;
  const work = (async () => {
    const userSid = await currentWindowsSidAsync();
    if (!userSid) throw new Error('agy_account_directory_unsafe');
    await applyPrivateDirectoryAclAsync(dir, userSid);
    const after = await pathSignature(dir);
    if (after !== undefined) cachedHardening.set(key, timed(after, true));
  })();
  pendingHardening.set(key, work);
  try {
    await work;
  } finally {
    if (pendingHardening.get(key) === work) pendingHardening.delete(key);
  }
}

/** Create a new private directory without inheriting the temp parent's default DACL. */
export function createWin32PrivateDirectory(dir: string): void {
  const result = spawnSync(windowsPowerShellPath(), powershellArgs(buildCreateWin32PrivateDirectoryScript(dir)), {
    encoding: 'utf8',
    timeout: SECURITY_TOOL_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 64 * 1024,
    env: windowsPowerShellEnv(),
  });
  if (result.error || result.status !== 0) throw new Error('Private Windows directory creation failed');
}

function buildCreateWin32PrivateDirectoryScript(dir: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$target = ${escapePowerShellSingleQuotedLiteral(dir)}`,
    '$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$security = [System.Security.AccessControl.DirectorySecurity]::new()',
    '$security.SetOwner($user)',
    '$security.SetAccessRuleProtection($true, $false)',
    "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')",
    '$security.AddAccessRule($rule)',
    '[void][System.IO.Directory]::CreateDirectory($target, $security)',
  ].join('\n');
}

/** Non-blocking private-directory creation, single-flight per normalized path. */
export async function createWin32PrivateDirectoryAsync(dir: string): Promise<void> {
  if (process.platform !== 'win32') return;
  const key = securityCacheKey(dir);
  const signature = await pathSignature(dir);
  if (signature !== undefined) {
    const cached = cachedCreations.get(key);
    if (fresh(cached, signature)) return;
  }
  const pending = pendingCreation.get(key);
  if (pending) return pending;
  const work = (async () => {
    const userSid = await currentWindowsSidAsync();
    if (!userSid) throw new Error('Private Windows directory creation failed');
    await mkdir(dir, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    // `icacls /setowner` cannot share an invocation with `/inheritance`, but two direct
    // calls are still ~40ms total versus a cold PowerShell (~2s) per directory.
    const owner = await execFileText('icacls.exe', [dir, '/setowner', `*${userSid}`], { maxBuffer: 64 * 1024 });
    if (!owner.ok) throw new Error('Private Windows directory creation failed');
    await applyPrivateDirectoryAclAsync(dir, userSid);
    const after = await pathSignature(dir);
    if (after === undefined) throw new Error('Private Windows directory creation failed');
    rememberVerifiedOwner(dir, after, userSid);
    cachedCreations.set(key, timed(after, true));
    cachedHardening.set(key, timed(after, true));
  })();
  pendingCreation.set(key, work);
  try {
    await work;
  } finally {
    if (pendingCreation.get(key) === work) pendingCreation.delete(key);
  }
}

/**
 * Create a private directory under an already-proven private parent.
 *
 * The parent was created with explicit inheritable ACEs (SYSTEM, Administrators and the current
 * user only), so Windows applies the same private DACL to a child created now. Recording the
 * known owner and the inherited private ACL avoids a second `icacls` round-trip per launch home,
 * which is a meaningful part of a cold Agent discovery burst. Any caller that cannot prove the
 * parent's owner for its current stat identity falls back to full private creation.
 */
export async function createWin32PrivateChildDirectoryAsync(parent: string, dir: string): Promise<void> {
  if (process.platform !== 'win32') {
    await mkdir(dir, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    return;
  }
  const parentSignature = await pathSignature(parent);
  const parentOwner = cachedOwners.get(securityCacheKey(parent));
  const userSid = await currentWindowsSidAsync();
  if (!parentSignature || !fresh(parentOwner, parentSignature) || !userSid) {
    await createWin32PrivateDirectoryAsync(dir);
    return;
  }
  await mkdir(dir, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  // Creating this child updated the parent's stat identity; keep the verified owner usable for
  // the next sibling without re-proving it through another `icacls` round-trip.
  const parentAfter = await pathSignature(parent);
  if (parentAfter !== undefined) rememberVerifiedOwner(parent, parentAfter, userSid);
  const after = await pathSignature(dir);
  if (after === undefined) throw new Error('Private Windows directory creation failed');
  // The creator identity is this process; the parent's proven owner is that same identity (or an
  // equally admitted SYSTEM/Administrators owner). The inherited DACL is checked before launch.
  rememberVerifiedOwner(dir, after, userSid);
  cachedCreations.set(securityCacheKey(dir), timed(after, true));
  cachedHardening.set(securityCacheKey(dir), timed(after, true));
}

/**
 * Verify every Windows directory in `dirs` has a private DACL & safe owner.
 * Fail-closed on any query/parsing error. No-op (returns true) off Windows.
 */
export function areWin32DirectoriesAclPrivate(dirs: readonly string[]): boolean {
  if (process.platform !== 'win32') return true;
  if (dirs.length === 0) return true;
  const snapshots = inspectWin32DirectoryAcls(dirs);
  if (!snapshots || snapshots.length !== dirs.length) return false;
  return snapshots.every((snapshot) => isWin32AclSnapshotPrivate(snapshot));
}

const HARDLINK_ENUM_INTEROP = `
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class ClowderHardlinkInterop {
  static readonly IntPtr INVALID_HANDLE = new IntPtr(-1);
  const int ERROR_MORE_DATA = 234;
  const int ERROR_HANDLE_EOF = 38;

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr FindFirstFileNameW(string lpFileName, uint dwFlags, ref uint stringLength, StringBuilder linkName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool FindNextFileNameW(IntPtr hFindStream, ref uint stringLength, StringBuilder linkName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FindClose(IntPtr hFindFile);

  public static string[] ListLinks(string path) {
    var results = new List<string>();
    uint len = 512;
    var sb = new StringBuilder((int)len);
    IntPtr handle = FindFirstFileNameW(path, 0, ref len, sb);
    if (handle == INVALID_HANDLE && Marshal.GetLastWin32Error() == ERROR_MORE_DATA) {
      sb = new StringBuilder((int)len);
      handle = FindFirstFileNameW(path, 0, ref len, sb);
    }
    if (handle == INVALID_HANDLE) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    try {
      results.Add(sb.ToString());
      while (true) {
        len = 512;
        sb.Clear();
        sb.EnsureCapacity((int)len);
        if (!FindNextFileNameW(handle, ref len, sb)) {
          int err = Marshal.GetLastWin32Error();
          if (err == ERROR_MORE_DATA) {
            sb = new StringBuilder((int)len);
            if (!FindNextFileNameW(handle, ref len, sb)) {
              err = Marshal.GetLastWin32Error();
              if (err == ERROR_HANDLE_EOF) break;
              throw new System.ComponentModel.Win32Exception(err);
            }
          } else if (err == ERROR_HANDLE_EOF) {
            break;
          } else {
            throw new System.ComponentModel.Win32Exception(err);
          }
        }
        results.Add(sb.ToString());
      }
    } finally {
      FindClose(handle);
    }
    return results.ToArray();
  }
}
'@
`;

const ASCII_ONLY = /^[\x20-\x7E]+$/;
const ASCII_LINES = /^[\r\n\x20-\x7E]+$/;

/**
 * Enumerate every NTFS hardlink path for `filePath` as volume-relative paths.
 * Fast-paths pure-ASCII paths via `fsutil.exe hardlink list` (~30ms, no admin needed),
 * falling back to Win32 `FindFirstFileNameW`/`FindNextFileNameW` for non-ASCII Unicode paths.
 */
export function listWin32Hardlinks(filePath: string): string[] | null {
  if (process.platform !== 'win32') return null;
  if (ASCII_ONLY.test(filePath)) {
    const fsutil = spawnSync('fsutil.exe', ['hardlink', 'list', filePath], {
      encoding: 'utf8',
      timeout: SECURITY_TOOL_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    if (!fsutil.error && fsutil.status === 0 && typeof fsutil.stdout === 'string' && ASCII_LINES.test(fsutil.stdout)) {
      const lines = fsutil.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('\\'));
      if (lines.length > 0) return lines;
    }
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    HARDLINK_ENUM_INTEROP,
    `$links = [ClowderHardlinkInterop]::ListLinks(${escapePowerShellSingleQuotedLiteral(filePath)})`,
    'ConvertTo-Json -InputObject @($links) -Compress',
  ].join('\n');
  const result = spawnSync(windowsPowerShellPath(), powershellArgs(script), {
    encoding: 'utf8',
    timeout: SECURITY_TOOL_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 256 * 1024,
    env: windowsPowerShellEnv(),
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  try {
    const parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim()) as unknown;
    const list = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : null;
    if (!list) return null;
    const links = list.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
    return links.length === list.length ? links : null;
  } catch {
    return null;
  }
}

/**
 * Verify that every NTFS hardlink on `filePath` is either the canonical `filePath` itself
 * or an explicitly permitted controlled alias. Fails closed on any enumeration error or
 * unexpected extra hardlink. Fast-paths `nlink === 1` without spawning any subprocess.
 */
export function hasOnlyControlledWin32Hardlinks(
  filePath: string,
  isAllowedAlias: (fullAliasPath: string) => boolean,
  options: {
    readonly listLinks?: (path: string) => string[] | null;
    readonly expectedNlink?: number;
  } = {},
): boolean {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  const nlink = options.expectedNlink ?? stat.nlink;
  if (nlink === 1) return true;
  if (nlink < 1) return false;
  if (process.platform !== 'win32' && !options.listLinks) return false;

  let canonical: string;
  try {
    canonical = canonicalWin32Path(filePath);
  } catch {
    return false;
  }
  const driveMatch = canonical.match(/^([A-Za-z]:)\\/);
  if (!driveMatch) return false;
  const drivePrefix = driveMatch[1];

  const volumeRelativeLinks = (options.listLinks ?? listWin32Hardlinks)(canonical);
  if (!volumeRelativeLinks || volumeRelativeLinks.length < nlink) return false;

  const normalizedCanonical = normalizeWin32Path(canonical);
  let sawCanonical = false;
  for (const rel of volumeRelativeLinks) {
    if (!rel.startsWith('\\')) return false;
    const fullPath = `${drivePrefix}${rel}`;
    if (normalizeWin32Path(fullPath) === normalizedCanonical) {
      sawCanonical = true;
      continue;
    }
    if (!isAllowedAlias(fullPath)) return false;
  }
  return sawCanonical;
}

/**
 * Controlled alias predicate for an AGY account's canonical OAuth token file on Windows:
 * every hardlink outside `agyOAuthFile(account)` MUST be `<profileHome>\.cat-cafe-account-views\<sha256(account)>\antigravity-oauth-token`
 * inside a non-symlink private view directory.
 */
export function isControlledAgyOAuthAlias(
  accountCanonicalHome: string,
  fileName: string,
): (fullPath: string) => boolean {
  const hashes = new Set<string>([createHash('sha256').update(accountCanonicalHome).digest('hex').toLowerCase()]);
  try {
    hashes.add(createHash('sha256').update(canonicalWin32Path(accountCanonicalHome)).digest('hex').toLowerCase());
  } catch {
    // Keep caller hash if the directory cannot be re-resolved on this platform.
  }
  const suffixes = [...hashes].map((hash) => `\\.cat-cafe-account-views\\${hash}\\${fileName.toLowerCase()}`);
  return (fullPath: string): boolean => {
    const normalized = normalizeWin32Path(fullPath);
    if (!suffixes.some((suffix) => normalized.endsWith(suffix))) return false;
    const viewDir = dirname(fullPath);
    const viewsDir = dirname(viewDir);
    try {
      const viewStat = lstatSync(viewDir);
      const viewsStat = lstatSync(viewsDir);
      if (
        !viewStat.isDirectory() ||
        viewStat.isSymbolicLink() ||
        !viewsStat.isDirectory() ||
        viewsStat.isSymbolicLink()
      ) {
        return false;
      }
      return areWin32DirectoriesAclPrivate([viewsDir, viewDir]);
    } catch {
      return false;
    }
  };
}

/**
 * Controlled alias predicate for a member profile's shared session file on Windows:
 * every hardlink outside `profileHome/.gemini/antigravity-cli/<name>` MUST live under
 * `profileHome/.cat-cafe-account-views/<64-hex-hash>/<name>`.
 */
export function isControlledAgySharedFileAlias(
  profileCanonicalHome: string,
  fileName: string,
): (fullPath: string) => boolean {
  let resolvedProfile = profileCanonicalHome;
  try {
    resolvedProfile = canonicalWin32Path(profileCanonicalHome);
  } catch {
    // Keep caller path if not resolvable on this platform.
  }
  const viewsRoot = normalizeWin32Path(join(resolvedProfile, '.cat-cafe-account-views'));
  const expectedFile = fileName.toLowerCase();
  return (fullPath: string): boolean => {
    const normalized = normalizeWin32Path(fullPath);
    if (!normalized.startsWith(`${viewsRoot}\\`)) return false;
    const remainder = normalized.slice(viewsRoot.length + 1);
    const parts = remainder.split('\\');
    return parts.length === 2 && SHA256_HEX.test(parts[0] ?? '') && parts[1] === expectedFile;
  };
}
