import { catRegistry, type SessionRecord, type TurnExecutionRecord } from '@cat-cafe/shared';
import { extractUserEnvTemplates, resolveEnvMap } from '../../../config/account-environment-templates.js';
import { getCatModel } from '../../../config/cat-models.js';
import { captureCodexLaunchPolicy } from '../../../config/codex-cli.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
  waitForWindowsProviderFinalization,
} from '../../../utils/windows-provider-host.js';
import {
  type ExecutionAccountSelection,
  freezeExecutionAccountBinding,
} from '../../cats/services/agents/invocation/execution-account-binding.js';
import { freezeExecutionWorkspace } from '../../cats/services/agents/invocation/execution-workspace.js';
import { watcherPanelSessionChainKey, watcherSessionChainKey } from '../../cats/services/session/session-scope.js';
import type { ISessionChainStore } from '../../cats/services/stores/ports/SessionChainStore.js';
import { awaitStoreRead } from '../../cats/services/stores/ports/StoreReadOptions.js';
import type { IThreadStore } from '../../cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../../cats/services/stores/ports/TurnExecutionStore.js';
import type { AgentService, AgentServiceOptions, AuditContext } from '../../cats/services/types.js';
import { createUnixProviderHostScope } from '../../plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import type { WatcherInvocationOwners, WatcherRunState } from './watcher-invocation-contract.js';
import { watcherSourceExecution, watcherSourceParent } from './watcher-source-result.js';
import { watcherToolSurface } from './watcher-surface.js';

/** A resumed wake retains the same callback principal, source and durable tool tickets. */
export async function watcherInvocationAuthority(
  owners: WatcherInvocationOwners,
  run: WatcherRunState,
  source: TurnExecutionRecord,
  messageIds: string[],
  recoveryOnly = false,
  toolset: Pick<import('@cat-cafe/mcp-server/dist/member-gateway.js').ToolsetEnv, 'contribution'> = {
    contribution: owners.contributions?.(),
  },
) {
  const scopeEnv: Record<string, string> = {
    CAT_CAFE_API_URL: owners.apiUrl,
    CAT_CAFE_USER_ID: source.userId,
    CAT_CAFE_CAT_ID: run.session.catId,
    CAT_CAFE_THREAD_ID: source.threadId,
    CAT_CAFE_MCP_TRANSPORT: 'stdio',
    ALLOWED_WORKSPACE_DIRS: process.env.ALLOWED_WORKSPACE_DIRS ?? process.cwd(),
    ...(process.env.CAT_CAFE_DATA_DIR ? { CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR } : {}),
  };
  const parentInvocationId = watcherSourceParent(run.session.catId, source.invocationId);
  const admitted = await watcherSourceExecution(owners.executions, run.session, source);
  const sourceAuth = await owners.registry.peekRecord(source.invocationId);
  const resumeAuthId = run.state.attempt?.invocationId ?? run.state.wakeInvocationId ?? admitted?.invocationId;
  const previousAuth = resumeAuthId ? await owners.registry.peekRecord(resumeAuthId) : null;
  if (
    resumeAuthId &&
    (!previousAuth ||
      (!recoveryOnly && previousAuth.state !== 'active') ||
      previousAuth.toolExecutionPolicy?.mode !== 'watcher' ||
      previousAuth.userId !== source.userId ||
      previousAuth.threadId !== source.threadId ||
      previousAuth.catId !== run.session.catId)
  )
    throw new Error('watcher_original_auth_unavailable');
  // A resumed invocation may lose tools as owners stop. It cannot acquire newly enabled capabilities.
  const catalog = watcherToolSurface(toolset.contribution);
  const previous = previousAuth?.toolExecutionPolicy;
  const configuredSurface =
    previous?.mode === 'watcher' && catalog.policy.mode === 'watcher'
      ? {
          ...catalog,
          tools: catalog.tools.filter(({ name }) => previous.allowedToolNames.includes(name)),
          policy: {
            ...catalog.policy,
            allowedToolNames: catalog.policy.allowedToolNames.filter((name) =>
              previous.allowedToolNames.includes(name),
            ),
            allowedCallbackRoutes: catalog.policy.allowedCallbackRoutes.filter((route) =>
              previous.allowedCallbackRoutes.includes(route),
            ),
          },
        }
      : catalog;
  const auth =
    previousAuth ??
    (await owners.registry.create(
      source.userId,
      run.session.catId,
      source.threadId,
      parentInvocationId,
      undefined,
      configuredSurface.policy,
      source.causal?.triggerMessageId,
      sourceAuth?.ownerAuthProvenance ?? 'unknown',
    ));
  scopeEnv.CAT_CAFE_INVOCATION_ID = auth.invocationId;
  scopeEnv.CAT_CAFE_CALLBACK_TOKEN = auth.callbackToken;
  const execution = previousAuth
    ? undefined
    : await owners.executions.createRunning({
        invocationId: auth.invocationId,
        parentInvocationId,
        userId: source.userId,
        threadId: source.threadId,
        catId: run.session.catId,
        executionKind: 'watcher',
        outputFence: 'open',
        startedAt: Date.now(),
        providerLifecycleTracked: true,
        causal: {
          watcherSourceInvocationId: source.invocationId,
          ...(source.causal?.triggerMessageId ? { triggerMessageId: source.causal.triggerMessageId } : {}),
          ...(messageIds.length ? { coveredMessageIds: messageIds } : {}),
        },
      });
  if (execution && execution.outcome !== 'created') throw new Error('watcher_execution_not_admitted');
  return { scopeEnv, configuredSurface, parentInvocationId, auth };
}

