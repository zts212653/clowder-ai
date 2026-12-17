import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { resolveCatCafeDataRoot } from '../../utils/cli-process-ownership.js';
import { isPathUnderRoots } from '../../utils/project-path.js';
import type { RuntimeProviderProfile } from '../account-resolver.js';
import { resolveAccountWriteRoot } from '../account-store-topology.js';
import { hardenWin32PrivateDirectoryAcl } from '../win32-fs-security.js';

const managedBaseUrl = 'https://api.kimi.com/coding/v1';
const managedProvider = 'kimi-code';
const modelRoute = z.object({
  provider: z.literal(managedProvider),
  model: z.string().min(1),
  max_context_size: z.number().int().positive().optional(),
  max_output_size: z.number().int().positive().optional(),
});
const configSchema = z.object({
  providers: z.object({
    'kimi-code': z.object({
      type: z.literal('kimi'),
      base_url: z.string(),
      oauth: z.object({ storage: z.literal('file'), key: z.enum(['oauth/kimi-code', 'kimi-code']) }),
    }),
  }),
  models: z.record(z.unknown()),
});
const credentialSchema = z
  .object({ access_token: z.string().optional(), refresh_token: z.string().optional() })
  .refine(({ access_token, refresh_token }) => !!(access_token?.trim() || refresh_token?.trim()));

/** Account enrollment points the official login at this dedicated, Host-listed home. */
export function kimiManagedOAuthHome(projectRoot: string, accountRef: string): string {
  const ownerRoot = resolveAccountWriteRoot(projectRoot);
  const key = createHash('sha256')
    .update(JSON.stringify([resolve(ownerRoot), accountRef]))
    .digest('hex');
  return join(resolveCatCafeDataRoot(), 'kimi-oauth-accounts', key);
}

/** Keep managed credential stores exclusive to Host-dispatched, serialized operations. */
export function isKimiManagedOAuthDirectory(home: string): boolean {
  const parent = join(resolveCatCafeDataRoot(), 'kimi-oauth-accounts');
  if (isPathUnderRoots(resolve(home), [parent])) return true;
  try {
    return isPathUnderRoots(realpathSync(home), [realpathSync(parent)]);
  } catch {
    return false;
  }
}

export function prepareKimiManagedOAuthHome(projectRoot: string, accountRef: string): string {
  const home = kimiManagedOAuthHome(projectRoot, accountRef);
  const parent = dirname(home);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (realpathSync(parent) !== parent) throw new Error('kimi_managed_oauth_home_required');
  mkdirSync(home, { mode: 0o700 });
  hardenWin32PrivateDirectoryAcl(home);
  return home;
}

export function assertKimiManagedOAuthHome(home: string): void {
  if (
    !isAbsolute(home) ||
    !/^[a-f0-9]{64}$/.test(basename(home)) ||
    basename(dirname(home)) !== 'kimi-oauth-accounts' ||
    !lstatSync(home).isDirectory() ||
    realpathSync(home) !== home
  )
    throw new Error('kimi_managed_oauth_home_required');
}

type KimiOAuthProfile = Pick<
  RuntimeProviderProfile,
  'id' | 'client' | 'authType' | 'syntheticNative' | 'apiKey' | 'baseUrl' | 'envVars'
>;

export function configuredKimiManagedOAuthHome(projectRoot: string, profile: KimiOAuthProfile): string | undefined {
  const configured = profile.envVars?.KIMI_CODE_HOME;
  const expected = kimiManagedOAuthHome(projectRoot, profile.id);
  if (
    profile.client !== 'kimi' ||
    profile.authType !== 'oauth' ||
    profile.syntheticNative ||
    profile.apiKey ||
    profile.baseUrl ||
    !configured ||
    !isAbsolute(configured) ||
    resolve(configured) !== expected ||
    Object.keys(profile.envVars ?? {}).some((key) => key !== 'KIMI_CODE_HOME')
  )
    return;
  return expected;
}

export function findKimiManagedOAuthHome(projectRoot: string, profile: KimiOAuthProfile): string | undefined {
  const home = configuredKimiManagedOAuthHome(projectRoot, profile);
  if (!home) return;
  try {
    assertKimiManagedOAuthHome(home);
    return home;
  } catch {
    return undefined;
  }
}

export async function readKimiManagedOAuthLaunch(home: string, model: string) {
  const credentialDir = join(home, 'credentials');
  const credentialFile = join(credentialDir, 'kimi-code.json');
  const configPath = join(home, 'config.toml');
  const [physicalCredentials, physicalFile, physicalConfig, configInfo, credentialInfo] = await Promise.all([
    realpath(credentialDir),
    realpath(credentialFile),
    realpath(configPath),
    stat(configPath),
    stat(credentialFile),
  ]);
  if (
    physicalCredentials !== credentialDir ||
    physicalFile !== credentialFile ||
    physicalConfig !== configPath ||
    !configInfo.isFile() ||
    configInfo.size > 2 * 1024 * 1024 ||
    !credentialInfo.isFile() ||
    credentialInfo.size > 262_144
  )
    throw new Error('kimi_managed_oauth_home_required');
  const [configText, credentials] = await Promise.all([readFile(configPath, 'utf8'), readFile(credentialFile)]);
  let config;
  try {
    config = configSchema.parse(parse(configText));
  } catch {
    throw new Error('kimi_managed_oauth_route_unavailable');
  }
  const route = modelRoute.safeParse(config.models[model]);
  if (!route.success || config.providers[managedProvider].base_url.replace(/\/+$/, '') !== managedBaseUrl)
    throw new Error('kimi_managed_oauth_route_unavailable');
  try {
    credentialSchema.parse(JSON.parse(credentials.toString('utf8')));
  } catch {
    throw new Error('kimi_managed_oauth_login_required');
  }
  return {
    credentialDir,
    credentialVersion: createHash('sha256').update(credentials).digest('hex'),
    launchConfig: [
      `[models.${JSON.stringify(model)}]`,
      `provider = "${managedProvider}"`,
      `model = ${JSON.stringify(route.data.model)}`,
      'protocol = "openai"',
      'capabilities = ["tool_use", "dynamically_loaded_tools"]',
      ...(route.data.max_context_size ? [`max_context_size = ${route.data.max_context_size}`] : []),
      ...(route.data.max_output_size ? [`max_output_size = ${route.data.max_output_size}`] : []),
      `[providers.${managedProvider}]`,
      'type = "kimi"',
      `base_url = "${managedBaseUrl}"`,
      `[providers.${managedProvider}.oauth]`,
      'storage = "file"',
      'key = "oauth/kimi-code"',
      '',
    ].join('\n'),
  };
}

/**
 * Kimi 2.6.3 omits cross-process refresh locking on Windows. Hold the lease until the client exits.
 * After an abnormal Host exit,
 * recover the lock offline only after confirming the owning Host and native clients have stopped.
 */
export async function acquireKimiOAuthRefreshLease(home: string, signal: AbortSignal): Promise<() => Promise<void>> {
  signal.throwIfAborted();
  const path = join(home, '.clowder-oauth-refresh.lock');
  const file = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('kimi_managed_oauth_busy');
    throw error;
  });
  return async () => {
    await file.close();
    await unlink(path);
  };
}
