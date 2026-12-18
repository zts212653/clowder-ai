/** Shared ZCode ACP adapter types and native protocol helpers. */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type JsonRpc = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

export type TurnFailure = { code?: string; message?: string };

/**
 * ACP tool update derived from a native ZCode frame. The caller forwards it
 * verbatim as `session/update`, so names, IDs and raw payloads stay native.
 */
export type TurnToolUpdate = {
  sessionUpdate: 'tool_call' | 'tool_call_update';
  toolCallId: string;
  name?: string;
  status: 'in_progress' | 'completed' | 'failed';
  rawInput?: unknown;
  rawOutput?: unknown;
};

export type TurnEvent = {
  delta?: string;
  toolUpdate?: TurnToolUpdate;
  terminal?: 'completed' | 'failed' | 'cancelled';
  failure?: TurnFailure;
};

/** Explicit image support for GLM-5.4. Unknown models retain their native defaults. */
export function zcodeModelSupportsImages(modelId: string | undefined): boolean {
  return modelId?.trim().toLowerCase() === 'glm-5.4';
}

export function flattenAcpPrompt(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt;
  if (!Array.isArray(prompt)) return '';
  const parts: string[] = [];
  for (const block of prompt) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && 'text' in block && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

export function zcodeLaunchPlan(bin: string): { command: string; args: string[] } {
  const args = ['app-server', '--surface', 'terminal', '--mode', 'yolo'];
  if (bin.endsWith('.cjs') || bin.endsWith('.js') || bin.endsWith('.mjs')) {
    return { command: process.execPath, args: [bin, ...args] };
  }
  return { command: bin, args };
}

type TurnPayload = {
  kind?: string;
  delta?: string;
  resultType?: string;
  error?: { type?: string; code?: string; message?: string };
  turnPhase?: string;
  toolCallId?: unknown;
  toolName?: unknown;
  input?: unknown;
  result?: { success?: unknown; content?: unknown; error?: unknown } | null;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * Native tool events have two independent carriers:
 * - `model.streaming/tool_call` carries the tool input;
 * - `tool.updated/scheduled` strips it (`inputOmitted`, `inputRef: model_stream`)
 *   when the same toolCallId already streamed input.
 * Reading only one of them loses either the call or its arguments. Terminal
 * statuses come from ACP `completed`/`failed`; a native `error` frame is a
 * failure, while a non-zero command exit still reports `result.success: true`.
 */
function parseToolUpdate(payload: TurnPayload, type: string | undefined): TurnToolUpdate | undefined {
  const toolCallId = nonEmptyString(payload.toolCallId);
  if (!toolCallId) return undefined;
  const name = nonEmptyString(payload.toolName);
  const base = { toolCallId, ...(name ? { name } : {}) };
  if (type === 'model.streaming') {
    if (payload.kind !== 'tool_call') return undefined;
    return {
      sessionUpdate: 'tool_call',
      ...base,
      status: 'in_progress',
      ...(payload.input != null ? { rawInput: payload.input } : {}),
    };
  }
  switch (payload.kind) {
    case 'scheduled':
      // Real frames omit `input` here when model.streaming already sent it.
      return {
        sessionUpdate: 'tool_call',
        ...base,
        status: 'in_progress',
        ...(payload.input != null ? { rawInput: payload.input } : {}),
      };
    case 'started':
      return { sessionUpdate: 'tool_call_update', ...base, status: 'in_progress' };
    case 'result': {
      const failed = payload.result?.success === false;
      const content = payload.result?.content;
      const error = payload.result?.error;
      // An empty content next to a real error is not a useful rendering.
      const rawOutput =
        content != null && !(failed && content === '' && error != null)
          ? content
          : error != null
            ? formatZcodeTurnFailure(extractZcodeFailure(error))
            : undefined;
      return {
        sessionUpdate: 'tool_call_update',
        ...base,
        status: failed ? 'failed' : 'completed',
        ...(rawOutput != null ? { rawOutput } : {}),
      };
    }
    case 'error':
      return {
        sessionUpdate: 'tool_call_update',
        ...base,
        status: 'failed',
        rawOutput: formatZcodeTurnFailure(extractZcodeFailure(payload.error)),
      };
    default:
      // progress / batch / raw carry no tool identity the ACP consumer renders.
      return undefined;
  }
}

export function parseTurnEvent(msg: JsonRpc, sessionId: string): TurnEvent | undefined {
  if (msg.method !== 'session/event') return undefined;
  const params = (msg.params ?? {}) as { type?: string; payload?: TurnPayload; sessionId?: string };
  if (params.sessionId && params.sessionId !== sessionId) return undefined;
  const payload = params.payload ?? {};
  if (params.type === 'model.streaming' && payload.kind === 'text_delta' && payload.delta) {
    return { delta: payload.delta };
  }
  if (params.type === 'model.streaming' || params.type === 'tool.updated') {
    const toolUpdate = parseToolUpdate(payload, params.type);
    return toolUpdate ? { toolUpdate } : undefined;
  }
  if (params.type === 'turn.completed' || params.type === 'turn.terminal') {
    if (payload.resultType === 'cancelled') return { terminal: 'cancelled' };
    if (payload.resultType && payload.resultType !== 'success') {
      return { terminal: 'failed', failure: { code: payload.resultType } };
    }
    return { terminal: 'completed' };
  }
  if (params.type === 'turn.failed') {
    const nested = payload.error;
    return {
      terminal: 'failed',
      failure: {
        code: nested?.code ?? nested?.type,
        message: nested?.message,
      },
    };
  }
  return undefined;
}

const CREDENTIAL_KEY = 'ANTHROPIC_API_KEY|ZCODE_API_KEY|x-api-key|api[_-]?key|access[_-]?token|secret|authorization';

const SECRET_PATTERNS: readonly RegExp[] = [
  new RegExp(`"(?:${CREDENTIAL_KEY})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`, 'gi'),
  new RegExp(`'(?:${CREDENTIAL_KEY})'\\s*:\\s*'(?:\\\\.|[^'\\\\])*'`, 'gi'),
  new RegExp(`\\b(?:${CREDENTIAL_KEY})\\s*[:=]\\s*["']?[^\\s"']+`, 'gi'),
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-+=/]+\b/gi,
];

export function sanitizeZcodeFailureText(value: string): string {
  let out = value;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[redacted]');
  }
  out = out.replace(/\b(ANTHROPIC_API_KEY|ZCODE_API_KEY)\b/g, '[redacted-env]');
  out = out.replace(/[A-Za-z0-9+/_-]{48,}={0,2}/g, '[redacted]');
  return out.slice(0, 400);
}

