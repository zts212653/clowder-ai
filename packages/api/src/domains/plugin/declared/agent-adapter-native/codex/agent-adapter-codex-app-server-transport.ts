import { createHash } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import type { AgentAdapterFileResource } from '@clowder-ai/agent-contract';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { AccountStoreVerdictError } from '../../../../../config/account-store-format.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import {
  codexApiSharesConversationState,
  resolveCodexAccountLaunch,
} from '../../../../../config/codex-account-launch.js';
import {
  codexGatewayCredentialVersion,
  codexGatewayLegacyProfile,
  codexGatewayProfileIdentity,
  codexGatewayProfileInput,
} from '../../../../../config/codex-execution-account.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import {
  codexAccountProxyEnvironment,
  sameCodexAccountProxyEnvironment,
} from '../../../../../utils/codex-network-environment.js';
import { windowsProviderHostScopeFor } from '../../../../../utils/windows-provider-host.js';
import type { LiveRunPort } from '../../../../concierge/live/live-native-port.js';
import { appendCatCafeGithubWriteRouting } from '../../../../cats/services/agents/providers/codex-app-approval-routing.js';
import {
  launchWithVerifiedMessageImages,
  VerifiedMessageImageError,
} from '../../../../cats/services/agents/verified-message-image-input.js';
import type { PreparedProviderRequestV1 } from '../../../../cats/services/types.js';
import { createLiveCompanionWorkerPort } from '../../../../concierge/live/companion/live-companion-worker-port.js';
import {
  watcherOpenPort,
  watcherPanelOpenPort,
  watcherPanelTurnPort,
  watcherTurnPort,
} from '../../../../concierge/watcher/watcher-adapter-ports.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { createAgentContinuationRecorder } from '../../agent-adapter/agent-continuation-recorder.js';
import { createAgentFilePorts } from '../../agent-adapter/agent-file-resources.js';
import { createAgentInteractionPort } from '../../agent-adapter/agent-interaction-port.js';
import {
  agentProfileKey,
  openAgentNativeProfile,
  refuseAgentLaunch as rejected,
} from '../../agent-adapter/agent-launch-gatekeeper.js';
import {
  createAgentOpeningProcess,
  finishAgentOpening,
  openDeclaredAgentConnection,
} from '../../agent-adapter/agent-opening-process.js';
import { retainAgentDiagnosticLine } from '../../agent-adapter/agent-served-model-observation.js';
import { createAgentGeneratedImagePort } from '../../agent-adapter/agent-generated-image-port.js';
import { boundCatalogProbe, createDeclaredCatalogReader } from '../../agent-adapter/declared-catalog-reader.js';
import { isVerifiedAgentArchive } from '../../agent-adapter/verified-agent-archive.js';
import { codexAdapter } from '../../agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';
import { createCodexAppServerObservation } from './agent-adapter-codex-app-server-observation.js';
import { codexNativeControlsFor, grantCodexLocalSessions } from './agent-adapter-codex-v2-f322.js';
import { planCodexV2LiveProcess, readCodexV2LiveScope } from './agent-adapter-codex-v2-live-launch.js';
import {
  codexV2OAuthBindings,
  codexV2OAuthRoleRef,
  hasCodexAppServerBinding,
  readCodexV2OAuthScope,
} from './agent-adapter-codex-v2-oauth.js';
import {
  captureOrdinaryCodexOptions,
  ordinaryCodexRole,
  planOrdinaryCodexProcess,
  readOrdinaryCodexScope,
} from './agent-adapter-codex-v2-ordinary.js';
import { planCodexV2WatcherProcess, readCodexV2WatcherScope } from './agent-adapter-codex-v2-watcher-launch.js';

const memberRef = codexV2OAuthRoleRef;

type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type GeneratedImageHome = Parameters<typeof createAgentGeneratedImagePort>[0];
type RegisteredTurns = Map<
  string,
  {
    instructions: string;
    scopeKey: string;
    gatewayProxyEnv?: Readonly<Record<string, string>>;
    nativeId?: string;
    exactSavedResume?: boolean;
    watcherMode?: 'watcher' | 'watcher_panel';
    live?: LiveRunPort;
    memoryCuration?: 'summarize' | 'recall';
    serverNames?: readonly string[];
    observation?: ReturnType<typeof createCodexAppServerObservation>;
    generatedImageHome?: GeneratedImageHome;
  }
