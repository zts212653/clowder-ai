import { createHash } from 'node:crypto';
import { realpath, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import { findKimiManagedOAuthHome, readKimiManagedOAuthLaunch } from '../../../../config/kimi-managed-oauth.js';
import { writeFileAtomic } from '../../../../config/write-file-atomic.js';
import { resolveKimiRuntimePaths } from '../../../../utils/kimi-cli-runtime.js';
import { providerProfileAccountSnapshot } from '../../../cats/services/agents/invocation/execution-account-binding.js';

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
    '[experimental]',
    'tool-select = true',
    '',
  ].join('\n');
  return oauthConfig === undefined
    ? privateConfig
    : `default_model = ${JSON.stringify(model)}\n${privateConfig}${oauthConfig}`;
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
