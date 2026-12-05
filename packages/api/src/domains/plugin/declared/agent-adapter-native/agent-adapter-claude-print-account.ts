import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import { assertClaudeAdapterAccount, claudeExecutionAccountSnapshot } from '../../../../config/claude-token-account.js';
import {
  ANTHROPIC_PROFILE_MODE_KEY,
  buildClaudeEnvOverrides,
  SUBSCRIPTION_MODE_DENY_KEYS,
} from '../../../cats/services/agents/providers/ClaudeAgentService.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';

export function readClaudePrintAccount({
  account,
  projectRoot,
  model,
  firstPartyCli,
  nativeAuthentication,
}: {
  account: ExecutionAccountSnapshot | undefined;
  projectRoot: string;
  model: string | undefined;
  firstPartyCli: boolean;
  nativeAuthentication: boolean;
}): { env: Record<string, string>; token?: string; baseUrl?: string; nativeAccount: boolean } {
  const profile = account ? resolveByAccountRef(projectRoot, account.accountRef) : undefined;
  if (!account || (!profile && firstPartyCli && nativeAuthentication) || (profile?.syntheticNative && firstPartyCli)) {
    if (!firstPartyCli) throw new Error('Claude Code account is unavailable or changed');
    return { env: {}, nativeAccount: true };
  }
  if (!profile || profile.authType !== account.authType)
    throw new Error('Claude Code account is unavailable or changed');
  assertClaudeAdapterAccount(profile);
  if (
    validateRuntimeProviderBinding('anthropic', profile, model) ||
    claudeExecutionAccountSnapshot(profile).accountRevision !== account.accountRevision
  )
    throw new Error('Claude Code account is unavailable or changed');
  if (profile.authType === 'oauth') {
    const token = profile.envVars?.CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) throw new Error('Claude Code subscription is unavailable');
    return { token, env: { CLAUDE_CODE_OAUTH_TOKEN: token }, nativeAccount: false };
  }
  if (!profile.baseUrl || !profile.apiKey) throw new Error('Claude Code gateway account is unavailable');
  const url = new URL(profile.baseUrl);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Claude Code gateway address is unavailable');
  return {
    baseUrl: profile.baseUrl,
    nativeAccount: false,
    env: {
      ANTHROPIC_API_KEY: profile.apiKey,
      ANTHROPIC_BASE_URL: profile.baseUrl,
      ...(loopback ? { NO_PROXY: '127.0.0.1,localhost,::1' } : {}),
    },
  };
}
export function buildClaudePrintAccountEnv(
  options: AgentServiceOptions,
  home: string,
  nativeAccount: boolean,
  accountAuthEnv: Record<string, string>,
  readOnly: boolean,
) {
  const envOverrides = buildClaudeEnvOverrides(options.callbackEnv, {
    contextNativeWindowTokens: options.contextNativeWindowTokens,
  });
  if (options.accountEnv) {
    for (const [k, v] of Object.entries(options.accountEnv)) envOverrides[k] = v;
  }
  if (options.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'subscription') {
    for (const denyKey of SUBSCRIPTION_MODE_DENY_KEYS) envOverrides[denyKey] = null;
  }
  return {
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? null,
    ComSpec: process.env.ComSpec ?? null,
    PATHEXT: process.env.PATHEXT ?? null,
    ...(nativeAccount
      ? {
          HOME: home,
          USERPROFILE: home,
          APPDATA: process.env.APPDATA ?? null,
          LOCALAPPDATA: process.env.LOCALAPPDATA ?? null,
          TEMP: process.env.TEMP ?? null,
          TMP: process.env.TMP ?? null,
          ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
        }
      : {
          HOME: home,
          USERPROFILE: home,
          APPDATA: home,
          LOCALAPPDATA: home,
          TEMP: home,
          TMP: home,
          CLAUDE_CONFIG_DIR: home,
        }),
    ...envOverrides,
    ...accountAuthEnv,
    ...(readOnly ? { CAT_CAFE_READONLY: 'true' } : {}),
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}
