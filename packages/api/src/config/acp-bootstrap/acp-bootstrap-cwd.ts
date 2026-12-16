import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, type PlatformPath, posix, relative, resolve, win32 } from 'node:path';
import {
  ensureWindowsAcpBootstrapDirectories,
  ensureWindowsAcpBootstrapDirectoriesAsync,
} from './acp-bootstrap-windows-directory.js';
import {
  ensureWindowsAcpBootstrapRoot,
  ensureWindowsAcpBootstrapRootAsync,
  type WindowsAcpRootOptions,
  type WindowsBootstrapEnsurer,
  type WindowsBootstrapEnsurerAsync,
} from './acp-bootstrap-windows-roots.js';

const SAFE_SEGMENT_RE = /[^a-zA-Z0-9._-]+/g;
const OWNER_ONLY_MODE = 0o700;

interface AcpBootstrapDirectoryOptions extends WindowsAcpRootOptions {
  preserveExistingPermissions?: boolean;
}

function sanitizeSegment(value: string, fallback: string): string {
  const sanitized = value.replace(SAFE_SEGMENT_RE, '-').replace(/^-+|-+$/g, '');
  return sanitized || fallback;
}

function isExplicitRelativePath(value: string): boolean {
  return value.startsWith('./') || value.startsWith('../') || value.startsWith('.\\') || value.startsWith('..\\');
}

function isPathLikeArgValue(value: string): boolean {
  return isExplicitRelativePath(value) || /[\\/]/.test(value) || /\.[^./\\]+$/.test(value);
}

function bootstrapOwnerSegment(): string {
  if (typeof process.getuid === 'function') {
    return `uid-${process.getuid()}`;
  }
  try {
    return `user-${sanitizeSegment(userInfo().username, 'unknown')}`;
  } catch {
    const fallback = process.env.USERNAME ?? process.env.USER ?? 'unknown';
    return `user-${sanitizeSegment(fallback, 'unknown')}`;
  }
}

/**
 * Unix uses stable /tmp (→ /private/tmp on macOS); Windows uses user temp.
 *
 * macOS periodically cleans os.tmpdir() (/var/folders/.../T/) during runtime —
 * when the bootstrap CWD is deleted while a CLI process idles, the next prompt
 * fails with os.getcwd() → FileNotFoundError → ACP -32603. /tmp is only
 * cleaned on reboot, so idle processes survive between reboots.
 */
export function resolveAcpBootstrapRoot(platform: NodeJS.Platform = process.platform, tempRoot = tmpdir()): string {
  const pathApi = platform === 'win32' ? win32 : posix;
  return pathApi.join(platform === 'win32' ? tempRoot : '/tmp', `cat-cafe-acp-bootstrap-${bootstrapOwnerSegment()}`);
}

/**
 * Machine-local fallback for Windows profiles whose temp ACLs were modified by
 * another tool (a sandbox group or sibling user holding Modify/Delete on the
 * profile ancestors). ProgramData stays trusted on default Windows installs and
 * the fallback root receives the same protected owner-only DACL, so privacy is
 * unchanged — only the ancestor chain that cannot be replaced differs.
 */
export function resolveWindowsAcpBootstrapFallbackRoot(
  platform: NodeJS.Platform = process.platform,
  programData = process.env.ProgramData ?? process.env.ALLUSERSPROFILE ?? '',
): string | undefined {
  if (platform !== 'win32') return undefined;
  const base = programData.trim();
  if (!base) return undefined;
  return win32.join(base, 'ClowderAI', 'acp-bootstrap', `cat-cafe-acp-bootstrap-${bootstrapOwnerSegment()}`);
}

export function isPathWithinRoot(
  rootPath: string,
  candidatePath: string,
  pathApi: Pick<PlatformPath, 'relative' | 'isAbsolute'>,
): boolean {
  const rel = pathApi.relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !pathApi.isAbsolute(rel));
}

function assertRealDirectory(path: string, kind: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`${kind} must not be a symlink: ${path}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${kind} must be a directory: ${path}`);
  }
}

function enforceOwnerOnlyPermissions(path: string): void {
  try {
    chmodSync(path, OWNER_ONLY_MODE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOSYS' && code !== 'EPERM') {
      throw err;
    }
  }
}

function ensurePrivatePosixDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: OWNER_ONLY_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertRealDirectory(path, 'ACP bootstrap directory');
  const stat = lstatSync(path);
  if (
    typeof process.getuid !== 'function' ||
    stat.uid !== process.getuid() ||
    (stat.mode & 0o7777) !== OWNER_ONLY_MODE
  ) {
    throw new Error(`ACP bootstrap directory must already be owned by the current user with mode 0700: ${path}`);
  }
}

