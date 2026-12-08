import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { captureRestrictedCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import { readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import { readCodexV2OAuthScope } from '../../../../../config/native-accounts/codex-managed-app-server-scope.js';
import { readOrdinaryCodexScope } from '../../../../../config/native-accounts/codex-ordinary-launch.js';
import { loopbackProxyEnvironment } from '../../../../../utils/loopback-proxy-environment.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import type { AuditContext } from '../../../../cats/services/types.js';
import type { BoundedWatcherRunPort } from '../../../../concierge/watcher/bounded-watcher-port.js';
import type { PanelWatcherRunPort } from '../../../../concierge/watcher/panel/watcher-panel-tools.js';
import { memoryOperationsThreadId } from '../../../../memory/MemoryOperationsThread.js';
import { refuseAgentLaunch as rejected } from '../../agent-adapter/agent-launch-gatekeeper.js';
import { agentNativeEffectScripts } from '../../agent-adapter/agent-native-effect-scripts.js';
import { matchesAgentCallbackOwner } from '../../agent-adapter/agent-opening-process.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';

type WatcherContext = AgentAdapterV2HostContext & {
  nativeLaunch?: NonNullable<AgentAdapterV2HostContext['nativeLaunch']> & {
    watcher?: {
      mode: 'watcher' | 'watcher_panel';
      bounded?: BoundedWatcherRunPort;
      panel?: PanelWatcherRunPort;
      audit?: AuditContext;
      callbackEnv?: Record<string, string>;
    };
  };
};

const authEndpoint = 'https://chatgpt.com/backend-api/';
const proxyKeys = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const;
export async function readCodexV2WatcherScope(
  context: WatcherContext | undefined,
  job: WindowsProviderHostScope,
  model: unknown,
) {
  const launch = context?.nativeLaunch;
  const watcher = launch?.watcher;
  const curation = launch?.memoryCuration;
  const mode = curation?.purpose ?? watcher?.mode;
  const audit = (curation ?? watcher)?.audit;
  const callback = (curation ?? watcher)?.callbackEnv;
  const owner = job.execution;
  if (
    !context ||
    !mode ||
    !launch?.assertSessionBindingCurrent ||
    !launch.projectRoot ||
    !launch.durableSessionId ||
    launch.unsupportedFeatures ||
    (curation
      ? watcher ||
        (mode !== 'summarize' && mode !== 'recall') ||
        context.toolExecutionPolicy?.mode !== 'read_only' ||
        owner.threadId !== memoryOperationsThreadId(owner.userId) ||
        !launch.codexOrdinary ||
        launch.codexOrdinary.interactionPort ||
        launch.codexOrdinary.mcp
      : context.toolExecutionPolicy?.mode !== watcher?.mode) ||
    (watcher?.mode === 'watcher' && (!watcher.bounded || Boolean(watcher.panel))) ||
    (watcher?.mode === 'watcher_panel' && (Boolean(watcher.bounded) || !watcher.panel)) ||
    launch.catId !== owner.catId ||
    !matchesAgentCallbackOwner(owner, context.invocationId, audit, callback)
  )
    rejected('background invocation does not own the saved account, workspace and Windows Job');
  await launch.assertSessionBindingCurrent();
  const scoped = { ...context, toolExecutionPolicy: undefined };
  const account = launch.codexOrdinary
    ? { mode: 'native' as const, scope: await readOrdinaryCodexScope(scoped, job) }
    : { mode: 'managed' as const, scope: await readCodexV2OAuthScope(scoped, model, job) };
  const projectRoot = await realpath(launch.projectRoot);
  const { cwd, beforeProviderLaunch } = account.scope;
  const key = createHash('sha256')
    .update(JSON.stringify([mode, account.scope.key, projectRoot, launch.durableSessionId]))
    .digest('hex');
  return {
    cwd,
    key,
    beforeProviderLaunch,
    mode,
    account,
  };
}

export async function planCodexV2WatcherProcess(
  scope: Awaited<ReturnType<typeof readCodexV2WatcherScope>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const panel = scope.mode === 'watcher_panel';
  const { account, cwd } = scope;
  const curation = scope.mode === 'summarize' || scope.mode === 'recall';
  const nativePolicy = { sandbox: 'read-only', approvalPolicy: 'never' } as const;
  const mcpPolicy: readonly never[] = [];
  // Native Codex does not allow overriding the built-in openai provider for the local request boundary.
  const provider = 'openai_https';
  const providerConfig = {
    name: 'OpenAI',
    wire_api: 'responses',
    requires_openai_auth: true,
    supports_websockets: false,
  };
  const ambientServers =
    account.mode === 'native'
      ? readCodexLaunchProjection(account.scope.profile.credentialHome, cwd, [], {
          nativeHome: account.scope.inherited.HOME,
        }).nativeMcpServerNames
      : [];
  // An empty table merges rather than clearing Codex's inherited MCP servers.
  const mcpServers: Record<string, { enabled: false }> = Object.fromEntries(
    ambientServers.map((name) => [name, { enabled: false }] as const),
  );
  const accountSettings = {
    model_provider: curation || panel ? 'openai' : provider,
    ...(curation || panel ? {} : { model_providers: { [provider]: providerConfig } }),
    forced_login_method: 'chatgpt',
    cli_auth_credentials_store: 'file',
    chatgpt_base_url: authEndpoint,
  };
  const { args, env: accountEnv } =
    account.mode === 'managed'
      ? account.scope
      : captureRestrictedCodexAccountEnvironment(cwd, account.scope.inherited, accountSettings);
  const env = Object.fromEntries(
    Object.entries({ ...accountEnv, ...loopbackProxyEnvironment(accountEnv, {}) }).flatMap(([name, value]) =>
      value == null ? [] : [[name, value]],
    ),
  );
  const providerInput: Parameters<BoundedWatcherRunPort['configureProvider']>[0] = {
    config: {
      model_provider: provider,
      model_providers: { [provider]: { ...providerConfig, base_url: authEndpoint + 'codex' } },
    },
    account: { type: 'chatgpt' },
    transportEnv: Object.fromEntries(proxyKeys.flatMap((name) => (env[name] ? [[name, env[name]]] : []))),
  };
  signal.throwIfAborted();
  return {
    args,
    recipe: {
      kind: 'watcher',
      mode: scope.mode,
      effectScripts: agentNativeEffectScripts(),
      initialAccount: account.mode === 'managed' ? account.scope.recipe.settings : undefined,
      inheritedServers: ambientServers,
    },
    env,
    nativePolicy,
    mcpPolicy,
    disabledMcpServers: mcpServers,
    providerInput,
  };
}