>;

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

/** Host-only. The normal transport and native import use the same saved role and gateway checks. */
export function resolveCodexV2Gateway(context: AgentAdapterV2HostContext | undefined, model: unknown) {
  const launch = context?.nativeLaunch;
  const account = context?.executionAccount;
  if (
    !launch?.descriptor ||
    !account ||
    context?.toolExecutionPolicy ||
    launch.unsupportedFeatures ||
    !launch.durableSessionId ||
    !launch.projectRoot ||
    !isAbsolute(launch.projectRoot) ||
    !launch.workingDirectory ||
    !isAbsolute(launch.workingDirectory) ||
    context?.cwd !== launch.workingDirectory ||
    account.authType !== 'api_key' ||
    launch.descriptor.authMode !== 'api_key' ||
    launch.descriptor.managed ||
    account.accountRef !== launch.descriptor.accountRef ||
    account.accountRevision !== launch.descriptor.accountRevision
  )
    rejected('role or frozen execution coordinates unavailable');
  const role = catRegistry.tryGet(launch.catId)?.config;
  if (
    !role ||
    !hasCodexAppServerBinding(role) ||
    role.clientId !== 'openai' ||
    role.carrier !== 'app_server' ||
    role.configurationSource !== 'managed_account' ||
    role.accountBindingMode !== 'override' ||
    role.accountRef !== account.accountRef ||
    !isCatAvailable(launch.catId)
  )
    rejected('saved role has no active Codex App Server binding');
  const profile = resolveByAccountRef(launch.projectRoot, account.accountRef);
  if (
    !profile ||
    profile.client !== 'openai' ||
    profile.authType !== 'api_key' ||
    profile.syntheticNative ||
    !profile.apiKey ||
    !profile.baseUrl ||
    !URL.canParse(profile.baseUrl) ||
    validateRuntimeProviderBinding('openai', profile, typeof model === 'string' ? model : undefined)
  )
    rejected('custom gateway unavailable');
  const url = new URL(profile.baseUrl);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  const credentialVersion = codexGatewayCredentialVersion(profile.baseUrl, profile.apiKey);
  const current = resolveCodexAccountLaunch(profile, { cwd: launch.workingDirectory });
  if (
    (!loopback && url.protocol !== 'https:') ||
    url.hostname === 'api.openai.com' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    codexApiSharesConversationState(profile.authType, profile.baseUrl) ||
    credentialVersion !== launch.credentialVersion ||
    current.accountRevision !== account.accountRevision ||
    current.accountOwnerRoot !== launch.descriptor.accountOwnerRoot
  )
    rejected('custom gateway binding changed or is unsupported');
  return {
    catId: launch.catId,
    durableSessionId: launch.durableSessionId,
    accountRevision: account.accountRevision,
    apiKey: profile.apiKey,
    baseUrl: profile.baseUrl,
    proxyEnv: codexAccountProxyEnvironment(profile.envVars, loopback),
    loopback,
    credentialVersion,
    legacyDescriptor: current,
    workingDirectory: launch.workingDirectory,
    beforeProviderLaunch: launch.beforeProviderLaunch,
  };
}

function invocationSessionId(
  action: 'openSession' | 'startTurn',
  params: Record<string, unknown>,
  context: AgentAdapterV2HostContext | undefined,
) {
  if (context?.action !== action || !context.invocationId || params.sessionId !== context.invocationId)
    rejected('invocation mismatch');
  return context.invocationId;
}

type FailureHandlers = Map<string, (detail: { code?: string; message: string }) => void>;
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

