import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { AccountConfig } from '@cat-cafe/shared';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { resolveAccountWriteRoot } from './account-store-topology.js';
import {
  areWin32DirectoriesAclPrivate,
  canonicalWin32Path,
  createWin32PrivateDirectory,
  hasOnlyControlledWin32Hardlinks,
  isControlledAgyOAuthAlias,
} from './win32-fs-security.js';

export const AGY_OAUTH_FILE = 'antigravity-oauth-token';
export type AgyLoginStatus = 'ready' | 'refreshable' | 'not_logged_in' | 'unreadable';

export function agyOAuthFile(home: string): string {
  return join(home, '.gemini', 'antigravity-cli', AGY_OAUTH_FILE);
}

function hasUnsafePosixPermissions(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o077) !== 0;
}

/** Only new account-owned directories. Never import an existing profile or system keychain. */
export function prepareAgyAccount(projectRoot: string, accountRef: string): NonNullable<AccountConfig['agy']> {
  if (!/^agy-[a-f0-9-]{36}$/.test(accountRef)) throw new Error('agy_account_ref_invalid');
  const parent = join(resolveAccountWriteRoot(projectRoot), '.cat-cafe');
  const parentStat = lstatSync(parent, { throwIfNoEntry: false });
  if (parentStat && (!parentStat.isDirectory() || parentStat.isSymbolicLink()))
    throw new Error('agy_account_directory_unsafe');
  mkdirSync(parent, { recursive: true });
  const base = join(parent, 'agy-accounts');
  const home = join(base, accountRef);
  const dirs = [base, home, join(home, '.gemini'), join(home, '.gemini', 'antigravity-cli')];
  const existingDirs: string[] = [];
  for (const path of dirs) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory() || stat.isSymbolicLink() || hasUnsafePosixPermissions(stat.mode))
        throw new Error('agy_account_directory_unsafe');
      existingDirs.push(path);
    } else if (process.platform === 'win32') createWin32PrivateDirectory(path);
    else mkdirSync(path, { mode: 0o700 });
  }
  if (existingDirs.length > 0 && !areWin32DirectoriesAclPrivate(existingDirs))
    throw new Error('agy_account_directory_unsafe');
  return { storage: 'cli_file', credentialHome: canonicalWin32Path(home) };
}

export function assertAgyCredentialHome(home: string): void {
  if (!isAbsolute(home) || resolve(home) === resolve(homedir())) throw new Error('agy_account_directory_unsafe');
  const dirs = [home, join(home, '.gemini'), join(home, '.gemini', 'antigravity-cli')];
  for (const path of dirs) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || hasUnsafePosixPermissions(stat.mode))
      throw new Error('agy_account_directory_unsafe');
  }
  if (!areWin32DirectoriesAclPrivate(dirs)) throw new Error('agy_account_directory_unsafe');
}

/** Observes the official file only; expiry alone does not invalidate a refreshable login. */
export function inspectAgyLogin(home: string): AgyLoginStatus {
  try {
    assertAgyCredentialHome(home);
    const canonicalHome = canonicalWin32Path(home);
    const path = agyOAuthFile(canonicalHome);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return 'not_logged_in';
    if (!stat.isFile() || stat.isSymbolicLink() || hasUnsafePosixPermissions(stat.mode)) return 'unreadable';
    if (
      stat.nlink !== 1 &&
      (process.platform !== 'win32' ||
        !hasOnlyControlledWin32Hardlinks(path, isControlledAgyOAuthAlias(canonicalHome, AGY_OAUTH_FILE)))
    )
      return 'unreadable';
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      auth_method?: unknown;
      token?: { access_token?: unknown; refresh_token?: unknown; expiry?: unknown };
    };
    if (
      parsed.auth_method !== 'consumer' ||
      typeof parsed.token?.access_token !== 'string' ||
      !parsed.token.access_token
    )
      return 'unreadable';
    const expiry = typeof parsed.token.expiry === 'string' ? Date.parse(parsed.token.expiry) : Number.NaN;
    if (!Number.isFinite(expiry)) return 'unreadable';
    if (expiry > Date.now()) return 'ready';
    return typeof parsed.token.refresh_token === 'string' && parsed.token.refresh_token
      ? 'refreshable'
      : 'not_logged_in';
  } catch {
    return 'unreadable';
  }
}