/** Account/workspace ownership is frozen by the original provider owners. */
export async function watcherProviderLaunch(
  threads: IThreadStore,
  catId: SessionRecord['catId'],
  source: TurnExecutionRecord,
  scopeEnv: Record<string, string>,
  signal: AbortSignal,
  options?: { accountSelection?: ExecutionAccountSelection; requiresAppServerWorkspace?: true; panel?: true },
) {
  const catConfig = catRegistry.tryGet(catId)?.config;
  const workspace = await freezeExecutionWorkspace({
    threadStore: threads,
    threadId: source.threadId,
    userId: source.userId,
    provider: options?.panel ? catConfig?.provider : 'openai',
    requiresAppServerWorkspace: options?.requiresAppServerWorkspace,
    signal,
  });
  const binding = freezeExecutionAccountBinding({
    catId,
    model: getCatModel(catId),
    catConfig,
    workspace,
    ...(options?.accountSelection ? { accountSelection: options.accountSelection } : {}),
  });
  if (options?.panel) return { workspace, binding, callbackEnv: scopeEnv };
  const account = binding.resolvedAccount;
  const providerEnv =
    account?.authType === 'api_key'
      ? resolveEnvMap(
          'openai',
          undefined,
          { apiKey: account.apiKey, baseUrl: account.baseUrl, baseModel: binding.catConfig?.defaultModel },
          extractUserEnvTemplates(account.envVars ?? {}),
        )
      : {};
  const callbackEnv = { ...scopeEnv, ...providerEnv, ...(account ? { CODEX_AUTH_MODE: account.authType } : {}) };
  return { workspace, binding, callbackEnv };
}

export async function assertWatcherSessionBinding(
  sessions: ISessionChainStore,
  session: SessionRecord,
  mode: 'watcher' | 'watcher_panel',
  signal: AbortSignal,
): Promise<SessionRecord> {
  const chainKey = (mode === 'watcher' ? watcherSessionChainKey : watcherPanelSessionChainKey)(
    session.userId,
    session.catId,
    session.threadId,
  );
  const current = await awaitStoreRead(Promise.resolve(sessions.getByChainKey(chainKey)), { signal });
  if (
    !current ||
    current.id !== session.id ||
    current.status !== 'active' ||
    current.sessionPurpose !== 'watcher' ||
    current.cliSessionId !== session.cliSessionId
  )
    throw new Error('watcher_native_binding_mismatch');
  return current;
}