async function openSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  failureHandlers: FailureHandlers,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  declared: DeclaredConnection | undefined,
) {
  const sessionId = invocationSessionId('openSession', params, context);
  const gateway = resolveCodexV2Gateway(context, params.model);
  const imported = context?.nativeLaunch?.codexImportedHistory;
  if (imported) {
    if (context?.action !== 'openSession' || imported.nativeSessionId !== context.requestedNativeSessionId)
      rejected('import does not match the exact resume request');
    if (!imported.published)
      return {
        ok: false,
        code: 'resume_unavailable',
        reason: 'This Codex history has not been imported for this adapter',
      };
  }
  const scope = windowsProviderHostScopeFor(sessionId);
  if (
    !scope ||
    scope.execution.catId !== gateway.catId ||
    admitted.has(sessionId) ||
    typeof params.instructions !== 'string'
  )
    rejected('Windows invocation Job unavailable');
  const cwd = await realpath(gateway.workingDirectory);
  const identity = codexGatewayProfileIdentity(cwd, gateway);
  const scopeKey = agentProfileKey(identity);
  const instructions = params.instructions;
  if (!declared) rejected('declared App Server connection is unavailable');
  const home = await openAgentNativeProfile(identity, codexGatewayLegacyProfile);
  const assertCurrent = async () => {
    if (windowsProviderHostScopeFor(sessionId) !== scope) rejected('native process execution changed');
    await context?.nativeLaunch?.assertSessionBindingCurrent?.();
  };
  const { stageProfileFile } = createAgentFilePorts(
    declared.files?.filter((file) => file.access === 'stage' && file.immutable) ?? [],
    { profile: home },
    assertCurrent,
  );
  let staged = false;
  let observation: ReturnType<typeof createCodexAppServerObservation> | undefined;
  let generatedImageHome: GeneratedImageHome | undefined;
  const waitForActiveWriter =
    context?.action === 'openSession' &&
    Boolean(context.requestedNativeSessionId) &&
    !imported &&
    !context.nativeLaunch?.watcher &&
    !context.nativeLaunch?.live &&
    !context.nativeLaunch?.memoryCuration;
  const opening = createAgentOpeningProcess({
    signal,
    mayReplace:
      imported && context?.action === 'openSession' && context.requestedNativeSessionId
        ? () => windowsProviderHostScopeFor(sessionId) === scope && !admitted.has(sessionId)
        : undefined,
    async launch(lifetime) {
      if (!staged) rejected('native process profile configuration was not prepared');
      if ((await realpath(gateway.workingDirectory)) !== cwd) rejected('physical workspace changed');
      const current = resolveCodexV2Gateway(context, params.model);
      if (
        agentProfileKey(codexGatewayProfileIdentity(cwd, current)) !== scopeKey ||
        !sameCodexAccountProxyEnvironment(gateway.proxyEnv, current.proxyEnv)
      )
        rejected('selected account proxy configuration changed');
      await assertCurrent();
      observation = createCodexAppServerObservation();
      generatedImageHome = { root: home, plan: declared.plan };
      const process = await openDeclaredAgentConnection(declared, {
        invocationId: sessionId,
        cwd,
        home,
        args: ['app-server'],
        signal: lifetime,
        env: {
          CODEX_HOME: home,
          CODEX_SQLITE_HOME: home,
          CLOWDER_CODEX_V2_GATEWAY_KEY: current.apiKey,
          ...current.proxyEnv,
        },
        onFailure: (detail) => failureHandlers.get(sessionId)?.(detail),
        assertCurrent,
      });
      return observation.wrap(process);
    },
  });
  const result = await finishAgentOpening(opening, () =>
    invokeModule(
      'openSession',
      {
        ...params,
        cwd,
        waitForActiveWriter,
        processPlanId: declared.plan.id,
        gatewayProfile: codexGatewayProfileInput(cwd, gateway, Boolean(imported)),
      },
      signal,
      {
        ...opening.ports,
        async stageProfileFile(file, signal) {
          await stageProfileFile!(file, signal);
          staged = true;
        },
      },
    ),
  );
  if (result.ok) {
    admitted.set(sessionId, {
      instructions,
      scopeKey,
      gatewayProxyEnv: gateway.proxyEnv,
      nativeId: result.binding.nativeSessionId,
      observation,
      generatedImageHome,
    });
  }
  return result;
}