export const ZCODE_STDERR_LINE_MAX = 4096;

/** Line-buffered stderr redaction so credentials split across pipe chunks cannot leak. */
export class ZcodeStderrRedactor {
  private buf = '';
  /** After an oversize logical line, ignore remaining fragments until newline. */
  private dropping = false;

  push(chunk: string): string[] {
    const lines: string[] = [];
    const data = this.buf + chunk;
    this.buf = '';
    let offset = 0;
    while (offset < data.length) {
      if (this.dropping) {
        const nl = data.indexOf('\n', offset);
        if (nl < 0) return lines.filter((line) => line.trim());
        offset = nl + 1;
        this.dropping = false;
        continue;
      }
      const nl = data.indexOf('\n', offset);
      if (nl >= 0) {
        lines.push(sanitizeZcodeFailureText(data.slice(offset, nl)));
        offset = nl + 1;
        continue;
      }
      const tail = data.slice(offset);
      if (tail.length > ZCODE_STDERR_LINE_MAX) {
        lines.push('[redacted-truncated]');
        this.dropping = true;
      } else {
        this.buf = tail;
      }
      break;
    }
    return lines.filter((line) => line.trim());
  }

  flush(): string | undefined {
    if (this.dropping) {
      this.dropping = false;
      this.buf = '';
      return undefined;
    }
    if (!this.buf) return undefined;
    const leftover = this.buf;
    this.buf = '';
    if (leftover.length > ZCODE_STDERR_LINE_MAX) return '[redacted-truncated]';
    const out = sanitizeZcodeFailureText(leftover).trim();
    return out || undefined;
  }
}

