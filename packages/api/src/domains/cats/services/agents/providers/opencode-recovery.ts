import { existsSync, readdirSync } from 'node:fs';
import { homedir, platform as osPlatform } from 'node:os';
import { join, posix, win32 } from 'node:path';
import Database from 'better-sqlite3';

export const OPENCODE_DB_ENV = 'OPENCODE_DB';
export const OPENCODE_MESSAGE_REF_CONFLICT = 'conflict';
const OPENCODE_DB_FILE_PATTERN = /^opencode(?:[-_.][\w-]+)?\.db$/;
const OPENCODE_CONFIG_FILENAMES = ['opencode.json', 'opencode.jsonc'] as const;

export interface OpenCodeMessageRef {
  sessionId?: string;
  messageId?: string;
}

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

export interface OpenCodeManagedConfigDetectionOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
  managedConfigPaths?: readonly string[];
}

export interface OpenCodeSilentRecoveryOptions extends OpenCodeDbResolutionOptions {
  sessionId?: string;
  messageId?: string;
}

export interface OpenCodeSilentRecoveryResult {
  text: string | null;
  source?: OpenCodeDbCandidate['source'];
  reason?: 'missing_ref' | 'missing_db' | 'schema_unavailable' | 'no_text';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function extractOpenCodeMessageRef(
  event: unknown,
): OpenCodeMessageRef | typeof OPENCODE_MESSAGE_REF_CONFLICT | null {
  if (!isRecord(event)) return null;
  // These CLI part events refer to assistant messages, including 2.x streams without step_start.
  if (
    typeof event.type !== 'string' ||
    !['step_start', 'text', 'reasoning', 'tool_use', 'step_finish'].includes(event.type)
  )
    return null;
  const part = isRecord(event.part) ? event.part : {};
  const partSessionId = typeof part.sessionID === 'string' ? part.sessionID : undefined;
  const eventSessionId = typeof event.sessionID === 'string' ? event.sessionID : undefined;
  const partMessageId = typeof part.messageID === 'string' ? part.messageID : undefined;
  const eventMessageId = typeof event.messageID === 'string' ? event.messageID : undefined;
  if (
    (partSessionId !== undefined && eventSessionId !== undefined && partSessionId !== eventSessionId) ||
    (partMessageId !== undefined && eventMessageId !== undefined && partMessageId !== eventMessageId)
  )
    return OPENCODE_MESSAGE_REF_CONFLICT;
  const sessionId = partSessionId ?? eventSessionId;
  const messageId = partMessageId ?? eventMessageId;
  if (!sessionId && !messageId) return null;
  return { ...(sessionId ? { sessionId } : {}), ...(messageId ? { messageId } : {}) };
}

function extractOpenCodePersistedText(data: string, schema: 'part' | 'session_message'): string | null {
  try {
    const parsed = JSON.parse(data) as unknown;
    if (!isRecord(parsed)) return null;
    const parts = schema === 'session_message' ? parsed.content : [parsed];
    if (!Array.isArray(parts)) return null;
    const text = parts
      .flatMap((part) => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
      .join('');
    return text.trim().length > 0 ? text : null;
  } catch {
    return null;
  }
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

function defaultManagedConfigPaths(options: OpenCodeManagedConfigDetectionOptions): string[] {
  const env = options.env ?? process.env;
  const runtimePlatform = options.platform ?? osPlatform();
  const paths: string[] = [];
  const addConfigDir = (dir: string | undefined) => {
    if (!dir) return;
    for (const filename of OPENCODE_CONFIG_FILENAMES) paths.push(join(dir, filename));
  };

  if (runtimePlatform === 'win32') {
    addConfigDir(env.ProgramData ? join(env.ProgramData, 'opencode') : undefined);
  } else if (runtimePlatform === 'darwin') {
    addConfigDir('/Library/Application Support/opencode');
    paths.push('/Library/Managed Preferences/ai.opencode.managed.plist');
    if (env.USER) paths.push(join('/Library/Managed Preferences', env.USER, 'ai.opencode.managed.plist'));
  } else {
    addConfigDir('/etc/opencode');
  }

  if (options.managedConfigPaths) paths.push(...options.managedConfigPaths);
  return paths.filter((path) => path.length > 0);
}

export function hasOpenCodeManagedConfig(options: OpenCodeManagedConfigDetectionOptions = {}): boolean {
  return defaultManagedConfigPaths(options).some((path) => existsSync(path));
}

export function recoverOpenCodeSilentCompletion(options: OpenCodeSilentRecoveryOptions): OpenCodeSilentRecoveryResult {
  if (!options.sessionId || !options.messageId) return { text: null, reason: 'missing_ref' };

  let sawExistingDb = false;
  let sawSchemaError = false;
  let schemaErrorSource: OpenCodeDbCandidate['source'] | undefined;
  for (const candidate of resolveOpenCodeDbCandidates(options)) {
    if (!existsSync(candidate.path)) continue;
    sawExistingDb = true;

    let db: Database.Database | undefined;
    try {
      db = new Database(candidate.path, { readonly: true, fileMustExist: true });
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_message', 'part')")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((table) => table.name));
      if (tableNames.size === 0) {
        sawSchemaError = true;
        schemaErrorSource = candidate.source;
        continue;
      }
      if (tableNames.has('session_message')) {
        const row = db
          .prepare('SELECT type, data FROM session_message WHERE session_id = ? AND id = ?')
          .get(options.sessionId, options.messageId) as { type: string; data: unknown } | undefined;
        if (row) {
          const text =
            row.type === 'assistant' && typeof row.data === 'string'
              ? extractOpenCodePersistedText(row.data, 'session_message')
              : null;
          return text
            ? { text, source: candidate.source }
            : { text: null, source: candidate.source, reason: 'no_text' };
        }
      }
      if (!tableNames.has('part')) continue;
      const rows = db
        .prepare(
          `
          SELECT data
          FROM part
          WHERE session_id = ? AND message_id = ?
          ORDER BY time_created ASC
        `,
        )
        .all(options.sessionId, options.messageId) as Array<{ data: unknown }>;
      const text = rows
        .map((row) => (typeof row.data === 'string' ? extractOpenCodePersistedText(row.data, 'part') : null))
        .filter((partText): partText is string => partText !== null)
        .join('');
      if (text.trim().length > 0) return { text, source: candidate.source };
    } catch {
      sawSchemaError = true;
      schemaErrorSource = candidate.source;
    } finally {
      db?.close();
    }
  }

  if (!sawExistingDb) return { text: null, reason: 'missing_db' };
  if (sawSchemaError) return { text: null, source: schemaErrorSource, reason: 'schema_unavailable' };
  return { text: null, reason: 'no_text' };
}