function assertTrustedPosixAncestors(path: string, visited = new Set<string>()): void {
  if (visited.has(path)) return;
  visited.add(path);
  const stat = lstatSync(path);
  if (typeof process.getuid !== 'function' || (stat.uid !== 0 && stat.uid !== process.getuid())) {
    throw new Error(`ACP bootstrap ancestor has an untrusted owner: ${path}`);
  }
  if (stat.isSymbolicLink()) {
    // Both the link's logical parent chain and its canonical target must be
    // trusted. This permits system-owned /tmp links on macOS, not alias bypasses.
    assertTrustedPosixAncestors(realpathSync(path), visited);
  } else if (!stat.isDirectory() || ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) {
    // Sticky /tmp protects entries owned by this user or root from replacement.
    throw new Error(`ACP bootstrap ancestor allows unsafe directory replacement: ${path}`);
  }
  const parent = dirname(path);
  if (parent !== path) assertTrustedPosixAncestors(parent, visited);
}

/**
 * Gemini ACP initialize is sensitive to project-level .gemini/settings.json when
 * launched directly from repo cwd. Bootstrap from an isolated tmp dir, then pass
 * the real project cwd + MCP servers later via session/new.
 */
export function resolveAcpBootstrapCwd(
  projectRoot: string,
  providerProfile: string,
  // #1203: Test-isolation injection point — tests pass a throwaway root so
  // their fixtures and cleanup never touch the uid-shared production root.
  bootstrapRoot: string = resolveAcpBootstrapRoot(),
  windowsEnsure: WindowsBootstrapEnsurer = ensureWindowsAcpBootstrapDirectories,
  windowsFallbackRoot: string | undefined = resolveWindowsAcpBootstrapFallbackRoot(),
  // Only the production default root may relocate. Callers that inject a root
  // (tests, isolated fixtures) keep the fail-closed contract they assert.
  allowWindowsFallback = bootstrapRoot === resolveAcpBootstrapRoot(),
  options: AcpBootstrapDirectoryOptions = {},
): string {
  const normalizedProjectRoot = resolve(projectRoot);
  const projectSlug = sanitizeSegment(basename(normalizedProjectRoot), 'project');
  const providerSlug = sanitizeSegment(providerProfile, 'profile');
  const digest = createHash('sha1').update(`${normalizedProjectRoot}::${providerProfile}`).digest('hex').slice(0, 12);
  const leaf = `${projectSlug}-${providerSlug}-${digest}`;
  let root = bootstrapRoot;
  let dir = join(root, leaf);
  if (process.platform === 'win32') {
    // Creates with a private DACL atomically; existing directories are only
    // inspected, never repaired. Windows chmod cannot enforce this boundary.
    root = ensureWindowsAcpBootstrapRoot(root, leaf, windowsEnsure, windowsFallbackRoot, allowWindowsFallback, options);
    dir = join(root, leaf);
  } else if (options.preserveExistingPermissions) {
    // User-selected roots and diagnostics must never chmod an existing path.
    // Only the final component is created; its parent must already exist.
    assertTrustedPosixAncestors(dirname(root));
    ensurePrivatePosixDirectory(root);
    ensurePrivatePosixDirectory(dir);
  } else {
    mkdirSync(root, { recursive: true, mode: OWNER_ONLY_MODE });
    assertRealDirectory(root, 'ACP bootstrap root');
    enforceOwnerOnlyPermissions(root);
    try {
      mkdirSync(dir, { recursive: false, mode: OWNER_ONLY_MODE });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    assertRealDirectory(dir, 'ACP bootstrap cwd');
    enforceOwnerOnlyPermissions(dir);
  }
  assertRealDirectory(root, 'ACP bootstrap root');
  assertRealDirectory(dir, 'ACP bootstrap cwd');
  const realBootstrapRoot = realpathSync(root);
  const realDir = realpathSync(dir);
  if (!isPathWithinRoot(realBootstrapRoot, realDir, { relative, isAbsolute })) {
    throw new Error(`ACP bootstrap cwd escaped bootstrap root: ${realDir}`);
  }
  return dir;
}

async function assertRealDirectoryAsync(path: string, kind: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`${kind} must not be a symlink: ${path}`);
  if (!info.isDirectory()) throw new Error(`${kind} must be a directory: ${path}`);
}

