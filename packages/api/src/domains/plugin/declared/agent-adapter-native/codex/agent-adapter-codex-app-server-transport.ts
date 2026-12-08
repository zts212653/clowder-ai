import { createHash } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterFileResource } from '@clowder-ai/agent-contract';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { AccountStoreVerdictError } from '../../../../../config/account-store-format.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { codexGatewayProfileIdentity } from '../../../../../config/codex-execution-account.js';
import { codexV2OAuthBindings } from '../../../../../config/native-accounts/codex-app-server-history-owner.js';
import {
  openCodexGatewaySession,
  resolveCodexV2Gateway,
} from '../../../../../config/native-accounts/codex-gateway-session.js';
import { readCodexV2OAuthScope } from '../../../../../config/native-accounts/codex-managed-app-server-scope.js';
import {
  captureOrdinaryCodexOptions,
  ordinaryCodexRole,
  planOrdinaryCodexProcess,
  readOrdinaryCodexScope,
} from '../../../../../config/native-accounts/codex-ordinary-launch.js';
import { withSelectedCodexControlAccount } from '../../../../../routes/local-session-readers.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { sameCodexAccountProxyEnvironment } from '../../../../../utils/codex-network-environment.js';
import { windowsProviderHostScopeFor } from '../../../../../utils/windows-provider-host.js';
import { appendCatCafeGithubWriteRouting } from '../../../../cats/services/agents/invocation/github-write-routing.js';
import {
  launchWithVerifiedMessageImages,
  VerifiedMessageImageError,
} from '../../../../cats/services/agents/verified-message-image-input.js';
import type { PreparedProviderRequestV1 } from '../../../../cats/services/types.js';
import { createLiveCompanionWorkerPort } from '../../../../concierge/live/companion/live-companion-worker-port.js';
import type { LiveRunPort } from '../../../../concierge/live/live-native-port.js';
import {
  watcherOpenPort,
  watcherPanelOpenPort,
  watcherPanelTurnPort,
  watcherTurnPort,
} from '../../../../concierge/watcher/watcher-adapter-ports.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { createAgentContinuationRecorder } from '../../agent-adapter/agent-continuation-recorder.js';
import { createAgentGeneratedImagePort } from '../../agent-adapter/agent-generated-image-port.js';
import { createAgentInteractionPort } from '../../agent-adapter/agent-interaction-port.js';
import { agentProfileKey, refuseAgentLaunch as rejected } from '../../agent-adapter/agent-launch-gatekeeper.js';
import {
  createAgentOpeningProcess,
  createRetainedAgentTransport,
  finishAgentOpening,
  openDeclaredAgentConnection,
  type RetainedAgentSessions,
} from '../../agent-adapter/agent-opening-process.js';
import { boundCatalogProbe, createDeclaredCatalogReader } from '../../agent-adapter/declared-catalog-reader.js';
import { createProcessNativeControls } from '../../agent-adapter/declared-native-controls.js';
import { isVerifiedAgentArchive } from '../../agent-adapter/verified-agent-archive.js';
import { codexAdapter, codexV2OAuthRoleRef, hasCodexAppServerBinding } from '../../agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';
import { grantCodexLocalSessions } from './agent-adapter-codex-v2-import.js';
import { planCodexV2LiveProcess, readCodexV2LiveScope } from './agent-adapter-codex-v2-live-launch.js';
import { planCodexV2WatcherProcess, readCodexV2WatcherScope } from './agent-adapter-codex-v2-watcher-launch.js';

const memberRef = codexV2OAuthRoleRef;

type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type GeneratedImageHome = Parameters<typeof createAgentGeneratedImagePort>[0];
type TurnState = {
  instructions: string;
  scopeKey: string;
  gatewayProxyEnv?: Readonly<Record<string, string>>;
  exactSavedResume?: boolean;
  live?: LiveRunPort;
  serverNames?: readonly string[];
  generatedImageHome?: GeneratedImageHome;
};
type RegisteredTurns = RetainedAgentSessions<TurnState>;

