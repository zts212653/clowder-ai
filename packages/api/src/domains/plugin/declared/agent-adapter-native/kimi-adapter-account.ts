import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import {
  findKimiManagedOAuthHome,
  readKimiManagedOAuthLaunch,
} from '../../../../config/native-accounts/kimi-managed-oauth.js';
import { writeFileAtomic } from '../../../../config/write-file-atomic.js';
import { resolveCatCafeDataRoot } from '../../../../utils/cli-process-ownership.js';
import { resolveKimiRuntimePaths } from '../../../../utils/kimi-cli-runtime.js';
import { providerProfileAccountSnapshot } from '../../../cats/services/agents/invocation/execution-account-binding.js';
import { hardenPrivateDirectory } from '../agent-adapter/agent-adapter-platform-process.js';

export async function resolveKimiAdapterAccount(
  projectRoot: string,
  account: ExecutionAccountSnapshot | undefined,
  model: string,
  nativeDirectory?: string,
) {
  if (!account) {
    // Only the explicit native-authentication grant reaches this case. The CLI owns the contents.
    const cliHome = await realpath(nativeDirectory ?? resolveKimiRuntimePaths({}).shareDir);
    const config = await stat(join(cliHome, 'config.toml'), { bigint: true });
    const revision = createHash('sha256')
      .update(JSON.stringify([cliHome, model, String(config.ino), String(config.size), String(config.mtimeNs)]))
      .digest('hex');
    return { authType: 'native_tool' as const, cliHome, revision };
  }
  const profile = resolveByAccountRef(projectRoot, account.accountRef);
  if (
    profile?.client !== 'kimi' ||
    profile.authType !== account.authType ||
    profile.syntheticNative ||
    validateRuntimeProviderBinding('kimi', profile, model) ||
    // Explicit adapter members commonly persist as ACP. Existing Kimi members can retain their native client ID.
    !(['acp', 'kimi'] as const).some(
      (provider) => providerProfileAccountSnapshot(provider, profile).accountRevision === account.accountRevision,
    )
  )
    throw new Error('Kimi account is unavailable or changed');
  if (profile.authType === 'oauth') {
    const oauthHome = findKimiManagedOAuthHome(projectRoot, profile);
    if (!oauthHome) throw new Error('kimi_managed_oauth_home_required');
    return {
      authType: 'oauth' as const,
      revision: account.accountRevision,
      oauthHome,
      ...(await readKimiManagedOAuthLaunch(oauthHome, model)),
    };
  }
  if (!profile.apiKey || !profile.baseUrl) throw new Error('Kimi gateway account is unavailable or changed');
  const url = new URL(profile.baseUrl);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Kimi gateway address is unavailable');
  return {
    authType: 'api_key' as const,
    revision: account.accountRevision,
    apiKey: profile.apiKey,
    baseUrl: profile.baseUrl,
    loopback,
  };
}

export function kimiAdapterPrivateConfig(tools: string | undefined, model: string, oauthConfig?: string) {
  const privateConfig = [
    'auto_session_title = false',
    'merge_all_available_skills = false',
    'builtin_product_skills = false',
    'telemetry = false',
    ...(tools ? ['[tools]', `enabled = ${tools}`] : []),
    '[mcp]',
    'default_deferred = true',
    '[experimental]',
    'tool-select = true',
    '',
  ].join('\n');
  return oauthConfig === undefined
    ? privateConfig
    : `default_model = ${JSON.stringify(model)}\n${privateConfig}${oauthConfig}`;
}

export async function prepareKimiStandardAcpHome(
  current: Awaited<ReturnType<typeof resolveKimiAdapterAccount>>,
  sessionOwner: readonly string[],
  session: { threadId: string; sessionId: string; projectRoot: string },
  resume: boolean,
) {
  if (current.authType === 'native_tool') return current.cliHome;
  const parent = join(resolveCatCafeDataRoot(), 'kimi-standard-acp');
  if (current.authType === 'oauth') {
    // The managed OAuth account supplies its existing KIMI_CODE_HOME. Keep the launch environment separate.
    const key = createHash('sha256').update(JSON.stringify(sessionOwner)).digest('hex');
    const launchDirectory = join(parent, key);
    await mkdir(launchDirectory, { recursive: true, mode: 0o700 });
    const root = await mkdtemp(join(launchDirectory, 'run-'));
    hardenPrivateDirectory(root);
    return root;
  }

  // An API-key session has no account-level home. Keep its private history across plugin activations.
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        sessionOwner,
        session.threadId,
        session.sessionId,
        await realpath(session.projectRoot),
        current.revision,
      ]),
    )
    .digest('hex');
  const root = join(parent, `session-${key}`);
  if (!resume) await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!directory?.isDirectory()) return;
  hardenPrivateDirectory(root);
  return root;
}

export async function prepareKimiAdapterAcpAccount(
  root: string,
  model: string,
  current: Awaited<ReturnType<typeof resolveKimiAdapterAccount>>,
) {
  if (current.authType === 'oauth') {
    const link = join(root, 'credentials');
    await symlink(current.credentialDir, link, 'junction').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  if (current.authType !== 'native_tool') {
    const config = kimiAdapterPrivateConfig(
      undefined,
      model,
      current.authType === 'oauth' ? current.launchConfig : undefined,
    );
    writeFileAtomic(join(root, 'config.toml'), config, { mode: 0o600 });
  }
}
