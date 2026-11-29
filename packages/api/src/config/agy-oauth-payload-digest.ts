import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { agyOAuthFile, inspectAgyLogin } from './agy-account.js';

const GO_KEYRING_BASE64_PREFIX = 'go-keyring-base64:';
const MAX_SECRET_BYTES = 65_536;

export interface AgyVerifiedOAuthDigests {
  readonly principalDigest: string;
  readonly grantDigest: string;
}

export type AgyNativeIdentityInspection =
  | { readonly status: 'verified'; readonly digests: AgyVerifiedOAuthDigests }
  | { readonly status: 'not_logged_in' }
  | { readonly status: 'unreadable' };

export type AgySecurityExec = (home: string, args: readonly string[], timeoutMs?: number) => Promise<string> | string;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Digest of a Google account email; the address itself never leaves the caller. */
export function agyGooglePrincipalDigest(email: string): string {
  return sha256Hex(`google_principal:${email.trim().toLowerCase()}`);
}

/** The Google account an account login file names; null when it names none or cannot be read. */
export async function readAgyOAuthPrincipalDigest(homePath: string): Promise<string | null> {
  const status = await inspectAgyLogin(homePath);
  if (status !== 'ready' && status !== 'refreshable') return null;
  try {
    const parsed = JSON.parse(readFileSync(agyOAuthFile(homePath), 'utf8')) as { id_token_email?: unknown };
    const email = typeof parsed.id_token_email === 'string' ? parsed.id_token_email.trim() : '';
    return email ? agyGooglePrincipalDigest(email) : null;
  } catch {
    return null;
  }
}

function isKeychainItemNotFoundError(error: unknown): boolean {
  const err = error as { code?: unknown; message?: unknown } | null;
  if (err?.code === 44) return true;
  const msg = typeof err?.message === 'string' ? err.message : '';
  return msg === 'agy_keychain_item_not_found' || /specified item could not be found in the keychain/i.test(msg);
}