async function openOAuthSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  failureHandlers: FailureHandlers,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  ordinary: boolean,
  declared: DeclaredConnection | undefined,
) {
  const sessionId = invocationSessionId('openSession', params, context);
  if (context?.action !== 'openSession' || typeof params.instructions !== 'string' || admitted.has(sessionId))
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
  const savedBinding = requested ? await codexV2OAuthBindings.inspect(scope.key, requested) : undefined;
  if (requested && !savedBinding)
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
  let observation: ReturnType<typeof createCodexAppServerObservation> | undefined;
  let generatedImageHome: GeneratedImageHome | undefined;
  let accountScope: string | undefined;
  let accountAuthorized = false;
  const identity = watcherScope?.account.mode === 'managed' ? context.nativeLaunch?.descriptor?.identity : undefined;
  const expectedAccountProof = identity
    ? createHash('sha256')
        .update(JSON.stringify([identity.userId, identity.workspaceId]))
        .digest('hex')
    : undefined;
  const opening = createAgentOpeningProcess({
    signal,
    mayReplace:
      requested && ordinaryPlan && !context.nativeLaunch?.codexImportedHistory
        ? () => !accountScope && windowsProviderHostScopeFor(sessionId) === job && !admitted.has(sessionId)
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
      if (observeServedModel || codexHome || context.nativeLaunch?.messageImageInput)
        observation = createCodexAppServerObservation();
      const env = observeServedModel ? { ...plan.env, CLOWDER_AGENT_OBSERVE_SERVED_MODEL: '1' } : plan.env;
      const observeStderr =
        observeServedModel && observation
          ? { onLine: observation.observeStderr, retainLine: retainAgentDiagnosticLine }
          : undefined;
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
        signal: lifetime,
        onFailure: (detail) => failureHandlers.get(sessionId)?.(detail),
        observeStderr,
        async assertCurrent() {
          if (windowsProviderHostScopeFor(sessionId) !== job) rejected('native process execution changed');
          await context.nativeLaunch?.assertSessionBindingCurrent?.();
        },
      });
      return observation ? observation.wrap(process) : process;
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
          resume: requested ? { nativeSessionId: requested, onUnavailable: 'fail' } : undefined,
          waitForActiveWriter:
            Boolean(requested) && !background && !liveScope && !context.nativeLaunch?.codexImportedHistory,
          ...(livePlan
            ? { nativePolicy: livePlan.nativePolicy, liveMcpServers: livePlan.liveMcpServers }
            : processPlan
              ? { nativePolicy: processPlan.nativePolicy, mcpPolicy: processPlan.mcpPolicy }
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
                  () => accountAuthorized && !signal.aborted,
                  watcherPlan.disabledMcpServers,
                ),
              }
            : watcher?.panel && watcherPlan
              ? {
                  watcher: watcherPanelOpenPort(
                    watcher.panel,
                    instructions,
                    () => accountAuthorized && !signal.aborted,
                    watcherPlan.disabledMcpServers,
                  ),
                }
              : {}),
          ...(ordinary || watcher
            ? {
                async authorizeAccount(proof: string, requestedSignal: AbortSignal) {
                  const lifetime = AbortSignal.any([signal, requestedSignal]);
                  lifetime.throwIfAborted();
                  if (
                    !opening.opened() ||
                    accountScope ||
                    typeof proof !== 'string' ||
                    !/^[a-f0-9]{64}$/u.test(proof) ||
                    (watcherScope?.account.mode === 'managed' && proof !== expectedAccountProof)
                  )
                    return false;
                  accountScope = createHash('sha256')
                    .update(JSON.stringify([scope.key, proof]))
                    .digest('hex');
                  accountAuthorized = !savedBinding || (await savedBinding.matchesAccount(accountScope));
                  lifetime.throwIfAborted();
                  return accountAuthorized;
                },
              }
            : {}),
        },
      ),
    requested,
  );
  if (!result.ok) return result;
  const { nativeSessionId } = result.binding;
  signal.throwIfAborted();
  if ((ordinary || watcher) && (!accountAuthorized || !accountScope))
    rejected('the native Codex account binding could not be recorded');
  if (!savedBinding && !(await codexV2OAuthBindings.record(scope.key, nativeSessionId, accountScope)))
    rejected('the managed OAuth native binding could not be recorded');
  admitted.set(sessionId, {
    instructions,
    scopeKey: scope.key,
    nativeId: nativeSessionId,
    serverNames,
    exactSavedResume: Boolean(requested && ordinary && !context.nativeLaunch?.codexImportedHistory),
    watcherMode: watcher?.mode,
    live: liveScope?.live.call,
    memoryCuration: context.nativeLaunch?.memoryCuration?.purpose,
    ...(observation ? { observation } : {}),
    generatedImageHome,
  });
  return result;
}