/** Project only the native profile and the frozen role/account scope. Watchers supply their own tool surface. */
export async function capturePluginWatcherOptions(
  service: AgentService,
  launch: Awaited<ReturnType<typeof watcherProviderLaunch>>,
  sessions: ISessionChainStore,
  currentSession: () => SessionRecord | undefined,
  policy: NonNullable<AgentServiceOptions['toolExecutionPolicy']>,
  signal: AbortSignal,
) {
  const { workspace, binding } = launch;
  const mode = policy.mode;
  if (mode !== 'watcher' && mode !== 'watcher_panel') throw new Error('watcher_tool_policy_mismatch');
  if (!(mode === 'watcher' ? service.watcherModes?.bounded : service.watcherPanel)) return {};
  const { codexOrdinaryNativeProfile } =
    (await service.captureInvocationOptions?.({
      signal,
      workingDirectory: workspace.workingDirectory,
      ...(workspace.usesDefaultWorkspace ? { usesDefaultWorkspace: true } : {}),
      toolExecutionPolicy: policy,
      accountEnv: binding.accountEnv,
      accountRef: binding.resolvedAccount?.id,
      mcpSupport: false,
    })) ?? {};
  return {
    codexOrdinaryNativeProfile,
    executionAccountProjectRoot: binding.projectRoot,
    executionPreferences: binding.executionPreferences,
    accountEnv: binding.accountEnv,
    codexLaunchPolicy: {
      ...(binding.codexLaunchPolicy ?? captureCodexLaunchPolicy()),
      sandboxMode: 'read-only' as const,
      approvalPolicy: 'never' as const,
    },
    assertSessionBindingCurrent: async () => {
      const session = currentSession();
      if (!session) throw new Error('watcher_native_binding_mismatch');
      await assertWatcherSessionBinding(sessions, session, mode, signal);
    },
  };
}

/** Bind each lazy plugin call to the exact watcher execution's Windows Job. */
export async function* invokeWatcherProvider(
  executions: ITurnExecutionStore,
  service: AgentService,
  prompt: string,
  options: AgentServiceOptions & { auditContext: AuditContext & { executionId: string } },
  controlOnly = false,
) {
  const owner = options.auditContext;
  options.signal?.throwIfAborted();
  const processOwned = service.windowsProviderHosts && (service.watcherModes?.bounded || service.watcherPanel);
  const scope = processOwned
    ? process.platform === 'win32'
      ? await createWindowsProviderHostScope({ execution: owner })
      : createUnixProviderHostScope({ execution: owner })
    : undefined;
  try {
    options.signal?.throwIfAborted();
    if (!controlOnly && !(await executions.markProviderStarted(owner.invocationId, Date.now())) && scope)
      throw new Error('watcher_provider_entry_fence_rejected');
    const iterator = bindWindowsProviderHostScope(() => service.invoke(prompt, options)[Symbol.asyncIterator](), scope);
    yield* { [Symbol.asyncIterator]: () => iterator };
  } finally {
    if (scope) {
      const confirmed = await waitForWindowsProviderFinalization(owner, () => scope.close(), {
        onConfirmed: async () => {
          await executions.recordProviderTeardown(owner.invocationId, Date.now());
          scope.clearEvidence();
        },
      });
      if (!confirmed) throw new Error('watcher_provider_teardown_unconfirmed');
    }
  }
}

/** Only the watcher role's exact session and an owner-settled ordinary source may enter this invocation. */
export async function loadWatcherInvocationSession(
  sessions: ISessionChainStore,
  sessionId: string,
  source: TurnExecutionRecord,
  signal?: AbortSignal,
): Promise<SessionRecord> {
  const current = await awaitStoreRead(Promise.resolve(sessions.get(sessionId)), { signal });
  if (
    !current ||
    current.sessionPurpose !== 'watcher' ||
    current.userId !== source.userId ||
    current.threadId !== source.threadId ||
    source.executionKind !== 'ordinary' ||
    source.status === 'running' ||
    !source.responseSettlement ||
    !source.settledSequence
  )
    throw new Error('watcher_source_not_settled_ordinary');
  return current;
}