function codexWatcherModesFor(catId: string) {
  if (ordinaryCodexRole(catId)) return { bounded: true as const };
  const role = catRegistry.tryGet(catId)?.config;
  if (
    !role ||
    !hasCodexAppServerBinding(role) ||
    role.clientId !== 'openai' ||
    role.carrier !== 'app_server' ||
    role.configurationSource !== 'managed_account' ||
    !role.accountRef ||
    role.mcpSupport !== false ||
    (role.accountBindingMode !== 'follow' && role.accountBindingMode !== 'override') ||
    !isCatAvailable(catId)
  )
    return;
  try {
    const profile = resolveByAccountRef(resolveActiveProjectRoot(), role.accountRef);
    if (
      profile?.client === 'openai' &&
      profile.authType === 'oauth' &&
      profile.codex &&
      !profile.syntheticNative &&
      !profile.baseUrl &&
      !profile.apiKey &&
      !validateRuntimeProviderBinding('openai', profile, role.defaultModel)
    )
      return { bounded: true as const };
  } catch (error) {
    if (!(error instanceof AccountStoreVerdictError)) throw error;
  }
}

type DeclaredConnection = Parameters<typeof openDeclaredAgentConnection>[0] & {
  files?: readonly AgentAdapterFileResource[];
};

async function readCodexOAuthLaunch(
  context: AgentAdapterV2HostContext | undefined,
  job: NonNullable<ReturnType<typeof windowsProviderHostScopeFor>>,
  model: unknown,
  ordinary: boolean,
) {
  const launch = context?.nativeLaunch;
  if (launch?.watcher || launch?.memoryCuration)
    return { mode: 'background' as const, scope: await readCodexV2WatcherScope(context, job, model) };
  if (launch?.live) return { mode: 'live' as const, scope: await readCodexV2LiveScope(context, job) };
  if (ordinary) return { mode: 'ordinary' as const, scope: await readOrdinaryCodexScope(context, job) };
  return { mode: 'managed' as const, scope: await readCodexV2OAuthScope(context, model, job) };
}