async function startTurn(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  failureHandlers: FailureHandlers,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  usesOAuth: boolean,
  ordinary: boolean,
) {
  const sessionId = invocationSessionId('startTurn', params, context);
  if (context?.action === 'startTurn' && context.recordNativeExitDetail)
    failureHandlers.set(sessionId, context.recordNativeExitDetail);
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
  const prior = admitted.get(sessionId);
  const prompt = params.prompt;
  if (
    !prior ||
    prior.watcherMode !== watcher?.mode ||
    prior.live !== live?.call ||
    prior.memoryCuration !== curation?.purpose ||
    prior.scopeKey !== scopeKey ||
    params.invocationId !== sessionId ||
    typeof prompt !== 'string'
  )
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
    if (!watcher.bounded || !prior.nativeId) rejected('watcher native binding unavailable');
    return invokeModule('startTurn', params, signal, {
      watcher: watcherTurnPort(
        watcher.bounded,
        prior.nativeId,
        () => !signal.aborted && admitted.get(sessionId) === prior,
        async () => {
          await prepareTurn();
          await context?.nativeLaunch?.assertSessionBindingCurrent?.();
        },
      ),
    });
  }
  if (watcher?.mode === 'watcher_panel') {
    if (!watcher.panel || !prior.nativeId) rejected('watcher panel native binding unavailable');
    return invokeModule('startTurn', params, signal, {
      watcher: watcherPanelTurnPort(
        watcher.panel,
        prior.nativeId,
        signal,
        () => admitted.get(sessionId) === prior,
        async () => {
          await prepareTurn();
          await context?.nativeLaunch?.assertSessionBindingCurrent?.();
        },
      ),
    });
  }
  await prepareTurn();
  if (usesOAuth) await context?.nativeLaunch?.assertSessionBindingCurrent?.();
  else if (
    !sameCodexAccountProxyEnvironment(prior.gatewayProxyEnv, resolveCodexV2Gateway(context, params.model).proxyEnv)
  )
    rejected('selected account proxy configuration changed');
  signal.throwIfAborted();
  if (live && prior.nativeId) {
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
            isCurrent: () => admitted.get(sessionId) === prior,
          })
        : undefined;
    const observation = prior.observation;
    const observeServedModel =
      context?.action === 'startTurn' &&
      (context.nativeLaunch?.codexLaunchPolicy ?? context.nativeLaunch?.codexOrdinary?.policy)
        ?.servedModelObservation !== 'off';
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
            onRecorded: observation?.resetTurn,
            async assertCurrent() {
              await assertBinding();
              if (admitted.get(sessionId) !== prior || windowsProviderHostScopeFor(sessionId) !== job)
                rejected('capacity continuation lost its admitted session');
            },
          })
        : undefined;
    if (observation && prior.nativeId) observation.begin(prior.nativeId, signal);
    const publishGeneratedImage = createAgentGeneratedImagePort(
      prior.generatedImageHome,
      prior.nativeId,
      context?.action === 'startTurn' ? context : undefined,
      async () => {
        await assertBinding?.();
        if (admitted.get(sessionId) !== prior) rejected('native image session changed');
      },
    );
    const input = paths?.length ? { ...params, nativeImagePaths: paths } : params;
    if (!question && !observation && !recordContinuation && !publishGeneratedImage)
      return invokeModule('startTurn', input, signal);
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
        for await (const event of stream) {
          const candidate = event as { type?: unknown; outcome?: unknown } | null;
          if (candidate?.type === 'done' && candidate.outcome === 'completed' && context?.action === 'startTurn') {
            const facts = observeServedModel ? observation?.snapshot() : undefined;
            if (facts) context.recordNativeServedModel?.(facts);
          }
          if (candidate?.type === 'done' && candidate.outcome === 'failed' && context?.action === 'startTurn') {
            const cliDiagnostics = observation?.snapshotFailure(context.invocationId);
            if (cliDiagnostics)
              context.recordNativeExitDetail?.({ message: cliDiagnostics.publicSummary, cliDiagnostics });
          }
          yield event;
        }
      } finally {
        await question?.close();
      }
    })();
  };
  if (!imageInput) return invokeTurn();
  if (!prior.observation || !prior.nativeId) rejected('image input has no owned Codex App Server connection');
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
    const admitted: RegisteredTurns = new Map();
    const failureHandlers: FailureHandlers = new Map();
    const capabilities = 'capabilities' in declaration ? declaration.capabilities : undefined;
    const supportsWatcher = capabilities?.watcher === true;
    const supportsPanel = capabilities?.watcherPanel === true;
    const supportsLive = capabilities?.liveCompanion === true;
    const supportsMemoryCuration = capabilities?.memoryCuration === true;
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      const watcher = context?.nativeLaunch?.watcher;
      const live = context?.nativeLaunch?.live;
      if (
        live &&
        (!supportsLive || !ordinaryCodexRole(context?.nativeLaunch?.catId) || !context?.nativeLaunch?.codexOrdinary)
      )
        rejected('Live requires the approved native Codex contribution and an available role');
      if (
        context?.nativeLaunch?.memoryCuration &&
        (!supportsMemoryCuration ||
          watcher ||
          !ordinaryCodexRole(context.nativeLaunch.catId) ||
          !context.nativeLaunch.codexOrdinary ||
          context.toolExecutionPolicy?.mode !== 'read_only')
      )
        rejected('memory curation requires the approved native Codex package and a read-only Host grant');
      if (
        watcher &&
        (watcher.mode === 'watcher'
          ? !supportsWatcher || !watcher.bounded || watcher.panel
          : !supportsPanel || !watcher.panel || watcher.bounded)
      )
        rejected('watcher access requires the approved package and Host grant');
      const ordinary =
        context?.nativeLaunch?.codexOrdinary !== undefined ||
        ordinaryCodexRole(context?.nativeLaunch?.catId) !== undefined;
      const usesOAuth = Boolean(watcher) || ordinary || context?.executionAccount?.authType === 'oauth';
      switch (action) {
        case 'openSession':
          if (usesOAuth)
            return openOAuthSession(
              invokeModule,
              admitted,
              failureHandlers,
              params,
              signal,
              context,
              ordinary,
              declared,
            );
          return openSession(invokeModule, admitted, failureHandlers, params, signal, context, declared);
        case 'startTurn':
          return startTurn(invokeModule, admitted, failureHandlers, params, signal, context, usesOAuth, ordinary);
        case 'input': {
          const session = typeof params.sessionId === 'string' ? admitted.get(params.sessionId) : undefined;
          if (session?.watcherMode || session?.memoryCuration || session?.live)
            return { status: 'rejected', reason: 'invalid_input' };
          if (Array.isArray(params.images) && params.images.length)
            return { status: 'rejected', reason: 'invalid_input' };
          break;
        }
        case 'release':
          if (typeof params.sessionId === 'string') {
            admitted.delete(params.sessionId);
            failureHandlers.delete(params.sessionId);
          }
          break;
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
    };
    return Object.assign(transport, {
      contextIdentity: { provider: 'openai', carrier: 'app_server' } as const,
      sessionLifetime: 'turn' as const,
      windowsProviderHosts: true as const,
      usesSessionInstructions: true as const,
      startTurnDeadlineAtWorker: true as const,
      nativeControlFor: (catId: string) => codexNativeControlsFor(catId, invokeModule, declared),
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