export function formatZcodeTurnFailure(failure: TurnFailure | undefined): string {
  const code = sanitizeZcodeFailureText(failure?.code?.trim() || 'turn.failed');
  const message = sanitizeZcodeFailureText(failure?.message?.trim() || 'ZCode turn failed');
  return `zcode ${code}: ${message}`;
}

export function extractZcodeFailure(error: unknown): TurnFailure {
  if (typeof error === 'string') return { message: error };
  if (error instanceof Error) return { code: error.name, message: error.message };
  if (!error || typeof error !== 'object') return { message: 'ZCode native error' };
  const rec = error as Record<string, unknown>;
  const nested = rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : rec;
  const code = nested.code ?? nested.type;
  const message = nested.message;
  return {
    code: typeof code === 'string' || typeof code === 'number' ? String(code) : undefined,
    message: typeof message === 'string' ? message : undefined,
  };
}

/**
 * The Hub catalog supplies a model token (e.g. GLM-5.2). The adapter binds it
 * to its own Anthropic provider; native provider/model or JSON selectors are
 * not catalog model IDs.
 */
export function readZcodeEnvModel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.includes('/')) return undefined;
  return trimmed;
}

/** ZCode account providers (OAuth plans) accepted by ZCODE_PROVIDER_ID. */
const ZCODE_ACCOUNT_PROVIDER_ID = /^account:(?:zai|bigmodel)-(?:start-plan|individual-coding-plan|team-coding-plan)$/;

/** Official GLM model IDs; account providers normalize catalog tokens like glm-5.3 to these. */
const ZCODE_OFFICIAL_GLM_MODELS = [
  'GLM-5.4',
  'GLM-5.3',
  'GLM-5.3-Flash',
  'GLM-5V-Turbo',
  'GLM-5.2',
  'GLM-5.1',
  'GLM-5.1-Highspeed',
  'GLM-5',
  'GLM-5-Turbo',
  'GLM-4.7',
  'GLM-4.7-FlashX',
  'GLM-4.7-Flash',
  'GLM-4.6',
  'GLM-4.5-Air',
  'GLM-4.5',
  'GLM-4.6V',
  'GLM-4.6V-Flash',
  'GLM-4.6V-FlashX',
  'GLM-4.1V-Thinking-FlashX',
  'GLM-4.1V-Thinking-Flash',
  'GLM-4-FlashX-250414',
  'GLM-4-Flash-250414',
  'GLM-4V-Flash',
];

/**
 * ZCODE_PROVIDER_ID selects the provider written into the generated provider
 * config: "anthropic" (default, API-key route) or a ZCode account provider
 * such as account:bigmodel-start-plan (OAuth credentials in the isolated home).
 */
export function readZcodeEnvProviderId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return 'anthropic';
  if (trimmed === 'anthropic' || ZCODE_ACCOUNT_PROVIDER_ID.test(trimmed)) return trimmed;
  return undefined;
}

export function isZcodeAccountProviderId(providerId: string): boolean {
  return providerId.startsWith('account:');
}

/** Mirror ZCode's migrateLegacyOfficialGlmModelId for account-provider model tokens. */
export function resolveZcodeModelId(providerId: string, raw: string | undefined): string | undefined {
  const modelId = readZcodeEnvModel(raw);
  if (!modelId || !isZcodeAccountProviderId(providerId)) return modelId;
  const canonical = ZCODE_OFFICIAL_GLM_MODELS.find((id) => id.toLowerCase() === modelId.toLowerCase());
  return canonical ?? modelId;
}

export function zcodeAccountCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveZcodeIsolatedHome(env), '.zcode', 'v2', 'credentials.json');
}

export function hasZcodeProviderCredential(env: NodeJS.ProcessEnv): boolean {
  const providerId = readZcodeEnvProviderId(env.ZCODE_PROVIDER_ID);
  if (providerId && isZcodeAccountProviderId(providerId)) {
    return existsSync(zcodeAccountCredentialsPath(env));
  }
  return Boolean(env.ANTHROPIC_API_KEY?.trim() || env.ZCODE_API_KEY?.trim());
}