async function openOAuthSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  sessionId: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  ordinary: boolean,
  declared: DeclaredConnection | undefined,
) {
  if (context?.action !== 'openSession' || typeof params.instructions !== 'string')
    rejected('managed OAuth open is outside the current invocation');
  const job = windowsProviderHostScopeFor(sessionId);
  if (!job) rejected('Windows invocation Job unavailable');
  const requested = context.requestedNativeSessionId;
  const watcher = context.nativeLaunch?.watcher;
  const background = watcher ?? context.nativeLaunch?.memoryCuration;
  const launch = await readCodexOAuthLaunch(context, job, params.model, ordinary);
  const { scope } = launch;
  const watcherScope = launch.mode === 'background' ? launch.scope : undefined;
  const liveScope = launch.mode === 'live' ? launch.scope : undefined;
  const nativeScope = launch.mode === 'ordinary' ? launch.scope : undefined;
  const identity = watcherScope?.account.mode === 'managed' ? context.nativeLaunch?.descriptor?.identity : undefined;
  const binding = await codexV2OAuthBindings.open(scope.key, requested, {
    signal,
    requireAccount: ordinary || Boolean(watcher),
    expectedAccount: identity
      ? createHash('sha256')
          .update(JSON.stringify([identity.userId, identity.workspaceId]))
          .digest('hex')
      : undefined,
  });
  if (!binding)
    return {
      ok: false,
      code: background ? 'resume_unavailable' : 'failed',
      reason: 'Ownership of the saved Codex OAuth history could not be verified',
    };
  const ordinaryPlan = nativeScope
    ? await planOrdinaryCodexProcess(nativeScope, signal, declared?.packageRoot)
    : undefined;
  const watcherPlan = watcherScope ? await planCodexV2WatcherProcess(watcherScope, signal) : undefined;
  const livePlan = liveScope ? await planCodexV2LiveProcess(liveScope, signal) : undefined;
  const processPlan = watcherPlan ?? ordinaryPlan;
  const instructions =
    watcher?.bounded?.instructions ??
    (ordinary && !background && !liveScope
      ? appendCatCafeGithubWriteRouting(
          params.instructions,
          nativeScope?.ordinary.interactionPort ? 'interactive' : 'unavailable',
        )
      : params.instructions);
  const serverNames = livePlan?.liveMcpServers ?? processPlan?.mcpPolicy.map(({ name }) => name);
  signal.throwIfAborted();
  const observationEnabled =
    !background &&
    !liveScope &&
    (context.nativeLaunch?.codexLaunchPolicy ?? context.nativeLaunch?.codexOrdinary?.policy)?.servedModelObservation !==
      'off';
  let generatedImageHome: GeneratedImageHome | undefined;
  const opening = createAgentOpeningProcess({
    signal,
    mayReplace:
      requested && ordinaryPlan && !context.nativeLaunch?.codexImportedHistory
        ? () =>
            !binding.presentedAccount() && windowsProviderHostScopeFor(sessionId) === job && !admitted.has(sessionId)
        : undefined,
    async launch(lifetime) {
      await context.nativeLaunch?.assertSessionBindingCurrent?.();
      await ordinaryPlan?.assertLegacyCurrent();
      const current = await readCodexOAuthLaunch(context, job, params.model, ordinary);
      if (current.mode !== launch.mode || current.scope.key !== scope.key)
        rejected('managed OAuth execution scope changed');
      const plan = current.mode === 'managed' ? current.scope : (livePlan ?? processPlan);
      if (!plan) rejected('managed OAuth launch plan is unavailable');
      if (windowsProviderHostScopeFor(sessionId) !== job) rejected('native process execution changed');
      const observeServedModel =
        observationEnabled && (ordinaryPlan || (current.mode === 'managed' && current.scope.allowServedModelTrace));
      const codexHome =
        !background &&
        !liveScope &&
        !context.nativeLaunch?.memoryCuration &&
        typeof plan.env.CODEX_HOME === 'string' &&
        isAbsolute(plan.env.CODEX_HOME)
          ? plan.env.CODEX_HOME
          : undefined;
      const env = observeServedModel ? { ...plan.env, CLOWDER_AGENT_OBSERVE_SERVED_MODEL: '1' } : plan.env;
      if (!declared) rejected('declared App Server connection is unavailable');
      if (codexHome)
        generatedImageHome = {
          root: codexHome,
          sharedStateRoot: context.nativeLaunch?.descriptor?.managed
            ? context.nativeLaunch.descriptor.stateRoot
            : undefined,
          plan: declared.plan,
        };
      const process = await openDeclaredAgentConnection(declared, {
        invocationId: sessionId,
        cwd: current.scope.cwd,
        args: plan.args,
        recipe: plan.recipe,
        env,
        credentials: ordinaryPlan?.credentials,
        secretEnvironment: ordinaryPlan?.secretEnvironment,
        signal: lifetime,
        onFailure: (detail) => admitted.get(sessionId)?.onFailure?.(detail),
        async assertCurrent() {
          if (windowsProviderHostScopeFor(sessionId) !== job) rejected('native process execution changed');
          await context.nativeLaunch?.assertSessionBindingCurrent?.();
        },
      });
      return process;
    },
  });
  const result = await finishAgentOpening(
    opening,
    () =>
      invokeModule(
        'openSession',
        {
          ...params,
          cwd: scope.cwd,
          processPlanId: declared?.plan.id,
          instructions,
          planMode: nativeScope?.ordinary.explicitIdeate,
          inputDisabled: Boolean(context.nativeLaunch?.memoryCuration),
          resume: requested ? { nativeSessionId: requested, onUnavailable: 'fail' } : undefined,
          waitForActiveWriter:
            Boolean(requested) && !background && !liveScope && !context.nativeLaunch?.codexImportedHistory,
          ...(livePlan
            ? { nativePolicy: livePlan.nativePolicy, liveMcpServers: livePlan.liveMcpServers }
            : processPlan
              ? {
                  nativePolicy: processPlan.nativePolicy,
                  mcpPolicy: processPlan.mcpPolicy,
                  nativeMcp: ordinaryPlan?.nativeMcp,
                }
              : {}),
        },
        signal,
        {
          ...opening.ports,
          ...(watcher?.bounded && watcherPlan
            ? {
                watcher: watcherOpenPort(
                  watcher.bounded,
                  watcherPlan.providerInput,
                  () => binding.authorizedAccount() && !signal.aborted,
                  watcherPlan.disabledMcpServers,
                ),
              }
            : watcher?.panel && watcherPlan
              ? {
                  watcher: watcherPanelOpenPort(
                    watcher.panel,
                    instructions,
                    () => binding.authorizedAccount() && !signal.aborted,
                    watcherPlan.disabledMcpServers,
                  ),
                }
              : {}),
          ...(ordinary || watcher
            ? {
                authorizeAccount: (identity, signal) =>
                  opening.opened() ? binding.authorizeAccount(identity, signal) : Promise.resolve(false),
              }
            : {}),
        },
      ),
    requested,
  );
  if (!result.ok) return result;
  const { nativeSessionId } = result.binding;
  if (!(await binding.commit(nativeSessionId))) rejected('the native account binding could not be recorded');
  admitted.set(sessionId, {
    instructions,
    scopeKey: scope.key,
    nativeId: nativeSessionId,
    serverNames,
    exactSavedResume: Boolean(requested && ordinary && !context.nativeLaunch?.codexImportedHistory),
    live: liveScope?.live.call,
    generatedImageHome,
  });
  return result;
}

