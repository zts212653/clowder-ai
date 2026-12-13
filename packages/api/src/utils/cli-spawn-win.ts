/**
 * Windows CLI Spawn Helpers (#64)
 *
 * Resolves .cmd shim scripts to their underlying .js entry points
 * so we can bypass shell on Windows. Falls back to shell mode
 * with escaped arguments if resolution fails.
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { resolveCliCommandOrBare } from './cli-resolve.js';
import { resolveDshDesktopLaunch } from './dsh-desktop-launch.js';

/**
 * Cache for resolved shim scripts to avoid repeated filesystem lookups.
 */
type ShimTarget = { path: string; args: string[] };
const resolvedShimCache = new Map<string, ShimTarget | null>();

function buildShimCacheKey(command: string): string {
  if (/[/\\]/.test(command)) return `path:${command}`;
  return [
    `bare:${command}`,
    `PATH=${process.env.PATH ?? ''}`,
    `APPDATA=${process.env.APPDATA ?? ''}`,
    `LOCALAPPDATA=${process.env.LOCALAPPDATA ?? ''}`,
  ].join('\0');
}

/**
 * Cache for system Node.js path lookup (null = not found).
 */
let cachedSystemNodePath: string | undefined | null;

const WINDOWS_PATH_EXTENSIONS = (): string[] =>
  (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

function windowsPathEntries(): string[] {
  return (process.env.PATH ?? '')
    .split(';')
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
    .filter((entry) => entry.length > 0);
}

/**
 * Case-insensitive PATH lookup without spawning a `where.exe` child. Windows cold-start and
 * detect paths call this synchronously; a child process here would block the API event loop.
 */
function resolveOnWindowsPath(command: string, extensions = WINDOWS_PATH_EXTENSIONS()): string | null {
  const entries = windowsPathEntries();
  const hasExtension = /\.\w+$/.test(command);
  for (const directory of entries) {
    if (hasExtension) {
      const candidate = join(directory, command);
      if (existsSync(candidate)) return candidate;
      continue;
    }
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Find the system Node.js executable (cross-platform).
 *
 * External CLI shim scripts (.js entry points installed via npm) must always be
 * executed with the system Node.js — never with process.execPath. In dev mode
 * process.execPath happens to be system node, but in packaged Electron it points
 * to the Electron binary whose module resolver can't find global npm packages.
 * Rather than detecting Electron as a special case, we unconditionally resolve
 * the system node for external shims: if we don't bundle it, we don't run it
 * with our own runtime.
 *
 * Tries `where node.exe` (Windows) then `which node` (Unix/macOS) so the
 * function works on all platforms — including CI environments where
 * process.platform may be patched to 'win32' for testing.
 *
 * Returns null if not found — caller should fall back to shell mode.
 */
export function findSystemNode(): string | null {
  if (cachedSystemNodePath !== undefined) return cachedSystemNodePath ?? null;
  // Windows: read PATH directly. `where.exe` is a child process and this helper runs on
  // synchronous launch/detect paths, so spawning it would starve the API event loop.
  if (process.platform === 'win32') {
    const onPath = resolveOnWindowsPath('node.exe', ['.exe']);
    if (onPath) {
      cachedSystemNodePath = onPath;
      return onPath;
    }
  }
  // Try both Windows and Unix commands. Each command uses an explicit shell
  // to avoid Node.js selecting cmd.exe when process.platform is patched to
  // 'win32' in tests — on macOS/Linux cmd.exe doesn't exist (ENOENT).
  const commands: Array<{ cmd: string; shell?: string }> = [
    { cmd: 'where node.exe' }, // Windows default shell (cmd.exe / ComSpec)
    { cmd: 'which node', shell: '/bin/sh' }, // explicit Unix shell
  ];
  for (const { cmd, shell } of commands) {
    try {
      const output = execSync(cmd, { encoding: 'utf-8', timeout: 5000, shell }).trim();
      for (const line of output.split(/\r?\n/)) {
        const candidate = line.trim();
        if (!candidate) continue;
        if (existsSync(candidate)) {
          cachedSystemNodePath = candidate;
          return candidate;
        }
      }
    } catch {
      // Command failed or timed out — try next
    }
  }
  // Fallback: probe standard Windows Node.js install locations when PATH
  // doesn't include Node (common in packaged Electron apps).
  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES ?? 'C:\\Program Files';
    const standardPaths = [
      join(programFiles, 'nodejs', 'node.exe'),
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files (x86)\\nodejs\\node.exe',
    ];
    for (const candidate of standardPaths) {
      if (existsSync(candidate)) {
        cachedSystemNodePath = candidate;
        return candidate;
      }
    }
  }
  cachedSystemNodePath = null;
  return null;
}

/**
 * Known npm-global paths for common CLI tools on Windows.
 * Checked first for fast resolution before falling back to `where`.
 */
const KNOWN_SHIM_SCRIPTS: Record<string, string[]> = {
  claude: ['@anthropic-ai/claude-code/cli.js'],
  codex: ['@openai/codex/bin/codex.js'],
  gemini: ['@google/gemini-cli/bin/gemini.js'],
  opencode: ['opencode-ai/bin/opencode'],
};

export interface WindowsShimSpawn {
  command: string;
  args: string[];
}

export type WindowsSpawnMode = 'shim' | 'native-exe' | 'git-bash' | 'cmd';

export interface WindowsSpawnPlan {
  command: string;
  args: string[];
  mode: WindowsSpawnMode;
  shell?: true | string;
  env?: Record<string, string>;
}

/**
 * Extract the bare command name from a path or command string.
 * e.g. 'C:\Users\Admin\bin\claude.cmd' → 'claude'
 *      'claude' → 'claude'
 */
export function extractBareName(command: string): string {
  // Use both / and \ as separators so Windows-style paths work on Linux CI too
  const base = command.replace(/^.*[/\\]/, '');
  return base.replace(/\.(cmd|exe|bat)$/i, '');
}

/**
 * Extract the static target of a Windows command shim without invoking the wrapper.
 * Handles both relative (%~dp0, %dp0, %dp0%) and absolute (%APPDATA%, etc.) paths.
 * Prefers .js matches, falls back to extensionless entrypoints, then native .exe entrypoints.
 */
export function parseShimTarget(cmdPath: string): ShimTarget | null {
  if (!existsSync(cmdPath)) return null;
  const shimContent = readFileSync(cmdPath, 'utf-8');
  const shimDir = dirname(cmdPath);
  if (/\.ps1$/i.test(cmdPath)) {
    // npm emits a literal invocation relative to $basedir. Never evaluate arbitrary PowerShell.
    const entry = shimContent.match(
      /^\s*&\s+(?:"(?:\$basedir[\\/])?node(?:\$exe|\.exe)?"\s+)?"\$basedir[\\/](node_modules[\\/][^"$\r\n]+\.(?:[cm]?js|exe))"\s+\$args\s*$/im,
    )?.[1];
    if (!entry || entry.split(/[\\/]/).includes('..')) return null;
    const target = join(shimDir, entry);
    return existsSync(target) ? { path: target, args: [] } : null;
  }

  const candidates: ShimTarget[] = [];
  // Resolve local literal path aliases in order. Do not select a SET target
  // that never reaches the launch line, or run the wrapper to discover it.
  const paths = new Map<string, string>();
  const lines = shimContent.split(/\r?\n/).filter((line) => !/^\s*@?(?:rem\b|::|echo\b)/i.test(line));
  let workingDir = '';
  for (const line of lines) {
    let expanded = line.replace(/%([a-z_]\w*)%/gi, (token, key: string) => paths.get(key.toUpperCase()) ?? token);
    const assignment = expanded.match(/^\s*@?set\s+"?(\w+)=([^"]*)"?\s*$/i);
    if (assignment) {
      const key = assignment[1].toUpperCase();
      const value = assignment[2].trim();
      if (/^(?:%~dp0|%dp0%?)?[\w .@\\/-]*$/i.test(value)) paths.set(key, value);
      else paths.delete(key);
      continue;
    }
    const cd = expanded.match(/^\s*@?(?:cd(?:\s+\/d)?|pushd)\s+"?((?:%~dp0|%dp0%?)[\w .@\\/-]*)"?\s*(?:&&\s*(.+))?$/i);
    if (cd) {
      workingDir = join(
        shimDir,
        cd[1]
          .trim()
          .replace(/^%~?dp0%?/i, '')
          .replace(/\\/g, '/'),
      );
      if (!cd[2]) continue;
      expanded = cd[2];
    }

    // Keep the literal argv between this entry and %*. Never evaluate batch expressions.
    if (!/\s%\*\s*$/.test(expanded)) continue;
    const invocation = expanded.trim().replace(/^@/, '');
    const words = (invocation.match(/(?:[^"\s]|"[^"]*")+/g) ?? []).slice(0, -1).map((word) => word.replaceAll('"', ''));
    const targets = words.map((word) => {
      const local = word.match(/^(?:%~dp0[\\/]?|%dp0%?[\\/])(.+)$/i);
      if (local) return join(shimDir, local[1].replace(/\\/g, '/'));
      const env = word.match(/^%([A-Z_]\w*)%\\(.+)$/i);
      const root = env && process.env[env[1]];
      if (env && root && win32.isAbsolute(root)) return join(root, env[2].replace(/\\/g, '/'));
      if (/^[A-Z]:[\\/]/i.test(word)) return word;
      if (workingDir && /^[\w .@\\/-]+\.[cm]?js$/i.test(word)) return join(workingDir, word.replace(/\\/g, '/'));
      return null;
    });
    for (const [i, path] of targets.entries()) {
      if (!path) continue;
      const args = words.slice(i + 1).map((word, j) => targets[i + 1 + j] ?? word);
      if (args.some((arg) => /[%!^|&<>]/.test(arg))) continue;
      candidates.push({ path, args });
    }
  }

  for (const target of candidates) {
    if (/\.(?:c|m)?js$/i.test(target.path) && existsSync(target.path)) return target;
  }

  for (const target of candidates) {
    const tail = target.path.split(/[/\\]/).pop() ?? '';
    if (
      !/\.\w+$/i.test(tail) &&
      !/^node(\.exe)?$/i.test(tail) &&
      statSync(target.path, { throwIfNoEntry: false })?.isFile()
    ) {
      return target;
    }
  }

  // Third pass: native .exe entrypoints (e.g. claude.exe in Claude Code 2.1+)
  for (const target of candidates) {
    const tail = target.path.split(/[/\\]/).pop() ?? '';
    if (/\.exe$/i.test(tail) && !/^node(\.exe)?$/i.test(tail) && existsSync(target.path)) {
      return target;
    }
  }

  return null;
}

export function parseShimFile(cmdPath: string): string | null {
  return parseShimTarget(cmdPath)?.path ?? null;
}

/**
 * Resolve the underlying .js entry script from a Windows .cmd shim.
 *
 * Accepts both bare command names ('claude') and full paths
 * ('C:\Users\Admin\bin\claude.cmd') — resolveCliCommand returns full paths.
 *
 * Strategy:
 * 1a. If command is a full path to an existing .cmd file, parse it directly
 * 1b. If command is a bare name, locate via `where` and parse
 * 2. Fall back to known paths under %APPDATA%/npm/node_modules
 * 3. Cache result (null = not resolvable, use shell fallback)
 *
 * Important: when a full path is provided, we do NOT fall back to bare-name
 * `where` lookup — this avoids silently resolving to a different CLI version.
 */
function resolveCmdShim(command: string): ShimTarget | null {
  const cacheKey = buildShimCacheKey(command);
  const cached = resolvedShimCache.get(cacheKey);
  if (cached !== undefined) {
    if (cached === null) return null;
    if (existsSync(cached.path)) return cached;
    resolvedShimCache.delete(cacheKey);
  }

  const bareName = extractBareName(command);
  const isFullPath = /[/\\]/.test(command);

  // Strategy 1a: command is already a full batch path — parse it directly
  if (isFullPath && /\.(cmd|bat)$/i.test(command)) {
    const result = parseShimTarget(command);
    if (result) {
      resolvedShimCache.set(cacheKey, result);
      return result;
    }
    // Full path provided but parsing failed — do NOT fall back to `where`
    // to avoid resolving to a different CLI version on PATH.
  }

  // Strategy 1b: bare command name — on Windows read PATH directly to avoid `where.exe`.
  if (!isFullPath && process.platform === 'win32') {
    const onPath = resolveOnWindowsPath(command);
    if (onPath && /\.(cmd|bat|ps1)$/i.test(onPath)) {
      const result = parseShimTarget(onPath);
      if (result) {
        resolvedShimCache.set(cacheKey, result);
        return result;
      }
    }
  }
  // Strategy 1c: bare command name — locate via `where` (Unix and compatibility paths)
  if (!isFullPath) {
    try {
      const whereOutput = execSync(`where "${command}.cmd"`, {
        encoding: 'utf-8',
        timeout: 5000,
      }).trim();
      for (const cmdPath of whereOutput.split(/\r?\n/)) {
        const result = parseShimTarget(cmdPath.trim());
        if (result) {
          resolvedShimCache.set(cacheKey, result);
          return result;
        }
      }
    } catch {
      // `where` failed or timed out — fall through
    }
  }

  // Strategy 2: known paths — only for bare command names (not full paths,
  // which represent a caller-selected install that must not be remapped)
  const appData = process.env.APPDATA;
  const knownPaths = KNOWN_SHIM_SCRIPTS[bareName];
  if (!isFullPath && appData && knownPaths) {
    for (const relPath of knownPaths) {
      const candidate = join(appData, 'npm', 'node_modules', relPath);
      if (existsSync(candidate)) {
        const result = { path: candidate, args: [] };
        resolvedShimCache.set(cacheKey, result);
        return result;
      }
    }
  }

  resolvedShimCache.set(cacheKey, null);
  return null;
}

export function resolveCmdShimScript(command: string): string | null {
  return resolveCmdShim(command)?.path ?? null;
}

export function resolveWindowsShimSpawn(
  command: string,
  args: readonly string[],
  shimScriptOverride?: string,
): WindowsShimSpawn | null {
  const target = shimScriptOverride ? { path: shimScriptOverride, args: [] } : resolveCmdShim(command);
  if (!target) return null;
  if (/\.exe$/i.test(target.path)) {
    return {
      command: target.path,
      args: [...target.args, ...args],
    };
  }
  // External CLI shim scripts belong to the user's system, not to us.
  // Always use the system node to run them — never process.execPath,
  // which may be Electron, a bundled runtime, or anything else we control.
  const systemNode = findSystemNode();
  if (!systemNode) return null; // Fall through to shell mode
  return {
    command: systemNode,
    args: [target.path, ...target.args, ...args],
  };
}

/**
 * Whether to spawn a Windows native .exe directly via argv (no shell).
 *
 * Recent Anthropic / Codex CLI releases ship as standalone PE32+ binaries
 * (e.g. `claude.exe` 250MB+). They have no .cmd shim parseable by
 * resolveCmdShimScript — bin/claude.exe is the entry, and the npm shim
 * (when present) just re-launches the same .exe. Falling through to the
 * Git Bash shell path passes the (potentially huge) prompt as a `-c`
 * string, where any unbalanced quote in the multi-line content triggers
 * `bash: -c: line N: unexpected EOF` (exit 2) before claude.exe even
 * starts.
 *
 * Native exe + argv mode skips shell parsing entirely — child_process
 * passes args via the Win32 CreateProcess argv array, so quoting is the
 * exe's problem (it is, in fact, well-behaved).
 */
export function shouldDirectSpawnNativeExe(
  command: string,
  options: { platform?: NodeJS.Platform; exists?: (p: string) => boolean } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return false;
  if (!/\.exe$/i.test(command)) return false;
  const fileExists = options.exists ?? existsSync;
  return fileExists(command);
}

export function resolveWindowsSpawnPlan(
  command: string,
  args: readonly string[],
  options: { refresh?: boolean } = {},
): WindowsSpawnPlan {
  const desktop = resolveDshDesktopLaunch(
    /^dsh(?:\.cmd)?$/i.test(command) ? resolveCliCommandOrBare(command) : command,
    args,
  );
  if (desktop) return { ...desktop, mode: 'shim' };
  if (options.refresh) {
    resolvedShimCache.delete(buildShimCacheKey(command));
    cachedSystemNodePath = undefined;
  }
  const shimSpawn = resolveWindowsShimSpawn(command, args);
  if (shimSpawn) {
    return {
      command: shimSpawn.command,
      args: shimSpawn.args,
      mode: 'shim',
    };
  }

  if (shouldDirectSpawnNativeExe(command)) {
    return {
      command,
      args: [...args],
      mode: 'native-exe',
    };
  }

  const gitBash = findGitBashPath();
  if (gitBash) {
    return {
      command: escapeBashArg(command),
      args: args.map(escapeBashArg),
      mode: 'git-bash',
      shell: gitBash,
    };
  }

  return {
    command: escapeCmdArg(command),
    args: args.map(escapeCmdArg),
    mode: 'cmd',
    shell: true,
  };
}

/**
 * Escape a command-line argument for Windows cmd.exe shell mode.
 *
 * Uses the MSVC C runtime escaping rules for argv parsing:
 * - Backslashes before a double quote must be doubled
 * - Trailing backslashes before the closing quote must be doubled
 * - Internal double quotes are escaped as \"
 * Then applies cmd.exe-level escaping: % doubled, metacharacters (including parentheses) caret-escaped.
 */
export function escapeCmdArg(arg: string): string {
  if (!/[\s"&|<>^%!\\()]/.test(arg)) return arg;
  // MSVC CRT escaping: process each character, tracking backslash runs
  let crtEscaped = '';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      // Double the backslashes before a quote, then emit \"
      crtEscaped += `${'\\'.repeat(backslashes * 2)}\\"`;
      backslashes = 0;
    } else {
      crtEscaped += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  // Double trailing backslashes (they'll precede the closing quote)
  crtEscaped += '\\'.repeat(backslashes * 2);
  // cmd.exe escaping on top of CRT escaping
  let escaped = crtEscaped.replace(/%/g, '%%');
  escaped = escaped.replace(/([&|<>^!()])/g, '^$1');
  return `"${escaped}"`;
}

/**
 * Escape a command-line argument for bash (Git Bash on Windows).
 * Single-quote wrapping with internal single-quote escaping.
 */
export function escapeBashArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

// ── Git Bash detection (shared across spawn & agent services) ──

const IS_WINDOWS = process.platform === 'win32';

let cachedGitBashPath: string | undefined | null;

function isWindowsSystemBash(candidate: string): boolean {
  const normalized = win32.normalize(candidate).toLowerCase();
  return normalized.endsWith('\\system32\\bash.exe');
}

export function pickGitBashPathFromWhere(whereOutput: string, pathExists = existsSync): string | undefined {
  const existingCandidates: string[] = [];
  for (const rawLine of whereOutput.split(/\r?\n/)) {
    const candidate = rawLine.trim().replace(/^"+|"+$/g, '');
    if (!candidate) continue;
    if (win32.basename(candidate).toLowerCase() !== 'bash.exe') continue;
    if (!pathExists(candidate)) continue;
    existingCandidates.push(candidate);
  }

  for (const candidate of existingCandidates) {
    if (!isWindowsSystemBash(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export function findGitBashPath(): string | undefined {
  if (!IS_WINDOWS) return undefined;
  if (cachedGitBashPath !== undefined) return cachedGitBashPath ?? undefined;

  const standardPath = 'C:\\Program Files\\Git\\bin\\bash.exe';
  if (existsSync(standardPath)) {
    cachedGitBashPath = standardPath;
    return standardPath;
  }

  // Windows: resolve `bash.exe` from PATH without spawning `where.exe` on the launch path.
  for (const directory of windowsPathEntries()) {
    for (const name of ['bash.exe', 'bash']) {
      const candidate = join(directory, name);
      if (!isWindowsSystemBash(candidate) && existsSync(candidate)) {
        cachedGitBashPath = candidate;
        return candidate;
      }
    }
  }

  try {
    const whereOutput = execSync('where bash', { encoding: 'utf-8', timeout: 5000 }).trim();
    const discoveredPath = pickGitBashPathFromWhere(whereOutput);
    if (discoveredPath) {
      cachedGitBashPath = discoveredPath;
      return discoveredPath;
    }
  } catch {
    // `where` failed
  }

  cachedGitBashPath = null;
  return undefined;
}