export type ZcodeSpawnReadyResult = { ok: true; envModel: string } | { ok: false; error: Error };

export function diagnoseZcodeSpawnReady(env: NodeJS.ProcessEnv): ZcodeSpawnReadyResult {
  const providerId = readZcodeEnvProviderId(env.ZCODE_PROVIDER_ID);
  if (!providerId) {
    return {
      ok: false,
      error: new Error(
        'ZCode ACP skipped: ZCODE_PROVIDER_ID must be "anthropic" or a ZCode account provider such as account:bigmodel-start-plan.',
      ),
    };
  }
  const envModel = readZcodeEnvModel(env.ZCODE_MODEL);
  if (!envModel) {
    return {
      ok: false,
      error: new Error(
        'ZCode ACP skipped: ZCODE_MODEL must be a catalog model token such as GLM-5.2, not provider/model or native model JSON.',
      ),
    };
  }
  if (!hasZcodeProviderCredential(env)) {
    if (isZcodeAccountProviderId(providerId)) {
      return {
        ok: false,
        error: new Error(
          `ZCode ACP skipped: account provider ${providerId} requires ZCode OAuth credentials at ${zcodeAccountCredentialsPath(env)}. Sign in with zcode login inside the isolated app-server home.`,
        ),
      };
    }
    return {
      ok: false,
      error: new Error(
        'ZCode ACP skipped: no provider credential. Bind a Hub API-key account to @zcode, or export ANTHROPIC_API_KEY before starting Hub. Hub uses an isolated app-server home; do not write the user ~/.zcode.',
      ),
    };
  }
  return { ok: true, envModel: resolveZcodeModelId(providerId, envModel) ?? envModel };
}

export function resolveZcodeIsolatedHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CAT_CAFE_ZCODE_HOME?.trim();
  if (override) return override;
  const catCafeHome = env.CAT_CAFE_HOME?.trim();
  const root = catCafeHome || join(env.HOME?.trim() || homedir(), '.cat-cafe');
  return join(root, 'zcode', 'app-server-home');
}

export function ensureZcodeIsolatedHome(
  home: string,
  parent: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    chmodSync(home, 0o700);
  } catch {
    /* best-effort on platforms that ignore mode */
  }
  removeLegacyZcodeKeychainMapping(home, parent, platform);
  ensureZcodeHostHomeTools(home, parent, platform);
  return home;
}

function hostHomeDir(parent: NodeJS.ProcessEnv): string {
  return parent.HOME?.trim() || homedir();
}

/**
 * Tools that must run with the host HOME even though the app-server itself is
 * confined to the isolated home.
 *
 * `git` needs it because Git resolves `~/.gitconfig`, `includeIf "gitdir:~/..."`
 * and custom-XDG globals through HOME, and its credential helper is the host's
 * own `gh`. `gh` needs it because on macOS the OAuth token lives in
 * `$HOME/Library/Keychains/login.keychain-db` (hosts.yml stores no token), so an
 * isolated HOME makes `gh` report "token invalid" even with GH_CONFIG_DIR. Both
 * therefore get exactly the environment an ordinary cat shell has.
 */
const ZCODE_HOST_HOME_TOOLS = ['git', 'gh'] as const;

/** Directory holding the host-HOME shims; prepended to the member's PATH. */
export function zcodeHostHomeToolsDir(isolatedHome: string): string {
  return join(isolatedHome, 'host-home-bin');
}

function singleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

let shimPublishSeq = 0;

/**
 * Replace `file` with `body` without truncating it in place. The temporary file
 * is created exclusively inside the same private directory and renamed over the
 * target, so a concurrent reader sees either the complete old file or the
 * complete new one. A symlink at the target is replaced, never written through;
 * an identical executable regular file is left untouched so an in-use shim
 * keeps its inode, while a same-content non-executable copy is republished.
 */
