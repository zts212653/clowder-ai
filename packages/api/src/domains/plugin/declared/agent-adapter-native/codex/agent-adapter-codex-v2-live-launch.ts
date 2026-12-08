import { captureRestrictedCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import { codexConfigRecord, readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import { readOrdinaryCodexScope } from '../../../../../config/native-accounts/codex-ordinary-launch.js';
import { loopbackProxyEnvironment } from '../../../../../utils/loopback-proxy-environment.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { refuseAgentLaunch as rejected } from '../../agent-adapter/agent-launch-gatekeeper.js';
import { agentNativeEffectScripts } from '../../agent-adapter/agent-native-effect-scripts.js';
import { matchesAgentCallbackOwner } from '../../agent-adapter/agent-opening-process.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';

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
    !callbackEnv?.CAT_CAFE_CALLBACK_TOKEN ||
    !matchesAgentCallbackOwner(owner, context?.invocationId, audit, callbackEnv)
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
  const nativePolicy = { sandbox: 'read-only', approvalPolicy: 'never' } as const;
  const accountSettings = {
    model_provider: 'openai',
    forced_login_method: 'chatgpt',
    cli_auth_credentials_store: 'file',
    chatgpt_base_url: 'https://chatgpt.com/backend-api/',
  };
  const recipe = {
    kind: 'live',
    effectScripts: agentNativeEffectScripts(),
    configured: { ...configured, mcp_servers: servers },
    inheritedServers,
  };
  const { args, env } = captureRestrictedCodexAccountEnvironment(
    cwd,
    { ...inherited, ...loopbackProxyEnvironment(inherited, {}) },
    accountSettings,
  );
  live.call.startupSignal?.throwIfAborted();
  signal.throwIfAborted();
  return {
    args,
    recipe,
    env: Object.fromEntries(
      Object.entries({ ...env, ...codexLoopbackProxyEnvironment(inherited, {}) }).flatMap(([key, value]) =>
        value === null ? [] : [[key, value]],
      ),
    ),
    nativePolicy,
    liveMcpServers,
  };
}
