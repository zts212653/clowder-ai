import {
  prepareLiveAgentLaunch,
  readLiveAgentLaunch,
} from '../../domains/concierge/live/companion/live-agent-launch.js';
import { readWatcherAgentLaunch } from '../../domains/concierge/watcher/agent/watcher-agent-launch.js';
import { agentNativeEffectScripts } from '../../domains/plugin/declared/agent-adapter/launch/agent-native-effect-scripts.js';
import type { AgentAdapterV2HostContext } from '../../domains/plugin/declared/agent-adapter-session-provider.js';
import { loopbackProxyEnvironment } from '../../utils/native-cli/loopback-proxy-environment.js';
import type { WindowsProviderHostScope } from '../../utils/windows-provider-host.js';
import { captureRestrictedCodexAccountEnvironment } from '../codex-account-environment.js';
import { readCodexLaunchProjection } from '../codex-launch-config.js';
import { readCodexV2OAuthScope } from './codex-managed-app-server-scope.js';
import { readOrdinaryCodexScope } from './codex-ordinary-launch.js';

const nativePolicy = { sandbox: 'read-only', approvalPolicy: 'never' } as const;
const proxyNames = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

function captureNativeProfile(
  { cwd, inherited, profile }: { cwd: string; inherited: NodeJS.ProcessEnv; profile: { credentialHome: string } },
  bounded: boolean,
  live = false,
) {
  const inheritedServers = readCodexLaunchProjection(profile.credentialHome, cwd, [], {
    nativeHome: inherited.HOME,
  }).nativeMcpServerNames;
  const { args, env } = captureRestrictedCodexAccountEnvironment(
    cwd,
    live ? { ...inherited, ...loopbackProxyEnvironment(inherited, {}) } : inherited,
    {
      model_provider: bounded ? 'openai_https' : 'openai',
      ...(bounded && {
        model_providers: {
          openai_https: {
            name: 'OpenAI',
            wire_api: 'responses',
            requires_openai_auth: true,
            supports_websockets: false,
          },
        },
      }),
      forced_login_method: 'chatgpt',
      cli_auth_credentials_store: 'file',
      chatgpt_base_url: 'https://chatgpt.com/backend-api/',
    },
  );
  return { args, env, inheritedServers };
}

export async function readCodexV2LiveScope(
  context: AgentAdapterV2HostContext | undefined,
  job: WindowsProviderHostScope,
) {
  const live = await readLiveAgentLaunch(context, job.execution);
  return { ...(await readOrdinaryCodexScope(context, job)), ...live };
}

export async function planCodexV2LiveProcess(
  scope: Awaited<ReturnType<typeof readCodexV2LiveScope>>,
  signal: AbortSignal,
) {
  const { configured, liveMcpServers } = await prepareLiveAgentLaunch(scope, signal);
  const { args, env, inheritedServers } = captureNativeProfile(scope, false, true);
  return {
    args,
    recipe: { kind: 'live', effectScripts: agentNativeEffectScripts(), configured, inheritedServers },
    env: Object.fromEntries(Object.entries(env).flatMap(([key, value]) => (value === null ? [] : [[key, value]]))),
    nativePolicy,
    liveMcpServers,
  };
}

export function readCodexV2WatcherScope(
  context: AgentAdapterV2HostContext | undefined,
  job: WindowsProviderHostScope,
  model: unknown,
) {
  return readWatcherAgentLaunch(context, job.execution, async (scoped) =>
    scoped.nativeLaunch?.codexOrdinary
      ? { mode: 'native' as const, scope: await readOrdinaryCodexScope(scoped, job) }
      : { mode: 'managed' as const, scope: await readCodexV2OAuthScope(scoped, model, job) },
  );
}

export async function planCodexV2WatcherProcess(
  scope: Awaited<ReturnType<typeof readCodexV2WatcherScope>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { account, mode } = scope;
  const {
    args,
    env: accountEnv,
    inheritedServers,
  } = account.mode === 'managed'
    ? { ...account.scope, inheritedServers: [] as string[] }
    : captureNativeProfile(account.scope, mode === 'watcher');
  const env = Object.fromEntries(
    Object.entries({ ...accountEnv, ...loopbackProxyEnvironment(accountEnv, {}) }).flatMap(([name, value]) =>
      value == null ? [] : [[name, value]],
    ),
  );
  const mcpPolicy: readonly never[] = [];
  const disabledMcpServers = Object.fromEntries(inheritedServers.map((name) => [name, { enabled: false }] as const));
  return {
    args,
    recipe: {
      kind: 'watcher',
      mode,
      effectScripts: agentNativeEffectScripts(),
      initialAccount: account.mode === 'managed' ? account.scope.recipe.settings : undefined,
      inheritedServers,
    },
    env,
    nativePolicy,
    mcpPolicy,
    disabledMcpServers,
    transportEnv: Object.fromEntries(proxyNames.flatMap((name) => (env[name] ? [[name, env[name]]] : []))),
  };
}
