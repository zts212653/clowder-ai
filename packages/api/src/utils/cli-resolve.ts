/**
 * CLI Command Resolver
 * Resolves full paths to CLI binaries, searching common install locations
 * when the command is not in the Node.js process's PATH.
 */

import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, resolve, win32 } from 'node:path';

const IS_WINDOWS = process.platform === 'win32';

const REGISTRY_PATH_KEYS = [
  'HKCU\\Environment',
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
];
const REGISTRY_PATH_TTL_MS = 60_000;
const registryPathCache: { at: number; value: string[] } = { at: 0, value: [] };

/** Extract the `Path` value from one read-only `reg.exe query` receipt. */
export function parseWindowsRegistryPathQuery(output: string): string {
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line);
    if (match) return match[1];
  }
  return '';
}

function expandEnvironmentReferences(text: string, env: NodeJS.ProcessEnv, depth = 0): string {
  const value = String(text ?? '');
  if (depth > 4) return value;
  const names = Object.keys(env);
  const next = value.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (match, name) => {
    const key = names.find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    return key ? String(env[key]) : match;
  });
  return next === value ? value : expandEnvironmentReferences(next, env, depth + 1);
}

function queryRegistryPathValue(key: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? process.env.SystemRoot;
    const regExe = systemRoot ? resolve(systemRoot, 'System32', 'reg.exe') : 'reg.exe';
    const output = execFileSync(regExe, ['query', key, '/v', 'Path'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseWindowsRegistryPathQuery(output);
  } catch {
    return '';
  }
}

/**
 * Read Windows user/machine PATH from the registry (read-only `reg.exe query`).
 * A process keeps the PATH it started with, so an installer that updated PATH
 * afterwards is invisible until restart. Never writes the registry; short
 * in-memory cache (including empty results) keeps detect polls cheap.
 */
export function readWindowsRegistryPath(
  env: NodeJS.ProcessEnv = process.env,
  { now = Date.now(), readValue }: { now?: number; readValue?: (key: string) => string } = {},
): string[] {
  if (/^(?:1|true)$/i.test(String(env.CODEAGENT_DISABLE_REGISTRY_PATH ?? env.CAT_CAFE_DISABLE_REGISTRY_PATH ?? '').trim()))
    return [];
  if (now - registryPathCache.at < REGISTRY_PATH_TTL_MS) return registryPathCache.value;
  const dirs: string[] = [];
  const readEntry = readValue ?? ((key: string) => queryRegistryPathValue(key, env));
  for (const key of REGISTRY_PATH_KEYS) {
    const value = expandEnvironmentReferences(String(readEntry(key) ?? ''), env);
    for (const entry of value.split(';')) {
      const dir = entry.trim().replace(/^"|"$/g, '');
      if (dir) dirs.push(dir);
    }
  }
  registryPathCache.at = now;
  registryPathCache.value = [...new Set(dirs)];
  return registryPathCache.value;
}

function windowsExtensionsFor(command: string): string[] {
  return /\.[^\\/]+$/.test(command) ? [''] : ['.exe', '.cmd', '.bat'];
}

function findWindowsCandidate(
  directories: readonly string[],
  command: string,
  attempted: string[],
): string | null {
  const extensions = windowsExtensionsFor(command);
  for (const directory of directories) {
    const dir = directory.replace(/^"|"$/g, '');
    for (const ext of extensions) {
      const candidate = resolve(dir, `${command}${ext}`);
      attempted.push(candidate);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Common install directories for CLI tools (non-Windows, relative to $HOME).
 * macOS GUI apps (Electron) don't inherit the user's shell PATH, so `which`
 * misses CLIs installed via nvm / fnm / Volta / Homebrew. We probe these
 * well-known locations as a fallback.
 */
const UNIX_SEARCH_DIRS = [
  '.local/bin',
  '.claude/bin',
  '.claude/local/bin',
  '.fnm/aliases/default/bin',
  '.volta/bin',
  '.nix-profile/bin',
];

/** Official Kimi Code installer layout (macOS / Linux). Kept command-specific
 *  so other CLIs do not probe a Kimi-private directory. */
const KIMI_CODE_UNIX_DIR = '.kimi-code/bin';

/** Discover nvm-managed Node.js bin directories under ~/.nvm/versions/node/. */
function collectNvmBinDirs(): string[] {
  const home = process.env.HOME ?? '';
  if (!home) return [];
  const nvmDir = resolve(home, '.nvm/versions/node');
  try {
    return readdirSync(nvmDir)
      .filter((d) => d.startsWith('v'))
      .map((d) => resolve(nvmDir, d, 'bin'));
  } catch {
    return [];
  }
}

const resolvedCache = new Map<string, string>();

export interface CliResolutionDiagnostics {
  command: string;
  attempted: string[];
  found: string | null;
}

const resolutionDiagnostics = new Map<string, CliResolutionDiagnostics>();
const warnedResolutionFailures = new Set<string>();

/** Last probe evidence for one command (for "why was it not found" support logs/tests). */
export function getCliResolutionDiagnostics(command: string): CliResolutionDiagnostics {
  return resolutionDiagnostics.get(command) ?? { command, attempted: [], found: null };
}

function finishResolution(command: string, found: string | null, attempted: string[]): string | null {
  resolutionDiagnostics.set(command, { command, attempted: [...attempted], found });
  if (!found && !warnedResolutionFailures.has(command)) {
    warnedResolutionFailures.add(command);
    // One structured warn per command per process: enough to diagnose a user's
    // machine without spamming every retry/launch. Attempted paths are local-only
    // diagnostics; callers must not copy this raw log into chat content.
    console.warn(
      `[cli-resolve] ${JSON.stringify({ event: 'cli_resolution_failed', command, attempted: [...attempted] })}`,
    );
  }
  return found;
}

function normalizeWindowsDir(path: string): string {
  return win32
    .dirname(path)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}

/**
 * Select the effective Windows PATH hit while preserving directory order.
 *
 * `where <command>` can return multiple entries from the same directory
 * (for example `codex` and `codex.exe` from the Windows Store alias dir).
 * Windows-native precedence is `.exe > .cmd > .bat > .ps1` within the first
 * directory bucket; extensionless bare files are skipped (CreateProcess appends
 * `.exe`; a bare file is usually an installer artifact). Later directories
 * must not override an earlier PATH wrapper/version pin.
 */
export function selectWindowsPathEntry(lines: readonly string[]): string | null {
  if (lines.length === 0) return null;
  const firstDir = normalizeWindowsDir(lines[0]);
  const firstDirHits = lines.filter(
    (line) => normalizeWindowsDir(line) === firstDir && /\.[^\\/]+$/.test(line),
  );
  return (
    firstDirHits.find((line) => /\.exe$/i.test(line)) ||
    firstDirHits.find((line) => /\.cmd$/i.test(line)) ||
    firstDirHits.find((line) => /\.bat$/i.test(line)) ||
    firstDirHits.find((line) => /\.ps1$/i.test(line)) ||
    null
  );
}

/**
 * Drop a cache entry. Accepts EITHER the bare command name (cache key) OR the
 * resolved absolute path (cache value). cli-spawn doesn't see the bare name
 * — providers call `resolveCliCommand('claude')` first and pass the resolved
 * path into spawn, so the spawn-ENOENT site only knows the resolved path.
 * We have to scan values to make the explicit signal actually hit the cache.
 *
 * F173 Phase D AC-D1 (砚砚 P1 fix on PR #1417 round 1) — original
 * `delete(commandOrPath)` only handled the bare-name case, leaving spawn ENOENT
 * unable to invalidate via the resolved path it actually has.
 */
export function invalidateCliCommand(commandOrPath: string): void {
  // Bare command name path
  resolvedCache.delete(commandOrPath);
  // Resolved absolute path path — scan and delete any entry whose value
  // equals the given path. There is at most one match per path.
  for (const [key, value] of resolvedCache) {
    if (value === commandOrPath) {
      resolvedCache.delete(key);
    }
  }
}

/**
 * Resolve the full path to a CLI binary.
 * Checks PATH first, then searches common install locations on Unix.
 * Returns the full path if found, or `null` if not found anywhere.
 *
 * F173 Phase D AC-D1 — cache hit re-validates `existsSync(cached)` so a binary
 * that was uninstalled / moved after first resolve is auto-invalidated; we
 * fall through to re-probe instead of handing callers a stale path that would
 * spawn ENOENT in a loop until process restart.
 */
export function resolveCliCommand(
  command: string,
  opts?: { skipPathProbe?: boolean; readRegistryPath?: () => readonly string[] },
): string | null {
  const attempted: string[] = [];
  const cached = resolvedCache.get(command);
  if (cached !== undefined) {
    if (existsSync(cached)) return cached;
    resolvedCache.delete(command);
  }

  // #1173: For the bare `kimi` command, probe the official Kimi Code layout
  // before PATH. The official installer lays down `~/.kimi-code/bin/kimi`,
  // while legacy `kimi-cli` users may still have a bare `kimi` on PATH that
  // does not support ACP. Treating `kimi` as the official binary name keeps
  // ACP `kimi acp` from silently selecting the legacy PATH hit. Users who want
  // to force a specific PATH binary can still use a distinct command name.
  if (!IS_WINDOWS && command === 'kimi') {
    const home = process.env.HOME ?? '';
    if (home) {
      const kimiCodeCandidate = resolve(home, KIMI_CODE_UNIX_DIR, command);
      attempted.push(kimiCodeCandidate);
      if (existsSync(kimiCodeCandidate)) {
        resolvedCache.set(command, kimiCodeCandidate);
        return finishResolution(command, kimiCodeCandidate, attempted);
      }
    }
  }

  // Fast path: already in PATH
  // #894: caller can skip this when PATH was already probed (e.g. client-detection
  // does its own `command -v`; repeating `which` is redundant + slower).
  if (!opts?.skipPathProbe) {
    attempted.push(`PATH:${command}`);
    const pathHit = resolveCliPathEntry(command);
    if (pathHit) {
      resolvedCache.set(command, pathHit);
      return finishResolution(command, pathHit, attempted);
    }
    // Windows services keep the PATH they were launched with. After a process
    // PATH miss, probe the current registry PATH read-only before giving up.
    // Like the plugin resolver, this only widens CodeAgent-family discovery so
    // a stale registry PATH can never pick an unrelated tool.
    if (IS_WINDOWS && /^(?:codeagent|codeagentcli|cac)$/i.test(command)) {
      const processPath = (process.env.PATH ?? process.env.Path ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => dir.replace(/^"|"$/g, '').toLowerCase());
      const known = new Set(processPath);
      const readRegistryPath = opts?.readRegistryPath;
      const extra = (readRegistryPath ? readRegistryPath() : readWindowsRegistryPath(process.env))
        .map((dir) => dir.replace(/^"|"$/g, ''))
        .filter((dir) => {
          if (!dir || known.has(dir.toLowerCase())) return false;
          known.add(dir.toLowerCase());
          return true;
        });
      if (extra.length) {
        attempted.push(`REGISTRY:${command}`);
        const registryHit = findWindowsCandidate(extra, command, attempted);
        if (registryHit) {
          resolvedCache.set(command, registryHit);
          return finishResolution(command, registryHit, attempted);
        }
      }
    }
  }

  // Search common install directories
  if (IS_WINDOWS) {
    // npm install -g puts shims in %APPDATA%\npm on Windows (default prefix).
    // On clean machines where the official Node.js installer never ran, this
    // directory is not in the system PATH — so `where` misses CLI tools that
    // were installed by the bundled npm during post-install.
    const appData = process.env.APPDATA;
    const localAppData = process.env.LOCALAPPDATA;
    const winDirs: string[] = [];
    if (appData) winDirs.push(resolve(appData, 'npm'));
    if (localAppData) winDirs.push(resolve(localAppData, 'npm'));
    if (command === 'agy' && localAppData) winDirs.push(resolve(localAppData, 'agy', 'bin'));
    // CodeAgentCLI installs outside PATH on Windows: the all-users installer uses
    // %ProgramFiles%\CodeAgentCLI and the per-user installer uses
    // %LOCALAPPDATA%\Programs\CodeAgentCLI. An Electron/service process keeps the
    // PATH from launch time, so a freshly installed or per-user shim is missed by
    // `where`; probe these documented roots before reporting the CLI missing.
    if (command === 'codeagent') {
      const programFiles = process.env.ProgramFiles ?? process.env.PROGRAMFILES;
      const programFilesX86 = process.env['ProgramFiles(x86)'];
      if (programFiles) winDirs.push(resolve(programFiles, 'CodeAgentCLI'));
      if (programFilesX86) winDirs.push(resolve(programFilesX86, 'CodeAgentCLI'));
      if (localAppData) winDirs.push(resolve(localAppData, 'Programs', 'CodeAgentCLI'));
    }
    const fallbackHit = findWindowsCandidate(winDirs, command, attempted);
    if (fallbackHit) {
      resolvedCache.set(command, fallbackHit);
      return finishResolution(command, fallbackHit, attempted);
    }
  } else {
    const home = process.env.HOME ?? '';
    if (home) {
      // Static well-known directories (relative to $HOME)
      for (const dir of UNIX_SEARCH_DIRS) {
        const candidate = resolve(home, dir, command);
        attempted.push(candidate);
        if (existsSync(candidate)) {
          resolvedCache.set(command, candidate);
          return finishResolution(command, candidate, attempted);
        }
      }
      // nvm-managed Node.js versions (absolute paths)
      for (const binDir of collectNvmBinDirs()) {
        const candidate = resolve(binDir, command);
        attempted.push(candidate);
        if (existsSync(candidate)) {
          resolvedCache.set(command, candidate);
          return finishResolution(command, candidate, attempted);
        }
      }
    }
  }

  return finishResolution(command, null, attempted);
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    accessSync(path, IS_WINDOWS ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Match PATH directory precedence without starting a shell or which/where. */
export function resolveCliPathEntry(command: string, { absoluteOnly = false, npmShim = false } = {}): string | null {
  const hasPath = isAbsolute(command) || /[\\/]/.test(command);
  const searchPath = process.env.PATH ?? process.env.Path ?? (IS_WINDOWS ? '' : '/usr/bin:/bin');
  const directories = hasPath ? [''] : searchPath.split(delimiter);
  const extensions =
    IS_WINDOWS && !/\.[^\\/]+$/.test(command)
      ? [...(npmShim ? ['.exe', '.cmd', '.bat', '.ps1'] : ['.exe', '.cmd', '.bat'])]
      : [''];
  for (const directory of directories) {
    const path = directory.replace(/^"|"$/g, '');
    if (absoluteOnly && !isAbsolute(path)) continue;
    const hits = extensions.map((extension) => resolve(path, `${command}${extension}`)).filter(isExecutableFile);
    if (hits.length) {
      if (!IS_WINDOWS) return hits[0];
      return (
        hits.find((hit) => /\.exe$/i.test(hit)) ||
        hits.find((hit) => /\.cmd$/i.test(hit)) ||
        hits.find((hit) => /\.bat$/i.test(hit)) ||
        hits.find((hit) => /\.ps1$/i.test(hit)) ||
        null
      );
    }
  }
  return null;
}

/**
 * Resolve CLI command or return the bare command name as fallback.
 * Use this when you want to attempt spawn even if not found (e.g. Windows
 * where shell:true may find it via different mechanisms).
 */
export function resolveCliCommandOrBare(command: string): string {
  return resolveCliCommand(command) ?? command;
}

type CliInstallHint = string | ((platform: NodeJS.Platform) => string);

const CLI_INSTALL_HINTS: Readonly<Record<string, CliInstallHint>> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  gemini: 'npm install -g @google/gemini-cli',
  agy: (platform) =>
    platform === 'win32'
      ? 'curl.exe -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd'
      : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  kimi: (platform) =>
    platform === 'win32'
      ? 'irm https://code.kimi.com/kimi-code/install.ps1 | iex'
      : 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  opencode: 'npm install -g opencode-ai',
  codeagent: '安装 CodeAgentCLI，或把 codeagent.bat 所在目录加入 PATH 后重启应用',
};

/** Whether the command is one of the CLIs the shared install-hint table admits. */
export function isKnownCliCommand(command: string): boolean {
  return Object.hasOwn(CLI_INSTALL_HINTS, command);
}

/**
 * Copy-pasteable install command for a missing CLI.
 *
 * Kept as the one install-hint table shared by the human-readable paragraph and the
 * structured `cliDiagnostics.publicHint`, so the two surfaces cannot drift.
 */
export function cliInstallHint(command: string, platform: NodeJS.Platform = process.platform): string {
  const hint = CLI_INSTALL_HINTS[command];
  if (typeof hint === 'function') return hint(platform);
  return hint ?? `install the "${command}" CLI`;
}

/**
 * Guide current-context resolution first; installation is optional when the CLI is absent.
 */
export function formatCliNotFoundError(command: string, platform: NodeJS.Platform = process.platform): string {
  if (command === 'codeagent') {
    return (
      'codeagent CLI 未找到：未在 PATH 或 CodeAgentCLI 安装目录（C:\\Program Files\\CodeAgentCLI、' +
      '%LOCALAPPDATA%\\Programs\\CodeAgentCLI）找到可执行文件。可能是尚未安装，或已安装但不在 PATH / ' +
      '版本元数据不兼容；请在该成员配置中手动指定 codeagent.bat 完整路径，或安装后完全退出并重启应用。' +
      '实际尝试的路径已写入诊断日志（event=cli_resolution_failed）。'
    );
  }
  const hint = cliInstallHint(command, platform);
  return `${command} CLI 未找到。请检查当前执行环境的 PATH 或该成员的 CLI 命令配置；若尚未安装，可运行 \`${hint}\` 安装后重试。`;
}

/** Distinguish a present-but-incompatible CLI from a missing one in user-facing copy. */
export function formatCliVersionIncompatibleError(command: string, detail?: string): string {
  return `${command} CLI 已安装，但版本或元数据不兼容${detail ? `（${detail}）` : ''}。请升级该 CLI 或更新成员配置后重试。`;
}

/**
 * Format a missing custom CLI without echoing its configured path.
 *
 * `publicLabel` must be a fixed, path-safe description chosen by the caller
 * (for example `Codex CLI`), never the user-configured executable path.
 */
export function formatCustomCliNotFoundError(publicLabel: string): string {
  return `${publicLabel} 未找到。请检查该成员配置的自定义 CLI 命令或路径，确认可执行后重试。`;
}
