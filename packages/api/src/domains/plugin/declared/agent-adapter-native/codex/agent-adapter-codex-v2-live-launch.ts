import { finalizeCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { codexConfigRecord, readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { buildCodexNativeEffectGuardArgs } from '../../../../cats/services/agents/providers/CodexNativeEffectGuard.js';
import { buildCodexRealtimeFeatureArgs } from '../../../../cats/services/agents/providers/CodexRealtimeFeatureConfig.js';
import { inlineToml } from '../../../../cats/services/agents/providers/codex-config-overrides.js';
import { CODEX_LIVE_POLICY_ARGS } from '../../../../cats/services/agents/providers/codex-live-policy.js';
import { codexLoopbackProxyEnvironment } from '../../../../cats/services/agents/providers/codex-loopback-proxy-env.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter/agent-adapter-session-provider.js';
import { readOrdinaryCodexScope } from './agent-adapter-codex-v2-ordinary.js';
import { codexV2LaunchRejected as rejected } from './agent-adapter-codex-v2-process.js';

const envKeys = [
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'PATH',
  'ProgramData',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

export async function readCodexV2LiveScope(
  context: AgentAdapterV2HostContext | undefined,
  job: WindowsProviderHostScope,
) {
  const launch = context?.nativeLaunch;
  const live = launch?.live;
  const { audit, callbackEnv } = live ?? {};
  const owner = job.execution;
  if (
    !launch?.codexOrdinary ||
    launch.watcher ||
    launch.memoryCuration ||
    !launch.assertSessionBindingCurrent ||
    !live?.call.configure ||
    !audit ||
    !callbackEnv ||
    context?.invocationId !== owner.invocationId ||
    audit.executionId !== owner.executionId ||
    audit.invocationId !== owner.invocationId ||
    audit.catId !== owner.catId ||
    audit.threadId !== owner.threadId ||
    audit.userId !== owner.userId ||
    callbackEnv.CAT_CAFE_INVOCATION_ID !== owner.invocationId ||
    callbackEnv.CAT_CAFE_CAT_ID !== owner.catId ||
    callbackEnv.CAT_CAFE_THREAD_ID !== owner.threadId ||
    callbackEnv.CAT_CAFE_USER_ID !== owner.userId ||
    !callbackEnv.CAT_CAFE_CALLBACK_TOKEN
  )
    rejected('Live invocation does not own the saved account, workspace and Windows Job');
  live.call.startupSignal?.throwIfAborted();
  await launch.assertSessionBindingCurrent();
  return { ...(await readOrdinaryCodexScope(context, job)), live, callbackEnv };
}

export async function planCodexV2LiveProcess(
  scope: Awaited<ReturnType<typeof readCodexV2LiveScope>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { cwd, inherited, profile, live, callbackEnv } = scope;
  const configured = await live.call.configure?.(callbackEnv);
  if (!configured) rejected('Live MCP configuration unavailable');
  const servers = codexConfigRecord(configured.mcp_servers);
  const liveMcpServers = Object.keys(servers);
  const inheritedServers = readCodexLaunchProjection(profile.credentialHome, cwd, [], {
    nativeHome: inherited.HOME,
  }).nativeMcpServerNames;
  // The native config merges table fields. Overlapping names may retain ambient command/env fields.
  if (inheritedServers.some((name) => liveMcpServers.includes(name)))
    rejected('Live cannot share an inherited MCP server name');
  const nativePolicy = { sandbox: 'read-only', approvalPolicy: 'never' } as const;
  const args = [
    'app-server',
    '--stdio',
    ...CODEX_LIVE_POLICY_ARGS,
    ...buildCodexRealtimeFeatureArgs(true),
    ...buildCodexNativeEffectGuardArgs(),
    ...Object.entries({
      ...configured,
      mcp_servers: {
        ...Object.fromEntries(inheritedServers.map((name) => [name, { enabled: false }])),
        ...servers,
      },
      model_provider: 'openai',
      forced_login_method: 'chatgpt',
      cli_auth_credentials_store: 'file',
      chatgpt_base_url: 'https://chatgpt.com/backend-api/',
      sandbox_mode: nativePolicy.sandbox,
      approval_policy: nativePolicy.approvalPolicy,
    }).flatMap(([key, value]) => ['--config', `${key}=${inlineToml(value)}`]),
  ];
  const account = resolveCodexAccountLaunch(
    { id: 'codex-native-tool', authType: 'oauth', syntheticNative: true },
    { cwd, env: inherited, authMode: 'oauth' },
  );
  const env = finalizeCodexAccountEnvironment(account, {
    cwd,
    args,
    env: {
      ...Object.fromEntries(envKeys.flatMap((key) => (inherited[key] ? [[key, inherited[key]!]] : []))),
      ...codexLoopbackProxyEnvironment(inherited, {}),
    },
  });
  live.call.startupSignal?.throwIfAborted();
  signal.throwIfAborted();
  return {
    args,
    env: Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value === null ? [] : [[key, value]]))),
    nativePolicy,
    liveMcpServers,
  };
}