async function startTurn(
  invokeModule: ModuleInvoke,
  sessionId: string,
  prior: NonNullable<ReturnType<RegisteredTurns['get']>>,
  isCurrent: () => boolean,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  usesOAuth: boolean,
  ordinary: boolean,
) {
  let scopeKey: string;
  let questionScope:
    | {
        job: NonNullable<ReturnType<typeof windowsProviderHostScopeFor>>;
        ordinary: Awaited<ReturnType<typeof readOrdinaryCodexScope>>['ordinary'];
      }
    | undefined;
  let beforeProviderLaunch: Awaited<ReturnType<typeof readCodexV2OAuthScope>>['beforeProviderLaunch'];
  let gatewayProxyEnv: Readonly<Record<string, string>> | undefined;
  const watcher = context?.nativeLaunch?.watcher;
  const live = context?.nativeLaunch?.live;
  const curation = context?.nativeLaunch?.memoryCuration;
  const background = watcher ?? curation;
  const imageInput = context?.nativeLaunch?.messageImageInput;
  if (imageInput && (background || live)) rejected('this Codex session cannot accept image inputs');
  if (usesOAuth) {
    const job = windowsProviderHostScopeFor(sessionId);
    if (!job) rejected('Windows invocation Job unavailable');
    const current = await readCodexOAuthLaunch(context, job, params.model, ordinary);
    if (current.mode === 'ordinary') questionScope = { job, ordinary: current.scope.ordinary };
    scopeKey = current.scope.key;
    beforeProviderLaunch = current.scope.beforeProviderLaunch;
  } else {
    const gateway = resolveCodexV2Gateway(context, params.model);
    scopeKey = agentProfileKey(codexGatewayProfileIdentity(await realpath(gateway.workingDirectory), gateway));
    beforeProviderLaunch = gateway.beforeProviderLaunch;
    gatewayProxyEnv = gateway.proxyEnv;
  }
  const prompt = params.prompt;
  if (prior.live !== live?.call || prior.scopeKey !== scopeKey || typeof prompt !== 'string')
    rejected('turn is not bound to the authorized session');
  if (!usesOAuth && !sameCodexAccountProxyEnvironment(prior.gatewayProxyEnv, gatewayProxyEnv))
    rejected('selected account proxy configuration changed');
  const runtime = {
    provider: 'openai',
    carrier: 'app_server',
    protocol: 'json_rpc',
    ...(live || background || !ordinary ? { toolExecutionPolicy: 'read_only' as const } : {}),
    ...(typeof params.model === 'string' && params.model ? { model: params.model } : {}),
    ...(typeof params.effort === 'string' && params.effort ? { reasoningEffort: params.effort } : {}),
  } satisfies PreparedProviderRequestV1['runtime'];
  const tools = {
    finalSurface: 'declared_only',
    declaredServerNames: prior.serverNames ?? [],
    ...(curation || !ordinary ? { catCafeSchemas: [] } : {}),
  } satisfies PreparedProviderRequestV1['tools'];
  const prepareTurn = () =>
    beforeProviderLaunch?.({
      v: 1,
      message: { body: prompt },
      nativeInstructions: prior.instructions ? [{ body: prior.instructions }] : [],
      runtime,
      tools,
      providerNativeVisibility: 'unknown',
    });
  signal.throwIfAborted();
  if (watcher?.mode === 'watcher') {
    if (!watcher.bounded) rejected('watcher native binding unavailable');
    return invokeModule('startTurn', params, signal, {
      watcher: watcherTurnPort(
        watcher.bounded,
        prior.nativeId,
        () => !signal.aborted && isCurrent(),
        async () => {
          await prepareTurn();
          await context?.nativeLaunch?.assertSessionBindingCurrent?.();
        },
      ),
    });
  }
  if (watcher?.mode === 'watcher_panel') {
    if (!watcher.panel) rejected('watcher panel native binding unavailable');
    return invokeModule('startTurn', params, signal, {
      watcher: watcherPanelTurnPort(watcher.panel, prior.nativeId, signal, isCurrent, async () => {
        await prepareTurn();
        await context?.nativeLaunch?.assertSessionBindingCurrent?.();
      }),
    });
  }
  await prepareTurn();
  if (usesOAuth) await context?.nativeLaunch?.assertSessionBindingCurrent?.();
  else if (
    !sameCodexAccountProxyEnvironment(prior.gatewayProxyEnv, resolveCodexV2Gateway(context, params.model).proxyEnv)
  )
    rejected('selected account proxy configuration changed');
  signal.throwIfAborted();
  if (live) {
    return invokeModule('startTurn', params, signal, {
      live: createLiveCompanionWorkerPort(
        live.call,
        { hostSessionId: sessionId, nativeSessionId: prior.nativeId },
        signal,
        {
          prepare: beforeProviderLaunch,
          outcome: live.outcome,
          runtime,
          tools,
        },
      ),
    });
  }
  const invokeTurn = async (paths?: readonly string[]) => {
    const question =
      questionScope && prior.nativeId
        ? createAgentInteractionPort({
            ...questionScope.ordinary,
            owner: questionScope.job.execution,
            nativeId: prior.nativeId,
            providerId: 'openai',
            questionMethod: 'item/tool/requestUserInput',
            questionTitle: 'Codex 需要你的回答',
            elicitationMethod: 'mcpServer/elicitation/request',
            signal,
            isCurrent,
          })
        : undefined;
    const anchor = context?.nativeLaunch?.recoveryAnchor;
    const assertBinding = context?.nativeLaunch?.assertSessionBindingCurrent;
    const record = beforeProviderLaunch;
    const job = questionScope?.job;
    const recordContinuation =
      prior.exactSavedResume &&
      prior.instructions &&
      !imageInput &&
      context &&
      job &&
      record &&
      assertBinding &&
      anchor &&
      anchor.threadId === job.execution.threadId &&
      anchor.invocationId === sessionId &&
      anchor.invocationId === job.execution.invocationId &&
      anchor.promptMessageIds.length > 0 &&
      anchor.promptMessageIds.every((id) => id.trim())
        ? createAgentContinuationRecorder({
            signal,
            invocationId: sessionId,
            prepared: { runtime, tools, providerNativeVisibility: 'unknown' },
            record,
            async assertCurrent() {
              await assertBinding();
              if (!isCurrent() || windowsProviderHostScopeFor(sessionId) !== job)
                rejected('capacity continuation lost its admitted session');
            },
          })
        : undefined;
    const publishGeneratedImage = createAgentGeneratedImagePort(
      prior.generatedImageHome,
      prior.nativeId,
      context?.action === 'startTurn' ? context : undefined,
      async () => {
        await assertBinding?.();
        if (!isCurrent()) rejected('native image session changed');
      },
    );
    const input = paths?.length ? { ...params, nativeImagePaths: paths } : params;
    if (!question && !recordContinuation && !publishGeneratedImage) return invokeModule('startTurn', input, signal);
    const stream = (await invokeModule('startTurn', input, signal, {
      requestInteraction: question?.requestInteraction,
      recordContinuation,
      publishGeneratedImage,
    }).catch(async (error) => {
      await question?.close();
      throw error;
    })) as AsyncIterable<unknown> | undefined;
    if (typeof stream?.[Symbol.asyncIterator] !== 'function') {
      await question?.close();
      return stream;
    }
    return (async function* () {
      try {
        yield* stream;
      } finally {
        await question?.close();
      }
    })();
  };
  if (!imageInput) return invokeTurn();
  if (!prior.nativeId) rejected('image input has no owned Codex App Server connection');
  return launchWithVerifiedMessageImages(
    {
      ...imageInput,
      signal,
      createDirectory: () => mkdtemp(join(tmpdir(), 'codex-app-server-image-')),
      validate(images) {
        if (images.some(({ mimeType }) => mimeType === 'image/svg+xml'))
          throw new VerifiedMessageImageError(
            'image_input_invalid',
            'Codex App Server 图片需为 PNG/JPEG/GIF/WebP 格式。',
          );
      },
    },
    async (stage) => {
      const stream = (await invokeTurn(stage ? (await stage()).paths : undefined)) as
        | AsyncIterable<unknown>
        | undefined;
      if (typeof stream?.[Symbol.asyncIterator] !== 'function') rejected('Codex image turn did not return a stream');
      return stream;
    },
  );
}