function publishPrivateToolFile(file: string, body: string): void {
  try {
    // Skip only a regular, executable file with this exact content: a symlink
    // or a mode that no longer runs must be replaced by rename, not trusted as
    // our own output (Astra 6.3 review round 4, 2026-12-12).
    const entry = lstatSync(file);
    if (entry.isFile() && (entry.mode & 0o111) !== 0 && readFileSync(file, 'utf8') === body) return;
  } catch {
    // Missing, unreadable or dangling: publish a fresh copy.
  }
  shimPublishSeq += 1;
  const tmp = `${file}.tmp-${process.pid}-${shimPublishSeq}`;
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o755, flag: 'wx' });
    chmodSync(tmp, 0o755);
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file was never created or has already been renamed.
    }
    throw error;
  }
}

/**
 * The shim body deliberately carries no preparation-time tool path. The real
 * executable is resolved from the PATH this shim is actually started with:
 * registration preparation and the real spawn can see different PATHs (the
 * member spawn env adds the repository guarded gh that the API process does not
 * have), and a later preparation must never redirect a member already running.
 * Both call sites therefore publish identical bytes.
 *
 * The shim directory is removed from *every* PATH position before delegating.
 * npm prepends `node_modules/.bin`, so a first-entry-only strip would leave the
 * shim behind; the host `gh` is itself a guarded wrapper that re-resolves `gh`
 * through PATH, and a leftover shim recurses into it forever (observed: a
 * silent hang with no output, not an error). Other entries keep their order.
 */
function zcodeHostHomeShimBody(tool: string, shimDir: string, hostHome: string): string {
  return [
    '#!/bin/sh',
    `# Generated by Clowder AI: ${tool} keeps the host HOME so Git identity,`,
    '# gh auth and the macOS login keychain behave as in an ordinary cat shell.',
    '# The real tool is resolved from this process own PATH at run time; no',
    '# preparation-time path is baked in, so a later preparation cannot redirect',
    '# a member already running. This directory is removed from every PATH',
    '# position first (npm prepends node_modules/.bin, and the guarded host gh',
    '# re-resolves `gh`, so a leftover shim would recurse forever).',
    `shim_dir=${singleQuote(shimDir)}`,
    `tool=${singleQuote(tool)}`,
    `host_home=${singleQuote(hostHome)}`,
    '',
    'path_without_shim_dir() {',
    '  _cafe_rest=$PATH',
    '  _cafe_out=',
    '  _cafe_count=0',
    '  while [ -n "$_cafe_rest" ]; do',
    '    case $_cafe_rest in',
    '      *:*) _cafe_item=${_cafe_rest%%:*}; _cafe_rest=${_cafe_rest#*:} ;;',
    '      *) _cafe_item=$_cafe_rest; _cafe_rest= ;;',
    '    esac',
    '    _cafe_compare=$_cafe_item',
    '    while [ -n "$_cafe_compare" ] && [ "${_cafe_compare%/}" != "$_cafe_compare" ]; do',
    '      _cafe_compare=${_cafe_compare%/}',
    '    done',
    '    if [ "$_cafe_compare" != "$shim_dir" ]; then',
    '      if [ "$_cafe_count" -eq 0 ]; then _cafe_out=$_cafe_item; else _cafe_out=$_cafe_out:$_cafe_item; fi',
    '      _cafe_count=$((_cafe_count + 1))',
    '    fi',
    '    [ -n "$_cafe_rest" ] || break',
    '  done',
    '  PATH=$_cafe_out',
    '  export PATH',
    '}',
    '',
    'find_real_tool() {',
    '  _cafe_rest=$PATH',
    '  while [ -n "$_cafe_rest" ]; do',
    '    case $_cafe_rest in',
    '      *:*) _cafe_item=${_cafe_rest%%:*}; _cafe_rest=${_cafe_rest#*:} ;;',
    '      *) _cafe_item=$_cafe_rest; _cafe_rest= ;;',
    '    esac',
    '    if [ -n "$_cafe_item" ] && [ -f "$_cafe_item/$tool" ] && [ -x "$_cafe_item/$tool" ]; then',
    '      printf %s "$_cafe_item/$tool"',
    '      return 0',
    '    fi',
    '    [ -n "$_cafe_rest" ] || break',
    '  done',
    '  return 1',
    '}',
    '',
    'path_without_shim_dir',
    'real_tool=$(find_real_tool) || {',
    '  echo "clowder: no real $tool on PATH outside $shim_dir" >&2',
    '  exit 127',
    '}',
    'HOME=$host_home',
    'USERPROFILE=$host_home',
    'export HOME USERPROFILE',
    'exec "$real_tool" "$@"',
    '',
  ].join('\n');
}