function defaultSecurityExec(home: string, args: readonly string[], timeoutMs = 5_000): Promise<string> {
  const effectiveTimeoutMs = Math.max(1, Math.min(5_000, Math.floor(timeoutMs)));
  return new Promise<string>((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      [...args],
      {
        env: { HOME: home, PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: effectiveTimeoutMs,
        maxBuffer: MAX_SECRET_BYTES,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as { code?: unknown }).code;
          const stderrText = typeof stderr === 'string' ? stderr : '';
          const itemNotFound =
            args[0] === 'find-generic-password' &&
            (code === 44 || /specified item could not be found in the keychain/i.test(stderrText));
          // Never propagate ChildProcess stdout/stderr/cmd on error objects.
          reject(new Error(itemNotFound ? 'agy_keychain_item_not_found' : 'agy_keychain_exec_failed'));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function unwrapKeychainSecretEncoding(rawSecret: string): string | null {
  const trimmed = rawSecret.trim();
  if (!trimmed || trimmed.length > MAX_SECRET_BYTES) return null;

  let text = trimmed;
  if (trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(trimmed)) {
    text = Buffer.from(trimmed, 'hex').toString('utf8').trim();
  }
  if (text.startsWith(GO_KEYRING_BASE64_PREFIX)) {
    const encoded = text.slice(GO_KEYRING_BASE64_PREFIX.length).trim();
    if (!encoded || !/^[A-Za-z0-9+/=_-]+$/.test(encoded)) return null;
    text = Buffer.from(encoded, 'base64').toString('utf8').trim();
  }
  return text.startsWith('{') ? text : null;
}

/**
 * Validate an AGY consumer OAuth JSON payload and return cryptographic digests only.
 * Raw tokens and email addresses never leave this function.
 */
export function parseAgyOAuthIdentityDigests(rawJson: string, nowMs = Date.now()): AgyVerifiedOAuthDigests | null {
  try {
    const parsed = JSON.parse(rawJson) as {
      auth_method?: unknown;
      id_token_email?: unknown;
      token?: { access_token?: unknown; refresh_token?: unknown; expiry?: unknown };
    };
    if (parsed.auth_method !== 'consumer') return null;
    const accessToken = typeof parsed.token?.access_token === 'string' ? parsed.token.access_token.trim() : '';
    const refreshToken = typeof parsed.token?.refresh_token === 'string' ? parsed.token.refresh_token.trim() : '';
    if (!accessToken) return null;

    const expiry = typeof parsed.token?.expiry === 'string' ? Date.parse(parsed.token.expiry) : Number.NaN;
    if (!Number.isFinite(expiry)) return null;
    if (expiry <= nowMs && !refreshToken) return null;

    const grant = refreshToken || accessToken;
    const grantDigest = sha256Hex(`oauth_grant:${grant}`);
    const email = typeof parsed.id_token_email === 'string' ? parsed.id_token_email.trim() : '';
    const principalDigest = email ? agyGooglePrincipalDigest(email) : grantDigest;
    return { principalDigest, grantDigest };
  } catch {
    return null;
  }
}

function isSafeAbsentNativeOAuthFile(homePath: string): boolean {
  try {
    if (!isLocalPrivateDirectory(homePath)) return false;
    const resolved = realpathSync(homePath);
    if (isOperatorHome(resolved)) return false;
    for (const dir of [join(resolved, '.gemini'), join(resolved, '.gemini', 'antigravity-cli')]) {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) return true;
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    return !lstatSync(agyOAuthFile(resolved), { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

export async function inspectAgyOAuthFileIdentityDetailed(homePath: string): Promise<AgyNativeIdentityInspection> {
  const status = await inspectAgyLogin(homePath);
  if (status === 'ready' || status === 'refreshable') {
    try {
      const digests = parseAgyOAuthIdentityDigests(readFileSync(agyOAuthFile(homePath), 'utf8'));
      return digests ? { status: 'verified', digests } : { status: 'unreadable' };
    } catch {
      return { status: 'unreadable' };
    }
  }
  if (status === 'not_logged_in') return { status: 'not_logged_in' };
  return isSafeAbsentNativeOAuthFile(homePath) ? { status: 'not_logged_in' } : { status: 'unreadable' };
}

export async function inspectAgyOAuthFileIdentity(homePath: string): Promise<AgyVerifiedOAuthDigests | null> {
  const result = await inspectAgyOAuthFileIdentityDetailed(homePath);
  return result.status === 'verified' ? result.digests : null;
}

function isLocalPrivateDirectory(dirPath: string): boolean {
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory());
}

function isOperatorHome(resolvedHome: string): boolean {
  for (const candidate of [homedir(), userInfo().homedir]) {
    try {
      if (existsSync(candidate) && realpathSync(candidate) === resolvedHome) return true;
    } catch {
      // Ignore unresolvable host homedir in sandboxed environments.
    }
  }
  return false;
}

async function readPrivateKeychainDigestsDetailed(
  home: string,
  keychainPath: string,
  runSecurity: AgySecurityExec,
  timeoutMs?: number,
): Promise<AgyNativeIdentityInspection> {
  const deadlineMs = timeoutMs !== undefined ? Date.now() + Math.max(1, timeoutMs) : undefined;
  const remainingTimeout = () => (deadlineMs === undefined ? undefined : deadlineMs - Date.now());
  try {
    const firstBudget = remainingTimeout();
    if (firstBudget !== undefined && firstBudget <= 0) return { status: 'unreadable' };
    await runSecurity(home, ['unlock-keychain', '-p', '', keychainPath], firstBudget);
  } catch {
    return { status: 'unreadable' };
  }
  let rawSecret: string;
  try {
    const secondBudget = remainingTimeout();
    if (secondBudget !== undefined && secondBudget <= 0) return { status: 'unreadable' };
    rawSecret = await runSecurity(
      home,
      ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w', keychainPath],
      secondBudget,
    );
  } catch (error) {
    return isKeychainItemNotFoundError(error) ? { status: 'not_logged_in' } : { status: 'unreadable' };
  }
  const jsonText = unwrapKeychainSecretEncoding(rawSecret);
  const digests = jsonText ? parseAgyOAuthIdentityDigests(jsonText) : null;
  return digests ? { status: 'verified', digests } : { status: 'unreadable' };
}

export async function inspectAgyPrivateKeychainIdentityDetailed(
  profileHome: string,
  options?: { platform?: NodeJS.Platform; securityExec?: AgySecurityExec; timeoutMs?: number },
): Promise<AgyNativeIdentityInspection> {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return { status: 'unreadable' };
  let home: string;
  let keychainPath: string;
  try {
    if (!isLocalPrivateDirectory(profileHome)) return { status: 'unreadable' };
    home = realpathSync(profileHome);
    if (isOperatorHome(home)) return { status: 'unreadable' };

    const libraryDir = join(home, 'Library');
    const libraryStat = lstatSync(libraryDir, { throwIfNoEntry: false });
    if (!libraryStat) return { status: 'not_logged_in' };
    if (libraryStat.isSymbolicLink() || !libraryStat.isDirectory()) return { status: 'unreadable' };

    const keychainsDir = join(libraryDir, 'Keychains');
    const keychainsStat = lstatSync(keychainsDir, { throwIfNoEntry: false });
    if (!keychainsStat) return { status: 'not_logged_in' };
    if (keychainsStat.isSymbolicLink() || !keychainsStat.isDirectory()) return { status: 'unreadable' };

    keychainPath = join(keychainsDir, 'cat-cafe.keychain-db');
    const stat = lstatSync(keychainPath, { throwIfNoEntry: false });
    if (!stat) return { status: 'not_logged_in' };
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return { status: 'unreadable' };
  } catch {
    return { status: 'unreadable' };
  }

  return readPrivateKeychainDigestsDetailed(
    home,
    keychainPath,
    options?.securityExec ?? defaultSecurityExec,
    options?.timeoutMs,
  );
}

export async function inspectAgyPrivateKeychainIdentity(
  profileHome: string,
  options?: { platform?: NodeJS.Platform; securityExec?: AgySecurityExec; timeoutMs?: number },
): Promise<AgyVerifiedOAuthDigests | null> {
  const result = await inspectAgyPrivateKeychainIdentityDetailed(profileHome, options);
  return result.status === 'verified' ? result.digests : null;
}
