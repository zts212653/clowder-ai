/** Read-only credential presence checks. No runtime spawn, network call or secret projection. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

export interface ClientAuthDeps {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
}

export interface ClientAuthResult {
  hasApiKey: boolean;
  authenticated: boolean;
  /**
   * True when an env API key, a verified native credential, or a substantive
   * local credential/model file exists. An empty config directory is NOT
   * configured; leftover non-empty config still counts so callers can surface
   * it as stale when the CLI binary is gone.
   */
  configured: boolean;
  /** The source is intentionally descriptive only; no credential value is returned. */
  authType: 'environment' | 'native' | 'none';
  accountRef?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function readText(path: string, deps: ClientAuthDeps): string {
  return (deps.readFile ?? ((file) => readFileSync(file, 'utf8')))(path);
}

function openCodeDataDir(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  return (
    env.OPENCODE_DATA_DIR?.trim() ||
    // OpenCode uses xdg-basedir's data directory on every platform. Keep the
    // default aligned with the CLI (`~/.local/share`); only XDG_DATA_HOME or
    // the explicit test/runtime override changes it.
    (xdg ? join(xdg, 'opencode') : join(home, '.local', 'share', 'opencode'))
  );
}

/** Fixed metadata candidates per client. No directory scan or runtime spawn. */
function getLocalConfigFiles(client: string, home: string, env: NodeJS.ProcessEnv): string[] {
  if (client === 'claude') {
    const dir = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
    return [join(dir, '.credentials.json'), join(dir, 'settings.json'), join(dir, 'settings.local.json')];
  }
  if (client === 'codex') {
    const dir = env.CODEX_HOME?.trim() || join(home, '.codex');
    return [join(dir, 'auth.json'), join(dir, 'config.toml')];
  }
  if (client === 'gemini') {
    const dir = join(home, '.gemini');
    return [join(dir, 'oauth_creds.json'), join(dir, 'settings.json'), join(dir, 'google_accounts.json')];
  }
  if (client === 'opencode') {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim();
    const configDir = xdgConfig ? join(xdgConfig, 'opencode') : join(home, '.config', 'opencode');
    const dataDir = openCodeDataDir(home, env);
    return [
      join(dataDir, 'auth.json'),
      join(dataDir, 'opencode.json'),
      join(configDir, 'opencode.json'),
      join(configDir, 'opencode.jsonc'),
      join(configDir, 'config.json'),
    ];
  }
  if (client === 'kimi') {
    // Kimi Code's native home. Retired `~/.kimi` token files are deliberately
    // not evidence of a current install/login (see detectClientAuth below).
    const dir = env.KIMI_CODE_HOME?.trim() || join(home, '.kimi-code');
    return [join(dir, 'config.toml'), join(dir, 'credentials', 'kimi-code.json')];
  }
  return [];
}

function hasSubstantiveContent(path: string, content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (/\.jsonc?$/i.test(path)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null) return false;
      if (Array.isArray(parsed)) return parsed.length > 0;
      if (typeof parsed === 'object') return Object.keys(parsed as Record<string, unknown>).length > 0;
      return false;
    } catch {
      // Corrupt non-empty leftover config still signals local config residue.
      return true;
    }
  }
  if (/\.toml$/i.test(path)) {
    try {
      return Object.keys(parseToml(trimmed)).length > 0;
    } catch {
      return true;
    }
  }
  return true;
}

function hasSubstantiveConfigFile(path: string, deps: ClientAuthDeps): boolean {
  try {
    return hasSubstantiveContent(path, readText(path, deps));
  } catch {
    return false;
  }
}

/**
 * Whether the client's config home holds real credential/model content rather
 * than an empty shell directory. Read-only and spawn-free.
 */
export function hasSubstantiveClientConfig(client: string, deps: ClientAuthDeps = {}): boolean {
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  return getLocalConfigFiles(client, home, env).some((path) => hasSubstantiveConfigFile(path, deps));
}

function hasOpenCodeNativeAuth(home: string, env: NodeJS.ProcessEnv, deps: ClientAuthDeps): boolean {
  const dataDir = openCodeDataDir(home, env);
  try {
    const parsed = record(JSON.parse(readText(join(dataDir, 'auth.json'), deps)));
    return (
      !!parsed &&
      Object.values(parsed).some((value) => {
        const entry = record(value);
        if (!entry) return false;
        const type = entry.type;
        if (type !== 'oauth' && type !== 'api' && type !== 'wellknown') return false;
        const oauth = record(entry.oauth);
        const api = record(entry.api);
        const wellknown = record(entry.wellknown);
        const access = nonEmpty(oauth?.access) || nonEmpty(oauth?.access_token) || nonEmpty(entry.access);
        const refresh = nonEmpty(oauth?.refresh) || nonEmpty(oauth?.refresh_token) || nonEmpty(entry.refresh);
        const apiKey = nonEmpty(api?.key) || nonEmpty(wellknown?.key) || nonEmpty(entry.key);
        return type === 'api' || type === 'wellknown'
          ? apiKey
          : type === 'oauth'
            ? access && refresh
            : access && refresh;
      })
    );
  } catch {
    return false;
  }
}