/**
 * Write `git`/`gh` wrappers that restore the host HOME for their own process
 * tree. ZCode pins `PATH` into its shell snapshot from the spawn environment
 * (`export PATH=<spawn PATH>` is the last line it writes), so this directory
 * survives shell init; absolute-path invocations are the only ones that bypass
 * it. The wrappers resolve the real tool when they run, so a tool absent from
 * one preparation PATH still works when the member spawn PATH has it, and a
 * missing tool fails loudly (exit 127) instead of baking a broken `exec` target
 * into the shared shim.
 */
export function ensureZcodeHostHomeTools(
  isolatedHome: string,
  parent: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const shimDir = zcodeHostHomeToolsDir(isolatedHome);
  if (platform === 'win32') return shimDir;
  ensurePrivateShimDirectory(shimDir);
  const hostHome = hostHomeDir(parent);
  for (const tool of ZCODE_HOST_HOME_TOOLS) {
    publishPrivateToolFile(join(shimDir, tool), zcodeHostHomeShimBody(tool, shimDir, hostHome));
  }
  return shimDir;
}

/**
 * Own only a real private directory. A link (or any non-directory) at this
 * exact path is not ours: its target and contents stay untouched, and the
 * member fails closed instead of chmod-ing and publishing host-HOME shims
 * through someone else's directory (Astra 6.3 review round 4, 2026-12-12).
 */
function ensurePrivateShimDirectory(shimDir: string): void {
  let entry: ReturnType<typeof lstatSync> | undefined;
  try {
    entry = lstatSync(shimDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(shimDir, { recursive: true, mode: 0o700 });
    entry = lstatSync(shimDir);
  }
  if (!entry.isDirectory()) {
    throw new Error(
      `ZCode host tool directory ${shimDir} is not a private directory` +
        `${entry.isSymbolicLink() ? ' (symbolic link)' : ''}; refusing to publish host HOME shims.`,
    );
  }
  try {
    chmodSync(shimDir, 0o700);
  } catch {
    /* best-effort on platforms that ignore mode */
  }
}

/**
 * The host-HOME shims give gh/git the host's own HOME, so they resolve the
 * login keychain themselves and the previous isolated-HOME keychain mapping is
 * dead weight. Remove only mappings this repository created: the old
 * whole-Keychains-directory link and the later single login-keychain link,
 * both recognized by their exact target. Foreign links, real directories and
 * their data are never touched.
 *
 * The whole-directory check runs before any host-file probe: a host without
 * `login.keychain-db` must still lose the old whole-store link instead of
 * keeping it forever (Astra 6.3 review, 2026-12-12).
 */
export function removeLegacyZcodeKeychainMapping(
  isolatedHome: string,
  parent: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'darwin') return;
  const hostKeychains = join(hostHomeDir(parent), 'Library', 'Keychains');
  const keychainsDir = join(isolatedHome, 'Library', 'Keychains');
  const pointsAt = (linkPath: string, expectedTarget: string): boolean => {
    try {
      if (!lstatSync(linkPath).isSymbolicLink()) return false;
      return resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(expectedTarget);
    } catch {
      return false;
    }
  };
  try {
    const entry = lstatSync(keychainsDir);
    if (entry.isSymbolicLink()) {
      if (pointsAt(keychainsDir, hostKeychains)) unlinkSync(keychainsDir);
      return;
    }
    if (!entry.isDirectory()) return;
  } catch {
    return; // absent
  }
  // Previous parity build: a real Keychains directory holding one file link.
  const loginLink = join(keychainsDir, 'login.keychain-db');
  if (pointsAt(loginLink, join(hostKeychains, 'login.keychain-db'))) {
    try {
      unlinkSync(loginLink);
    } catch {
      // A leftover link is harmless: gh/git no longer read this isolated home.
      // Stay bootable instead of failing the spawn over cleanup.
    }
  }
}

