import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import type { WindowsAcpBootstrapOptions } from './acp-bootstrap-windows-directory.js';
import { isWindowsAcpAncestorFailure } from './acp-bootstrap-windows-error.js';

export interface WindowsAcpRootOptions extends WindowsAcpBootstrapOptions {
  /** Audited Desktop launch, whose native install and profile use this volume. */
  preferredVolume?: string;
  /** Unit-test injection; every returned candidate still goes through the native verifier. */
  volumeRoots?: () => string[];
  /**
   * Candidate roots under a per-user temp directory. They are only attempted when their immediate
   * parent exists, and they receive the same native ACL verification as every other candidate.
   */
  userTempRoots?: () => string[];
}

function ownerSegment(): string {
  const raw = process.env.USERNAME ?? process.env.USER ?? 'user';
  const sanitized = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  // Must match `resolveAcpBootstrapRoot()`'s `user-<name>` leaf: the Host's
  // `--permission` allowlist names that exact directory (and its subtree).
  return `user-${sanitized || 'unknown'}`;
}

/**
 * A custom `%TMP%` volume can inherit an over-broad ACL. `%LOCALAPPDATA%\Temp` is per-user and
 * usually stays inside a user-owned profile. It is only a *candidate*: the strict native verifier
 * still rejects it when any ancestor permits unsafe replacement.
 */
