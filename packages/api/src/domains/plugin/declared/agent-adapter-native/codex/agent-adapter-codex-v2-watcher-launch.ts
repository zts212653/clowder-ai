import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { type CatId, catRegistry } from '@cat-cafe/shared';
import { renderFrozenL0Input } from '@cat-cafe/shared/l0-input';
import { validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../../config/cat-models.js';
import { resolveCatRuntimeAccount } from '../../../../../config/cat-runtime-account.js';
import { finalizeCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { captureCodexLaunchPolicy } from '../../../../../config/codex-cli.js';
import {
  codexExecutionAccountSnapshot,
  codexGatewayCredentialVersion,
} from '../../../../../config/codex-execution-account.js';
import { readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import type { BoundedWatcherRunPort } from '../../../../cats/services/agents/providers/BoundedWatcherRunPort.js';
import { buildCodexNativeEffectGuardArgs } from '../../../../cats/services/agents/providers/CodexNativeEffectGuard.js';
import { inlineToml } from '../../../../cats/services/agents/providers/codex-config-overrides.js';
import { CODEX_LIVE_DISABLED_FEATURES } from '../../../../cats/services/agents/providers/codex-live-policy.js';
import { codexLoopbackProxyEnvironment } from '../../../../cats/services/agents/providers/codex-loopback-proxy-env.js';
import {
  extractUserEnvTemplates,
  hasSupportedEnvTemplate,
  resolveEnvMap,
} from '../../../../cats/services/agents/providers/env-map.js';
import { captureMemberExecutionPreferences } from '../../../../cats/services/agents/providers/member-execution-preferences.js';
import type { AgentRegistry } from '../../../../cats/services/agents/registry/AgentRegistry.js';
import { sessionImplementationKey } from '../../../../cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../../../cats/services/agents/session-contract/registered-session-agent-service.js';
import type {
  AgentService,
  AgentServiceOptions,
  AuditContext,
  ToolExecutionPolicy,
} from '../../../../cats/services/types.js';
import type { PanelWatcherRunPort } from '../../../../concierge/watcher/panel/watcher-panel-tools.js';
import { ownerSystemThreadId } from '../../../host-surface/conversation/owner-system-thread.js';
import {
  createScheduledReadOnlyMemberProvider,
  type DetachedProviderExecution,
  invokeDetachedProvider,
} from '../../../member-sessions/detached/detached-provider-execution.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter/agent-adapter-session-provider.js';
import { resolveRuntimeMemberSessionRef } from '../../agent-adapter-official-clients.js';
import { readCodexV2OAuthScope } from './agent-adapter-codex-v2-oauth.js';
import { readOrdinaryCodexScope } from './agent-adapter-codex-v2-ordinary.js';
import { codexV2LaunchRejected as rejected } from './agent-adapter-codex-v2-process.js';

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
const nativeEnvKeys = [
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
  ...proxyKeys,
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
    !mode ||
    !audit ||
    !callback ||
    !launch?.assertSessionBindingCurrent ||
    !launch.projectRoot ||
    !launch.durableSessionId ||
    launch.unsupportedFeatures ||
    (curation
      ? watcher ||
        (mode !== 'summarize' && mode !== 'recall') ||
        context?.toolExecutionPolicy?.mode !== 'read_only' ||
        owner.threadId !== ownerSystemThreadId(owner.userId, 'memory_ops') ||
        !launch.codexOrdinary ||
        launch.codexOrdinary.interactionPort ||
        launch.codexOrdinary.mcp
      : context?.toolExecutionPolicy?.mode !== watcher?.mode) ||
    (watcher?.mode === 'watcher' && (!watcher.bounded || Boolean(watcher.panel))) ||
    (watcher?.mode === 'watcher_panel' && (Boolean(watcher.bounded) || !watcher.panel)) ||
    launch.catId !== owner.catId ||
    context?.invocationId !== owner.invocationId ||
    audit.executionId !== owner.executionId ||
    audit.invocationId !== owner.invocationId ||
    audit.catId !== owner.catId ||
    audit.threadId !== owner.threadId ||
    audit.userId !== owner.userId ||
    callback.CAT_CAFE_INVOCATION_ID !== owner.invocationId ||
    callback.CAT_CAFE_CAT_ID !== owner.catId ||
    callback.CAT_CAFE_THREAD_ID !== owner.threadId ||
    callback.CAT_CAFE_USER_ID !== owner.userId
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
    async assertCurrent() {
      if ((await readCodexV2WatcherScope(context, job, model)).key !== key)
        rejected('background invocation account or workspace changed');
    },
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
  const guardArgs = [
    ...buildCodexNativeEffectGuardArgs(),
    ...[...CODEX_LIVE_DISABLED_FEATURES, 'hooks', 'multi_agent'].flatMap((feature) => ['--disable', feature]),
    curation ? '--disable' : '--enable',
    'code_mode_host',
    ...Object.entries({
      model_provider: curation || panel ? 'openai' : provider,
      ...(curation || panel ? {} : { model_providers: { [provider]: providerConfig }, model_context_window: 30000 }),
      forced_login_method: 'chatgpt',
      cli_auth_credentials_store: 'file',
      chatgpt_base_url: authEndpoint,
      approval_policy: nativePolicy.approvalPolicy,
      sandbox_mode: nativePolicy.sandbox,
      web_search: 'disabled',
      check_for_update_on_startup: false,
      mcp_servers: mcpServers,
      'agents.enabled': false,
      'features.multi_agent_v2': { enabled: false, disable_native_tools: true },
      project_doc_max_bytes: 0,
      'skills.include_instructions': false,
      'orchestrator.skills.enabled': false,
      'orchestrator.mcp.enabled': false,
      'features.enable_request_compression': false,
    }).flatMap(([name, value]) => ['--config', `${name}=${inlineToml(value)}`]),
  ];
  const args =
    account.mode === 'managed' ? [...account.scope.args, ...guardArgs] : ['app-server', '--stdio', ...guardArgs];
  const accountEnv =
    account.mode === 'managed'
      ? account.scope.env
      : finalizeCodexAccountEnvironment(
          resolveCodexAccountLaunch(
            { id: 'codex-native-tool', authType: 'oauth', syntheticNative: true },
            { cwd, env: account.scope.inherited, authMode: 'oauth' },
          ),
          {
            cwd,
            args,
            env: Object.fromEntries(
              nativeEnvKeys.flatMap((name) => {
                const value = account.scope.inherited[name];
                return value ? [[name, value]] : [];
              }),
            ),
          },
        );
  const env = Object.fromEntries(
    Object.entries({ ...accountEnv, ...codexLoopbackProxyEnvironment(accountEnv, {}) }).flatMap(([name, value]) =>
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
    env,
    nativePolicy,
    mcpPolicy,
    disabledMcpServers: mcpServers,
    providerInput,
    assertCurrent: scope.assertCurrent,
  };
}

export const codexBackgroundToolPolicy: ToolExecutionPolicy = { mode: 'read_only', replayDeniedToolNames: [] };

export type CodexBackgroundExecution = Omit<DetachedProviderExecution, 'executionKind'> & {
  readonly purpose: NonNullable<AgentServiceOptions['memoryCuration']>;
  readonly sourceThreadId: string;
};

/** Adapt the existing Codex app-server read-only launch profile. */
export async function* invokeCodexBackground(
  execution: CodexBackgroundExecution,
  catId: CatId,
  service: AgentService,
  prompt: string,
  options: AgentServiceOptions,
  assertBindingCurrent: () => Promise<void>,
) {
  const { ownerUserId, sourceThreadId, purpose } = execution;
  if (
    !ownerUserId ||
    !sourceThreadId ||
    options.callbackEnv?.CAT_CAFE_USER_ID !== ownerUserId ||
    options.toolExecutionPolicy?.mode !== 'read_only'
  )
    throw new Error('curation_owner_or_policy_mismatch');
  options.signal?.throwIfAborted();
  await assertBindingCurrent();
  const snapshot = await service.captureInvocationOptions?.({
    signal: options.signal,
    memoryCuration: purpose,
    toolExecutionPolicy: codexBackgroundToolPolicy,
    workingDirectory: options.workingDirectory,
    accountRef: options.executionAccount?.accountRef,
    accountEnv: options.accountEnv,
    mcpSupport: false,
  });
  const chain = createHash('sha256')
    .update(JSON.stringify([ownerUserId, catId, purpose, sourceThreadId]))
    .digest('hex');
  yield* invokeDetachedProvider(
    { ...execution, executionKind: 'memory_curation' },
    catId,
    service,
    prompt,
    {
      ...options,
      toolExecutionPolicy: codexBackgroundToolPolicy,
      codexOrdinaryNativeProfile: snapshot?.codexOrdinaryNativeProfile,
      systemPrompt: options.frozenL0Input
        ? [renderFrozenL0Input(options.frozenL0Input), options.systemPrompt].filter(Boolean).join('\n\n')
        : options.systemPrompt,
      memoryCuration: purpose,
      hostSessionId: 'memory:' + chain,
    },
    assertBindingCurrent,
  );
}

export function createScheduledCodexBackgroundProvider(options: {
  readonly projectRoot: string;
  readonly agents: AgentRegistry;
  readonly auditThreadId: (ownerUserId: string) => string;
  readonly executions: DetachedProviderExecution['executions'];
  readonly createJob?: DetachedProviderExecution['createJob'];
}) {
  const { projectRoot, agents, auditThreadId, executions, createJob } = options;
  return createScheduledReadOnlyMemberProvider({
    projectRoot,
    resolveBinding(catId) {
      const { registered, service } = registeredCodexBackgroundMember(catId, agents);
      const binding = resolveCodexBackgroundBinding(projectRoot, catId);
      return {
        catConfig: binding.catConfig,
        service,
        identity: 'codex-read-only:' + JSON.stringify([catId, binding.model, binding.accountIdentity, projectRoot]),
        modelId: binding.model,
        options: binding.options,
        assertCurrent() {
          const config = catRegistry.tryGet(catId)?.config;
          const ref = config && resolveRuntimeMemberSessionRef(config);
          if (
            config !== binding.catConfig ||
            !isCatAvailable(catId) ||
            agents.get(catId) !== registered ||
            !ref ||
            sessionImplementationKey(ref) !== registered.implementationKey
          )
            throw new Error('detached_member_binding_changed');
          service.implementationSnapshot?.();
          const current = resolveCodexBackgroundBinding(projectRoot, catId);
          if (
            current.model !== binding.model ||
            current.accountIdentity !== binding.accountIdentity ||
            current.options.codexGatewayCredentialVersion !== binding.options.codexGatewayCredentialVersion
          )
            throw new Error('detached_account_binding_changed');
        },
      };
    },
    invoke({ ownerUserId, sourceThreadId }, catId, service, prompt, options, assertCurrent) {
      return invokeCodexBackground(
        {
          purpose: 'summarize',
          ownerUserId,
          sourceThreadId,
          auditThreadId: auditThreadId(ownerUserId),
          executions,
          createJob,
        },
        catId,
        service,
        prompt,
        options,
        assertCurrent,
      );
    },
  });
}

function registeredCodexBackgroundMember(catId: string, agents: AgentRegistry) {
  const config = catRegistry.tryGet(catId)?.config;
  const ref = config && resolveRuntimeMemberSessionRef(config);
  if (config?.clientId !== 'openai' || !ref || !('pluginId' in ref))
    throw new Error('curation_plugin_binding_required');
  if (!isCatAvailable(catId)) throw new Error('curation_member_unavailable');
  const registered = agents.get(catId);
  if (
    !(registered instanceof RegisteredSessionAgentService) ||
    registered.implementationKey !== sessionImplementationKey(ref)
  )
    throw new Error('curation_plugin_binding_required');
  const service = registered.forInvocation();
  service.implementationSnapshot?.();
  if (service.memoryCuration !== true || !service.windowsProviderHosts)
    throw new Error('detached_read_only_carrier_unavailable');
  return { registered, service };
}

/** Same member account/model resolution as ordinary native invocations; no new account layer. */
function resolveCodexBackgroundBinding(projectRoot: string, catId: string) {
  const config = catRegistry.tryGet(catId)?.config;
  if (!config || config.clientId !== 'openai') throw new Error(`Member ${catId} needs an OpenAI native member`);
  const model = getCatModel(catId);
  const account = resolveCatRuntimeAccount(projectRoot, catId, 'openai', config);
  if (!account && !usesNativeToolConfiguration(config)) throw new Error(`Member ${catId} account is unavailable`);
  const callbackEnv: Record<string, string> = {
    CAT_CAFE_OPENAI_MODEL_OVERRIDE: model,
  };
  const options: AgentServiceOptions = {
    codexLaunchPolicy: { ...captureCodexLaunchPolicy(), sandboxMode: 'read-only', approvalPolicy: 'never' },
    executionAccountProjectRoot: projectRoot,
    callbackEnv,
    toolExecutionPolicy: codexBackgroundToolPolicy,
    executionPreferences: captureMemberExecutionPreferences(catId, config, model),
  };
  if (account) {
    const incompatibility = validateRuntimeProviderBinding('openai', account, model);
    if (incompatibility) throw new Error(incompatibility);
    if (account.authType === 'api_key' && !account.apiKey) throw new Error('Selected Codex account has no API key');
    callbackEnv.CODEX_AUTH_MODE = account.authType;
    if (account.authType === 'api_key')
      Object.assign(
        callbackEnv,
        resolveEnvMap(
          'openai',
          undefined,
          { apiKey: account.apiKey, baseUrl: account.baseUrl, baseModel: model },
          extractUserEnvTemplates(account.envVars ?? {}),
        ),
      );
    options.accountEnv = Object.fromEntries(
      Object.entries(account.envVars ?? {}).filter(
        ([key, value]) =>
          /^[A-Z_][A-Za-z0-9_]*$/.test(key) && !key.startsWith('CAT_CAFE_') && !hasSupportedEnvTemplate(value),
      ),
    );
    options.codexAccountLaunch = resolveCodexAccountLaunch(account, { cwd: projectRoot });
    options.executionAccount = codexExecutionAccountSnapshot(account, options.codexAccountLaunch);
    if (account.baseUrl && account.apiKey)
      options.codexGatewayCredentialVersion = codexGatewayCredentialVersion(account.baseUrl, account.apiKey);
  }
  return {
    catConfig: config,
    catId,
    model,
    accountIdentity: options.codexAccountLaunch?.accountRevision ?? account?.id ?? 'native_tool',
    options,
  };
}