/** The package owns App Server RPC; this resolver binds the Host transport to the admitted package. */
export function createCodexAppServerTransport(): ResolveAgentAdapterV2Transport {
  return (admission, declaration, invokeModule, packageRoot) => {
    if (!isVerifiedAgentArchive(admission, declaration, memberRef)) return;
    const processPlan =
      'launchPlan' in declaration ? declaration.launchPlan?.find(({ action }) => action === 'openSession') : undefined;
    const declared =
      processPlan && packageRoot
        ? {
            plan: processPlan,
            packageRoot,
            files: 'nativeFileResources' in declaration ? declaration.nativeFileResources : undefined,
          }
        : undefined;
    const catalogProbe = boundCatalogProbe(codexAdapter.pluginId, declaration);
    const capabilities = 'capabilities' in declaration ? declaration.capabilities : undefined;
    const supportsWatcher = capabilities?.watcher === true;
    const supportsPanel = capabilities?.watcherPanel === true;
    const supportsLive = capabilities?.liveCompanion === true;
    const supportsMemoryCuration = capabilities?.memoryCuration === true;
    const isOrdinary = (context: AgentAdapterV2HostContext | undefined) =>
      context?.nativeLaunch?.codexOrdinary !== undefined ||
      ordinaryCodexRole(context?.nativeLaunch?.catId) !== undefined;
    const usesOAuth = (context: AgentAdapterV2HostContext | undefined, ordinary: boolean) =>
      Boolean(context?.nativeLaunch?.watcher) || ordinary || context?.executionAccount?.authType === 'oauth';
    const transport = createRetainedAgentTransport<TurnState>(invokeModule, {
      open(sessionId, sessions, params, signal, context) {
        const ordinary = isOrdinary(context);
        return usesOAuth(context, ordinary)
          ? openOAuthSession(invokeModule, sessions, sessionId, params, signal, context, ordinary, declared)
          : openCodexGatewaySession(invokeModule, sessions, sessionId, params, signal, context, declared);
      },
      start(sessionId, prior, isCurrent, params, signal, context) {
        const ordinary = isOrdinary(context);
        return startTurn(
          invokeModule,
          sessionId,
          prior,
          isCurrent,
          params,
          signal,
          context,
          usesOAuth(context, ordinary),
          ordinary,
        );
      },
      async other(action, params, signal, context) {
        switch (action) {
          case 'catalog':
            if (context?.action !== 'catalog' || !catalogProbe)
              rejected('catalog request is outside its authorized scope');
            return invokeModule(action, params, signal, {
              readCatalog: createDeclaredCatalogReader(
                catalogProbe,
                { cwd: context.cwd, command: context.command },
                signal,
              ),
            });
          case 'listLocalSessions':
          case 'inspectLocalSession':
            if (context?.action !== action || !context.roleId) rejected('local history is outside the selected member');
            return invokeModule(
              action,
              params,
              signal,
              grantCodexLocalSessions(context.roleId, context.localSession, declared),
            );
        }
        return invokeModule(action, params, signal);
      },
    });
    return Object.assign(transport, {
      contextIdentity: { provider: 'openai', carrier: 'app_server' } as const,
      sessionLifetime: 'turn' as const,
      windowsProviderHosts: true as const,
      usesSessionInstructions: true as const,
      startTurnDeadlineAtWorker: true as const,
      nativeControlFor: (catId: string) =>
        'clientId' in declaration && declaration.sessionIdPattern
          ? createProcessNativeControls({
              catId,
              implementationKeys: [
                `plugin:${admission.instance.pluginId}/${declaration.id}`,
                ...(declaration.legacyRefs ?? []),
              ],
              carrier: 'app_server',
              clientId: declaration.clientId,
              pattern: declaration.sessionIdPattern,
              invoke: invokeModule,
              withAccountProcess: (role, input, signal, run, publishReview) =>
                withSelectedCodexControlAccount(role, input, declared, signal, run, publishReview),
            })
          : undefined,
      acceptsNativeImages: true as const,
      captureInvocationOptionsFor: (catId: string) =>
        captureOrdinaryCodexOptions(catId, {
          watcher: supportsWatcher || supportsPanel,
          liveCompanion: supportsLive,
          memoryCuration: supportsMemoryCuration,
        }),
      ...(supportsLive
        ? { liveCompanionFor: (catId: string) => (ordinaryCodexRole(catId) ? (true as const) : undefined) }
        : {}),
      ...(supportsPanel
        ? {
            watcherPanelFor: (catId: string) =>
              catRegistry.tryGet(catId)?.config.provider !== 'openai-chatgpt-pro' &&
              codexWatcherModesFor(catId)?.bounded
                ? (true as const)
                : undefined,
          }
        : {}),
      ...(supportsWatcher ? { codexWatcherModesFor } : {}),
      ...(supportsMemoryCuration
        ? { memoryCurationFor: (catId: string) => (ordinaryCodexRole(catId) ? (true as const) : undefined) }
        : {}),
    });
  };
}