function privateUserTempRoots(): string[] {
  const bases = new Map<string, string>();
  for (const value of [
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE ? win32.join(process.env.USERPROFILE, 'AppData', 'Local') : undefined,
  ]) {
    const base = value?.trim();
    if (!base || !win32.isAbsolute(base)) continue;
    try {
      if (!statSync(base).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = win32.resolve(base).toLowerCase();
    if (!bases.has(key)) bases.set(key, base);
  }
  return [...bases.values()].map((base) => win32.join(base, 'Temp', `cat-cafe-acp-bootstrap-${ownerSegment()}`));
}
export type WindowsBootstrapEnsurer = (root: string, cwd: string, options?: WindowsAcpBootstrapOptions) => void;

function volumeRoots(): string[] {
  const script = `
    $ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
    $roots = @([IO.DriveInfo]::GetDrives() | Where-Object {
      $_.IsReady -and $_.DriveType -eq 'Fixed' -and $_.DriveFormat -eq 'NTFS' -and
      $_.Name.TrimEnd('\\') -ne $env:SystemDrive
    } | ForEach-Object { $_.Name })
    @{sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; roots=$roots} | ConvertTo-Json -Compress
  `;
  const output = execFileSync(
    join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')),
    },
  );
  const value: unknown = JSON.parse(output);
  if (
    !value ||
    typeof value !== 'object' ||
    !('sid' in value) ||
    typeof value.sid !== 'string' ||
    !/^S-[0-9-]+$/.test(value.sid) ||
    !('roots' in value) ||
    !Array.isArray(value.roots)
  ) {
    throw new Error('Windows ACP volume discovery returned an invalid receipt');
  }
  const owner = createHash('sha256').update(value.sid).digest('hex').slice(0, 16);
  return value.roots
    .filter((root): root is string => typeof root === 'string' && /^[A-Za-z]:\\$/.test(root))
    .slice(0, 8)
    .map((root) => win32.join(root, `cat-cafe-acp-bootstrap-sid-${owner}`));
}

export function ensureWindowsAcpBootstrapRoot(
  primary: string,
  leaf: string,
  ensure: WindowsBootstrapEnsurer,
  fallback: string | undefined,
  allowFallback: boolean,
  options: WindowsAcpRootOptions,
): string {
  const rejected: string[] = [];
  const attempted = new Set<string>();
  const attempt = (root: string): boolean => {
    const key = win32.resolve(root).toLowerCase();
    if (attempted.has(key)) return false;
    attempted.add(key);
    try {
      ensure(root, join(root, leaf), options);
      return true;
    } catch (error) {
      if (!allowFallback || !isWindowsAcpAncestorFailure(error)) throw error;
      rejected.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  if (attempt(primary)) return primary;
  const fallbackKey = fallback ? win32.resolve(fallback).toLowerCase() : undefined;
  if (fallback && fallbackKey !== win32.resolve(primary).toLowerCase()) {
    // Preserve the established ProgramData layout. These non-sensitive containers
    // are checked by the same verifier before a private root can be admitted.
    // A Host running under `node --permission` may not be allowed to create this
    // system path at all; that is not a fatal relocation failure, it just makes
    // this candidate unavailable while the per-user temp roots remain candidates.
    let parentReady = true;
    try {
      mkdirSync(dirname(fallback), { recursive: true });
    } catch {
      parentReady = false;
    }
    if (parentReady && attempt(fallback)) {
      console.warn(`[acp] Windows ACP bootstrap relocated to ${fallback}; rejected ${rejected.join('; ')}`);
      return fallback;
    }
  }
  // A custom TMP volume may inherit broad permissions. A per-user temp candidate is more private,
  // but it must still pass the same native verifier before it can be selected.
  for (const candidate of (options.userTempRoots ?? privateUserTempRoots)()) {
    if (attempt(candidate)) {
      console.warn(`[acp] Windows ACP bootstrap relocated to ${candidate}; rejected ${rejected.join('; ')}`);
      return candidate;
    }
  }
  // Discovery is not an exemption: unknown clients keep every strict ACL check.
  for (const candidate of (options.volumeRoots ?? volumeRoots)()) {
    if (options.preferredVolume && win32.parse(candidate).root.toLowerCase() !== options.preferredVolume) continue;
    if (attempt(candidate)) {
      console.warn(`[acp] Windows ACP bootstrap relocated to ${candidate}; rejected ${rejected.join('; ')}`);
      return candidate;
    }
  }
  throw new Error(`No trusted Windows ACP bootstrap root: ${rejected.join('; ')}`);
}

export type WindowsBootstrapEnsurerAsync = (
  root: string,
  cwd: string,
  options?: WindowsAcpBootstrapOptions,
) => Promise<void>;

async function privateUserTempRootsAsync(): Promise<string[]> {
  const bases = new Map<string, string>();
  for (const value of [
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE ? win32.join(process.env.USERPROFILE, 'AppData', 'Local') : undefined,
  ]) {
    const base = value?.trim();
    if (!base || !win32.isAbsolute(base)) continue;
    try {
      if (!(await stat(base)).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = win32.resolve(base).toLowerCase();
    if (!bases.has(key)) bases.set(key, base);
  }
  return [...bases.values()].map((base) => win32.join(base, 'Temp', `cat-cafe-acp-bootstrap-${ownerSegment()}`));
}

function runVolumeRootsScript(): Promise<string> {
  const script = `
    $ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
    $roots = @([IO.DriveInfo]::GetDrives() | Where-Object {
      $_.IsReady -and $_.DriveType -eq 'Fixed' -and $_.DriveFormat -eq 'NTFS' -and
      $_.Name.TrimEnd('\\') -ne $env:SystemDrive
    } | ForEach-Object { $_.Name })
    @{sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; roots=$roots} | ConvertTo-Json -Compress
  `;
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {
        encoding: 'utf8',
        timeout: 20_000,
        windowsHide: true,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')),
      },
      (error, stdout) => {
        if (error) rejectPromise(error);
        else resolvePromise(stdout);
      },
    );
  });
}

function parseVolumeRoots(output: string): string[] {
  const value: unknown = JSON.parse(output);
  if (
    !value ||
    typeof value !== 'object' ||
    !('sid' in value) ||
    typeof value.sid !== 'string' ||
    !/^S-[0-9-]+$/.test(value.sid) ||
    !('roots' in value) ||
    !Array.isArray(value.roots)
  ) {
    throw new Error('Windows ACP volume discovery returned an invalid receipt');
  }
  const owner = createHash('sha256').update(value.sid).digest('hex').slice(0, 16);
  return value.roots
    .filter((root): root is string => typeof root === 'string' && /^[A-Za-z]:\\$/.test(root))
    .slice(0, 8)
    .map((root) => win32.join(root, `cat-cafe-acp-bootstrap-sid-${owner}`));
}

/** Non-blocking relocation search; each candidate still passes the strict native verifier. */
export async function ensureWindowsAcpBootstrapRootAsync(
  primary: string,
  leaf: string,
  ensure: WindowsBootstrapEnsurerAsync,
  fallback: string | undefined,
  allowFallback: boolean,
  options: WindowsAcpRootOptions,
): Promise<string> {
  const rejected: string[] = [];
  const attempted = new Set<string>();
  const attempt = async (root: string): Promise<boolean> => {
    const key = win32.resolve(root).toLowerCase();
    if (attempted.has(key)) return false;
    attempted.add(key);
    try {
      await ensure(root, join(root, leaf), options);
      return true;
    } catch (error) {
      if (!allowFallback || !isWindowsAcpAncestorFailure(error)) throw error;
      rejected.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  if (await attempt(primary)) return primary;
  const fallbackKey = fallback ? win32.resolve(fallback).toLowerCase() : undefined;
  if (fallback && fallbackKey !== win32.resolve(primary).toLowerCase()) {
    // The Host's own `--permission` fence can deny this write before the ACP verifier
    // even runs. Treat that as "candidate unavailable", never as a fatal relocation:
    // the per-user temp roots below are still admitted by the same strict verifier.
    let parentReady = true;
    try {
      await mkdir(dirname(fallback), { recursive: true });
    } catch {
      parentReady = false;
    }
    if (parentReady && (await attempt(fallback))) {
      console.warn(`[acp] Windows ACP bootstrap relocated to ${fallback}; rejected ${rejected.join('; ')}`);
      return fallback;
    }
  }
  for (const candidate of await (options.userTempRoots
    ? Promise.resolve(options.userTempRoots())
    : privateUserTempRootsAsync())) {
    if (await attempt(candidate)) {
      console.warn(`[acp] Windows ACP bootstrap relocated to ${candidate}; rejected ${rejected.join('; ')}`);
      return candidate;
    }
  }
  const volumeCandidates = options.volumeRoots ? options.volumeRoots() : parseVolumeRoots(await runVolumeRootsScript());
  for (const candidate of volumeCandidates) {
    if (options.preferredVolume && win32.parse(candidate).root.toLowerCase() !== options.preferredVolume) continue;
    if (await attempt(candidate)) {
      console.warn(`[acp] Windows ACP bootstrap relocated to ${candidate}; rejected ${rejected.join('; ')}`);
      return candidate;
    }
  }
  throw new Error(`No trusted Windows ACP bootstrap root: ${rejected.join('; ')}`);
}
