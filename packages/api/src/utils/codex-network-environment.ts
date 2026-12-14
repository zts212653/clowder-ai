import { isIP } from 'node:net';
import { createModuleLogger } from '../infrastructure/logger.js';
import { buildChildEnv } from './cli-spawn.js';
import { readWindowsSystemProxy, type WindowsSystemProxy } from './windows-system-proxy.js';

const log = createModuleLogger('codex-network');

const proxyEnvKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const;

function mergeProxyExceptions(exceptions: readonly string[]) {
  return [
    ...new Map([...exceptions, 'localhost', '127.0.0.1', '::1'].map((entry) => [entry.toLowerCase(), entry])).values(),
  ].join(',');
}

/** Keep network settings from the selected, revalidated account. Callback data carries no routing authority. */
export function codexAccountProxyEnvironment(env: Readonly<Record<string, string>> = {}, loopback = false) {
  const names = Object.keys(env).sort();
  const selected = Object.fromEntries(
    proxyEnvKeys.flatMap((key) => {
      const alias = names.find((name) => name.toUpperCase() === key);
      const value = env[key] ?? env[key.toLowerCase()] ?? (alias === undefined ? undefined : env[alias]);
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
  const exceptions = names
    .filter((name) => name.toUpperCase() === 'NO_PROXY')
    .flatMap((name) => env[name].split(','))
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .sort();
  if (loopback || exceptions.length || Object.values(selected).some(Boolean)) {
    selected.NO_PROXY = mergeProxyExceptions(exceptions);
    if (process.platform !== 'win32') selected.no_proxy = selected.NO_PROXY;
  }
  return selected;
}

export function sameCodexAccountProxyEnvironment(
  first: Readonly<Record<string, string>> | undefined,
  second: Readonly<Record<string, string>> | undefined,
) {
  return [...proxyEnvKeys, 'NO_PROXY'].every((key) => first?.[key] === second?.[key]);
}

/** Pure projection of an already composed child environment; no provider/config authority. */
export function deriveCodexNetworkEnvironment(
  input: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  systemProxy?: WindowsSystemProxy | null,
) {
  const aliases = Object.entries(input).filter(([key]) => key.toUpperCase() === 'NO_PROXY');
  const existing = aliases.flatMap(([, value]) =>
    (value ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
  let exceptions = existing;
  if (!existing.length && platform === 'win32') {
    if (systemProxy === undefined) return { env: { ...input }, diagnostic: 'windows_system_proxy_not_read' };
    if (systemProxy === null) return { env: { ...input }, diagnostic: 'windows_system_proxy_read_failed' };
    if (systemProxy.hasPac) return { env: { ...input }, diagnostic: 'windows_pac_wpad_unsupported' };
    exceptions = systemProxy.enabled
      ? systemProxy.proxyOverride
          .split(';')
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [];
    // WinINET hostnames are exact; NO_PROXY domains also match subdomains.
    // Only IPv4 literals and the loopback names already added below are safe.
    if (exceptions.some((entry) => isIP(entry) !== 4 && entry !== '::1' && entry.toLowerCase() !== 'localhost'))
      return { env: { ...input }, diagnostic: 'windows_proxy_override_unsupported' };
  }
  const env = Object.fromEntries(Object.entries(input).filter(([key]) => key.toUpperCase() !== 'NO_PROXY'));
  env.NO_PROXY = mergeProxyExceptions(exceptions);
  if (platform !== 'win32') env.no_proxy = env.NO_PROXY;
  return { env, diagnostic: existing.length ? 'environment_exceptions' : 'loopback_added' };
}

/** Called after account/MCP/callback overlays, before selecting any carrier. */
export async function prepareCodexEnvironment(
  overrides: Record<string, string | null>,
  options: { workingDirectory?: string; inheritParentEnv?: boolean; bindExecutionOwner?: boolean } = {},
): Promise<Record<string, string>> {
  const base = buildChildEnv(overrides, {
    workingDirectory: options.workingDirectory,
    inheritParentEnv: options.inheritParentEnv,
    bindExecutionOwner: options.bindExecutionOwner,
  });
  // Plugin-native minimal environments do not acquire host system policy.
  if (options.inheritParentEnv === false)
    return Object.fromEntries(
      Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  const hasExceptions = Object.entries(base).some(
    ([key, value]) => key.toUpperCase() === 'NO_PROXY' && value?.split(',').some((entry) => entry.trim()),
  );
  const system = process.platform === 'win32' && !hasExceptions ? await readWindowsSystemProxy() : undefined;
  const result = deriveCodexNetworkEnvironment(base, process.platform, system);
  if (result.diagnostic.startsWith('windows_'))
    log.warn({ reason: result.diagnostic }, 'Proxy environment preserved; automatic loopback bypass unavailable');
  return Object.fromEntries(
    Object.entries(result.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