/**
 * Codex can be authenticated without auth.json or OPENAI_API_KEY. In that
 * mode the CLI reads a bearer value from the provider selected by
 * `model_provider` in config.toml. Keep the lookup scoped to that provider:
 * an unused provider entry must never make the active CLI look authenticated.
 */
function hasCodexConfigAuth(configPath: string, deps: ClientAuthDeps): boolean {
  try {
    const parsed = record(parseToml(readText(configPath, deps)));
    const providerName = parsed?.model_provider;
    if (!nonEmpty(providerName)) return false;
    const providers = record(parsed?.model_providers);
    const provider = record(providers?.[providerName as string]);
    return nonEmpty(provider?.base_url) && nonEmpty(provider?.experimental_bearer_token);
  } catch {
    return false;
  }
}

function getCredentialPath(client: string, home: string, env: NodeJS.ProcessEnv, codexHome: string): string | null {
  if (client === 'claude') return join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'), '.credentials.json');
  if (client === 'codex') return join(codexHome, 'auth.json');
  if (client === 'gemini') return join(home, '.gemini', 'oauth_creds.json');
  return null;
}

function hasClaudeSettingsApiAuth(home: string, env: NodeJS.ProcessEnv, deps: ClientAuthDeps): boolean {
  try {
    const settings = record(
      JSON.parse(readText(join(env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'), 'settings.json'), deps)),
    );
    const configured = record(settings?.env);
    return ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].some((key) => nonEmpty(configured?.[key]));
  } catch {
    return false;
  }
}

function hasJsonAuth(client: string, parsed: Record<string, unknown> | null): boolean {
  const tokens = record(client === 'claude' ? parsed?.claudeAiOauth : client === 'codex' ? parsed?.tokens : parsed);
  if (client === 'claude') return nonEmpty(tokens?.accessToken) && nonEmpty(tokens?.refreshToken);
  return nonEmpty(tokens?.access_token) && nonEmpty(tokens?.refresh_token);
}

type ClientAuthEvidence = Omit<ClientAuthResult, 'configured'>;

function detectClientAuthEvidence(client: string, envKey: string, deps: ClientAuthDeps): ClientAuthEvidence {
  const env = deps.env ?? process.env;
  const hasApiKey = nonEmpty(env[envKey]) || (client === 'gemini' && nonEmpty(env.GEMINI_API_KEY));
  if (hasApiKey) {
    return {
      hasApiKey: true,
      authenticated: true,
      authType: 'environment',
      accountRef: client === 'claude' ? 'claude' : client,
    } satisfies ClientAuthEvidence;
  }
  const home = deps.homeDir ?? homedir();
  if (client === 'claude' && hasClaudeSettingsApiAuth(home, env, deps)) {
    return {
      hasApiKey: false,
      authenticated: true,
      authType: 'native',
      accountRef: 'claude',
    } satisfies ClientAuthEvidence;
  }
  // These must match the CLI's runtime home, not the quota panel's optional account override.
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');
  const path = getCredentialPath(client, home, env, codexHome);
  if (!path) {
    // Kimi Code exposes no read-only login status. Retired ~/.kimi token files
    // are not evidence of a current Kimi Code login; leave it unverified here.
    const authenticated = client === 'opencode' ? hasOpenCodeNativeAuth(home, env, deps) : false;
    return {
      hasApiKey: false,
      authenticated,
      authType: authenticated ? 'native' : 'none',
      ...(authenticated ? { accountRef: client } : {}),
    } satisfies ClientAuthEvidence;
  }
  try {
    const parsed = record(JSON.parse(readText(path, deps)));
    const authenticated = hasJsonAuth(client, parsed);
    if (authenticated || client !== 'codex') {
      return {
        hasApiKey: false,
        authenticated,
        authType: authenticated ? 'native' : 'none',
        ...(authenticated ? { accountRef: client } : {}),
      } satisfies ClientAuthEvidence;
    }
    const configAuthenticated = hasCodexConfigAuth(join(codexHome, 'config.toml'), deps);
    return {
      hasApiKey: false,
      authenticated: configAuthenticated,
      authType: configAuthenticated ? 'native' : 'none',
      ...(configAuthenticated ? { accountRef: client } : {}),
    } satisfies ClientAuthEvidence;
  } catch {
    if (client === 'codex') {
      const configAuthenticated = hasCodexConfigAuth(join(codexHome, 'config.toml'), deps);
      return {
        hasApiKey: false,
        authenticated: configAuthenticated,
        authType: configAuthenticated ? 'native' : 'none',
        ...(configAuthenticated ? { accountRef: client } : {}),
      } satisfies ClientAuthEvidence;
    }
    return { hasApiKey: false, authenticated: false, authType: 'none' } satisfies ClientAuthEvidence;
  }
}

export function detectClientAuth(client: string, envKey: string, deps: ClientAuthDeps = {}): ClientAuthResult {
  const evidence = detectClientAuthEvidence(client, envKey, deps);
  const env = deps.env ?? process.env;
  const home = deps.homeDir ?? homedir();
  const configured =
    evidence.hasApiKey || evidence.authenticated || hasSubstantiveClientConfig(client, { ...deps, env, homeDir: home });
  return { ...evidence, configured };
}
