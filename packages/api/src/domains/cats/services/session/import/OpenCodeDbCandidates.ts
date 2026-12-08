import { existsSync, readdirSync } from 'node:fs';
import { homedir, platform as osPlatform } from 'node:os';
import { join, posix, win32 } from 'node:path';

export const OPENCODE_DB_ENV = 'OPENCODE_DB';
const OPENCODE_DB_FILE_PATTERN = /^opencode(?:[-_.][\w-]+)?\.db$/;

export interface OpenCodeDbCandidate {
  path: string;
  source: 'override' | 'OPENCODE_DB' | 'xdg' | 'localappdata' | 'darwin' | 'default';
}

export interface OpenCodeDbResolutionOptions {
  overridePath?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

function addCandidate(
  candidates: OpenCodeDbCandidate[],
  path: string | undefined,
  source: OpenCodeDbCandidate['source'],
) {
  if (!path) return;
  if (candidates.some((candidate) => candidate.path === path)) return;
  candidates.push({ path, source });
}

function addDbFilesFromDirectory(
  candidates: OpenCodeDbCandidate[],
  dir: string | undefined,
  source: OpenCodeDbCandidate['source'],
) {
  if (!dir || !existsSync(dir)) return;
  try {
    for (const entry of readdirSync(dir).sort()) {
      if (OPENCODE_DB_FILE_PATTERN.test(entry)) {
        addCandidate(candidates, join(dir, entry), source);
      }
    }
  } catch {
    return;
  }
}

function openCodeDataDir(
  env: Record<string, string | undefined>,
  homeDir: string,
  runtimePlatform: NodeJS.Platform,
): string {
  if (runtimePlatform === 'win32') {
    return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'opencode') : join(homeDir, 'AppData', 'Local', 'opencode');
  }
  if (runtimePlatform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support', 'opencode');
  }
  return env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'opencode') : join(homeDir, '.local', 'share', 'opencode');
}

function isAbsoluteForPlatform(path: string, runtimePlatform: NodeJS.Platform): boolean {
  if (runtimePlatform === 'win32') return win32.isAbsolute(path) || path.startsWith('/');
  return posix.isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path);
}

function resolveOpenCodeDbEnvPath(
  value: string | undefined,
  env: Record<string, string | undefined>,
  homeDir: string,
  runtimePlatform: NodeJS.Platform,
): string | undefined {
  if (!value) return undefined;
  return isAbsoluteForPlatform(value, runtimePlatform)
    ? value
    : join(openCodeDataDir(env, homeDir, runtimePlatform), value);
}

export function resolveOpenCodeDbCandidates(options: OpenCodeDbResolutionOptions = {}): OpenCodeDbCandidate[] {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const runtimePlatform = options.platform ?? osPlatform();
  const candidates: OpenCodeDbCandidate[] = [];

  addCandidate(candidates, options.overridePath, 'override');
  addCandidate(
    candidates,
    resolveOpenCodeDbEnvPath(env[OPENCODE_DB_ENV], env, homeDir, runtimePlatform),
    'OPENCODE_DB',
  );

  const xdgOpenCodeDir = env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'opencode') : undefined;
  addCandidate(candidates, xdgOpenCodeDir ? join(xdgOpenCodeDir, 'opencode.db') : undefined, 'xdg');
  addDbFilesFromDirectory(candidates, xdgOpenCodeDir, 'xdg');

  const localAppDataOpenCodeDir = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'opencode') : undefined;
  if (runtimePlatform === 'win32' || localAppDataOpenCodeDir) {
    addCandidate(
      candidates,
      localAppDataOpenCodeDir ? join(localAppDataOpenCodeDir, 'opencode.db') : undefined,
      'localappdata',
    );
    addDbFilesFromDirectory(candidates, localAppDataOpenCodeDir, 'localappdata');
  }

  if (runtimePlatform === 'darwin') {
    const darwinOpenCodeDir = join(homeDir, 'Library', 'Application Support', 'opencode');
    addCandidate(candidates, join(darwinOpenCodeDir, 'opencode.db'), 'darwin');
    addDbFilesFromDirectory(candidates, darwinOpenCodeDir, 'darwin');
  }

  const defaultOpenCodeDir = join(homeDir, '.local', 'share', 'opencode');
  addCandidate(candidates, join(defaultOpenCodeDir, 'opencode.db'), 'default');
  addDbFilesFromDirectory(candidates, defaultOpenCodeDir, 'default');

  return candidates;
}