/**
 * ZCode's Anthropic SDK treats baseURL like `https://api.anthropic.com/v1`
 * and appends `/messages`. Claude-Code-style docs omit `/v1`; that 404s here.
 */
export function normalizeZcodeAnthropicBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const noSlash = trimmed.replace(/\/+$/, '');
  if (/\/v1$/i.test(noSlash)) return noSlash;
  if (/\/api\/anthropic$/i.test(noSlash)) return `${noSlash}/v1`;
  return noSlash;
}

export function zcodeAppServerEnv(parent: NodeJS.ProcessEnv, isolatedHome: string): NodeJS.ProcessEnv {
  const anthropicBaseUrl = normalizeZcodeAnthropicBaseUrl(parent.ANTHROPIC_BASE_URL);
  const hostToolsDir = zcodeHostHomeToolsDir(isolatedHome);
  // The app-server keeps an isolated HOME because that is the only thing that
  // keeps it away from the host's own ZCode user config: the CLI resolves its
  // user config and session DB from `homedir()` (`$HOME/.zcode/cli/...`), and
  // `ZCODE_DATA_BASE_DIR` / `ZCODE_HOME` do not redirect that lookup. With the
  // host HOME inherited the member spawns the operator's desktop MCP servers
  // from `~/.zcode/cli/config.json` (verified: computer-use + node_repl canaries
  // actually start). Model accounts and session data stay isolated the same way:
  // `ZCODE_STORAGE_DIR`/`ZCODE_SESSION_DB_PATH` both resolve `homedir()/.zcode`
  // when unset, so clearing them is safe *only* because HOME is isolated.
  //
  // Host tool parity is restored for git/gh by `zcodeHostHomeTools` shims on
  // PATH, not by HOME: that keeps `~` anchored at the host for Git identity,
  // `includeIf` and the macOS login keychain. XDG is inherited unchanged so a
  // custom host `XDG_CONFIG_HOME` keeps resolving to the host's git/gh config.
  return {
    ...parent,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    PATH: parent.PATH ? `${hostToolsDir}:${parent.PATH}` : hostToolsDir,
    ZCODE_DATA_BASE_DIR: isolatedHome,
    // The helper/computer-use home resolves `ZCODE_HOME || $HOME/.zcode`; keep
    // it inside the isolated tree instead of defaulting into the host store.
    ZCODE_HOME: join(isolatedHome, '.zcode'),
    ZCODE_STORAGE_DIR: undefined,
    ZCODE_LOG_DIR: undefined,
    // When set, the CLI prepends its own preinstalled-tools directory to PATH
    // and would shadow the host-HOME shims above.
    ZCODE_PREINSTALLED_TOOLS_AVAILABLE: undefined,
    // These belong to the selected native child, not the desktop parent.
    // In particular, an inherited bundled-refresh path could make the CLI
    // write to the official read-only provider file used by the Hub.
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: undefined,
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: undefined,
    ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: undefined,
    // No read-only gh carrier: the member runs the ordinary guarded gh from
    // PATH, exactly like every other cat.
    CAT_CAFE_GH_READ_CARRIER: undefined,
    ...(anthropicBaseUrl ? { ANTHROPIC_BASE_URL: anthropicBaseUrl } : {}),
  };
}

export function zcodeWorkspace(cwd: string): { workspacePath: string; workspaceKey: string } {
  return { workspacePath: cwd, workspaceKey: cwd };
}

export function readZcodeSessionId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const rec = result as Record<string, unknown>;
  const session = rec.session;
  if (session && typeof session === 'object') {
    const sessionId = (session as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === 'string' && sessionId.trim()) return sessionId;
  }
  return typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId : undefined;
}