async function enforceOwnerOnlyPermissionsAsync(path: string): Promise<void> {
  try {
    await chmod(path, OWNER_ONLY_MODE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOSYS' && code !== 'EPERM') throw err;
  }
}

async function ensurePrivatePosixDirectoryAsync(path: string): Promise<void> {
  await mkdir(path, { mode: OWNER_ONLY_MODE }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await assertRealDirectoryAsync(path, 'ACP bootstrap directory');
  const info = await lstat(path);
  if (
    typeof process.getuid !== 'function' ||
    info.uid !== process.getuid() ||
    (info.mode & 0o7777) !== OWNER_ONLY_MODE
  ) {
    throw new Error(`ACP bootstrap directory must already be owned by the current user with mode 0700: ${path}`);
  }
}

async function assertTrustedPosixAncestorsAsync(path: string, visited = new Set<string>()): Promise<void> {
  if (visited.has(path)) return;
  visited.add(path);
  const info = await lstat(path);
  if (typeof process.getuid !== 'function' || (info.uid !== 0 && info.uid !== process.getuid())) {
    throw new Error(`ACP bootstrap ancestor has an untrusted owner: ${path}`);
  }
  if (info.isSymbolicLink()) {
    await assertTrustedPosixAncestorsAsync(await realpath(path), visited);
  } else if (!info.isDirectory() || ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) {
    throw new Error(`ACP bootstrap ancestor allows unsafe directory replacement: ${path}`);
  }
  const parent = dirname(path);
  if (parent !== path) await assertTrustedPosixAncestorsAsync(parent, visited);
}

/**
 * Non-blocking counterpart of `resolveAcpBootstrapCwd` for launch-time callers. Windows ACL
 * admission and the POSIX ownership walk both run off the API event loop.
 */
export async function resolveAcpBootstrapCwdAsync(
  projectRoot: string,
  providerProfile: string,
  bootstrapRoot: string = resolveAcpBootstrapRoot(),
  windowsEnsure: WindowsBootstrapEnsurerAsync = ensureWindowsAcpBootstrapDirectoriesAsync,
  windowsFallbackRoot: string | undefined = resolveWindowsAcpBootstrapFallbackRoot(),
  allowWindowsFallback = bootstrapRoot === resolveAcpBootstrapRoot(),
  options: AcpBootstrapDirectoryOptions = {},
): Promise<string> {
  const normalizedProjectRoot = resolve(projectRoot);
  const projectSlug = sanitizeSegment(basename(normalizedProjectRoot), 'project');
  const providerSlug = sanitizeSegment(providerProfile, 'profile');
  const digest = createHash('sha1').update(`${normalizedProjectRoot}::${providerProfile}`).digest('hex').slice(0, 12);
  const leaf = `${projectSlug}-${providerSlug}-${digest}`;
  let root = bootstrapRoot;
  let dir = join(root, leaf);
  if (process.platform === 'win32') {
    root = await ensureWindowsAcpBootstrapRootAsync(
      root,
      leaf,
      windowsEnsure,
      windowsFallbackRoot,
      allowWindowsFallback,
      options,
    );
    dir = join(root, leaf);
  } else if (options.preserveExistingPermissions) {
    await assertTrustedPosixAncestorsAsync(dirname(root));
    await ensurePrivatePosixDirectoryAsync(root);
    await ensurePrivatePosixDirectoryAsync(dir);
  } else {
    await mkdir(root, { recursive: true, mode: OWNER_ONLY_MODE });
    await assertRealDirectoryAsync(root, 'ACP bootstrap root');
    await enforceOwnerOnlyPermissionsAsync(root);
    await mkdir(dir, { recursive: false, mode: OWNER_ONLY_MODE }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    await assertRealDirectoryAsync(dir, 'ACP bootstrap cwd');
    await enforceOwnerOnlyPermissionsAsync(dir);
  }
  await assertRealDirectoryAsync(root, 'ACP bootstrap root');
  await assertRealDirectoryAsync(dir, 'ACP bootstrap cwd');
  const realBootstrapRoot = await realpath(root);
  const realDir = await realpath(dir);
  if (!isPathWithinRoot(realBootstrapRoot, realDir, { relative, isAbsolute })) {
    throw new Error(`ACP bootstrap cwd escaped bootstrap root: ${realDir}`);
  }
  return dir;
}

/**
 * Preserve repo-relative command resolution after switching ACP spawn cwd to the
 * isolated bootstrap directory.
 */
export function resolveAcpBootstrapCommand(projectRoot: string, command: string): string {
  const normalizedProjectRoot = resolve(projectRoot);
  const trimmed = command.trim();
  if (!trimmed || isAbsolute(trimmed) || (!isExplicitRelativePath(trimmed) && !/[\\/]/.test(trimmed))) {
    return command;
  }
  const candidate = resolve(normalizedProjectRoot, trimmed);
  return existsSync(candidate) ? candidate : command;
}

function resolveAcpBootstrapArg(projectRoot: string, arg: string): string {
  const normalizedProjectRoot = resolve(projectRoot);
  const trimmed = arg.trim();
  if (!trimmed) return arg;
  if (trimmed.startsWith('-')) {
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) return arg;
    const flag = trimmed.slice(0, eqIndex + 1);
    const value = trimmed.slice(eqIndex + 1);
    if (!value || isAbsolute(value) || !isPathLikeArgValue(value)) {
      return arg;
    }
    const candidate = resolve(normalizedProjectRoot, value);
    return existsSync(candidate) ? `${flag}${candidate}` : arg;
  }
  if (isAbsolute(trimmed) || !isPathLikeArgValue(trimmed)) {
    return arg;
  }
  const candidate = resolve(normalizedProjectRoot, trimmed);
  return existsSync(candidate) ? candidate : arg;
}

const ARG_TEMPLATE_RE = /\$\{(base_model|model)\}/g;

function expandAcpBootstrapArgTemplates(arg: string, vars?: Record<string, string | undefined>): string {
  if (!vars) return arg;
  return arg.replace(ARG_TEMPLATE_RE, (_, name: string) => vars[name] ?? '');
}

export function resolveAcpBootstrapArgs(
  projectRoot: string,
  args: readonly string[],
  templateVars?: Record<string, string | undefined>,
): string[] {
  return args.map((arg) => resolveAcpBootstrapArg(projectRoot, expandAcpBootstrapArgTemplates(arg, templateVars)));
}
