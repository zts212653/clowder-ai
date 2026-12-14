import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { applyCodexAccountRequirements, validateCodexOAuthRequirements } from '../codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../codex-account-launch.js';
import { readCodexLaunchProjection } from '../codex-launch-config.js';

/** Native-tool roles have no application account. Use the same CLI profile selected by the Host. */
export function captureCodexOrdinaryNativeProfile(cwd: string, env: NodeJS.ProcessEnv) {
  if (!isAbsolute(cwd)) throw new Error('codex_native_workspace_required');
  const launch = resolveCodexAccountLaunch(
    { id: 'codex-native-tool', authType: 'oauth', syntheticNative: true },
    { cwd, env, authMode: 'oauth' },
  );
  const { credentialHome, sqliteHome, stateRoot } = launch;
  const projection = readCodexLaunchProjection(credentialHome, cwd, [], { nativeHome: env.HOME });
  const { requirements, hasConfiguredMcp, nativeMcpDefinitionDigest } = projection;
  const config = applyCodexAccountRequirements(projection.config, requirements);
  validateCodexOAuthRequirements(config, requirements);
  if (config.cli_auth_credentials_store !== undefined && config.cli_auth_credentials_store !== 'file')
    throw new Error('codex_native_login_unavailable');
  const provider = config.model_provider ?? 'openai';
  if (provider !== 'openai') throw new Error('codex_native_oauth_provider_unavailable');
  const revision = createHash('sha256')
    .update(JSON.stringify([credentialHome, sqliteHome, stateRoot, provider, nativeMcpDefinitionDigest]))
    .digest('hex');
  return Object.freeze({
    credentialHome,
    sqliteHome,
    stateRoot,
    provider,
    revision,
    hasConfiguredMcp,
    nativeMcpDefinitionDigest,
  });
}
