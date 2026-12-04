import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import {
  codexApiSharesConversationState,
  resolveCodexAccountLaunch,
} from '../../../../../config/codex-account-launch.js';
import { codexGatewayCredentialVersion } from '../../../../../config/codex-execution-account.js';
import { windowsProviderHostScopeFor } from '../../../../../utils/windows-provider-host.js';
import { appendCatCafeGithubWriteRouting } from '../../../../cats/services/agents/providers/codex-app-approval-routing.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter/agent-adapter-session-provider.js';
import { agentAdapterOpenResultSchema } from '../../agent-adapter/agent-adapter-session-wire.js';
import { codexV2CanaryPluginId as pluginId } from '../../agent-adapter-official-clients.js';
import { codexV2OAuthReceipt, codexV2OAuthRoleRef, readCodexV2OAuthScope } from './agent-adapter-codex-v2-oauth.js';
import {
  captureOrdinaryCodexOptions,
  ordinaryCodexQuestionPort,
  ordinaryCodexRole,
  planOrdinaryCodexProcess,
  readOrdinaryCodexScope,
} from './agent-adapter-codex-v2-ordinary.js';
import {
  codexV2AppServerArgs,
  codexV2SessionScopeKey,
  createPrivateCodexV2Home,
  inspectPinnedCodexExecutable,
  launchCodexV2AppServer,
  launchCodexV2Process,
  codexV2LaunchRejected as rejected,
  resolvePinnedExecutable,
} from './agent-adapter-codex-v2-process.js';

export { pluginId as codexV2CanaryPluginId };
const contributionId = 'codex-app-server';
const memberRef = codexV2OAuthRoleRef;
const priorArchiveDigest =
  'sha512-MPiGzrhRhJGO0rEWm8OXz1eBdRcGeJTAfBtlr7r1ZQfjHMx8z+ZbXbDJ++OUOQI/qb9LUardng9ovsZOP1DoQw==';
export const codexV2ImportArchiveDigest =
  'sha512-LS6wS+ebL81nx8UgcIcR/7OSaphNhdE8WrSq0czY+/nruZaKTiE26iFkrj4/QLSi8PmpUsi9yyXE1OCmGmJq7g==';
export const codexV2OAuthArchiveDigest =
  'sha512-8li4flI5QVWQn0SbtbnfAA/tvtVmL/pRMq/tzaWR2G/kBAvT+aSM/irLZdDHJySSctDL5azm2Azr8tRT+oF2jA==';
export const codexV2OrdinaryArchiveDigest =
  'sha512-dkecb2YtjK/EOcWMHILZjp5UY2mu3VgGX+pIMmzolqC9q6TwWK65o1gLJsJjNNW3HrQdMVXU8Wuh3IHPPOWsrA==';
type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type RegisteredTurns = Map<
  string,
  { instructions: string; scopeKey: string; nativeId?: string; serverNames?: readonly string[] }
>;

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
    role.agentProvider !== memberRef ||
    role.clientId !== 'openai' ||
    role.carrier !== 'app_server' ||
    role.configurationSource !== 'managed_account' ||
    role.accountBindingMode !== 'override' ||
    role.accountRef !== account.accountRef ||
    !isCatAvailable(launch.catId)
  )
    rejected('saved role is not an active canary');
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

async function openSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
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
  const scopeKey = codexV2SessionScopeKey(cwd, gateway);
  const instructions = params.instructions;
  let used = false;
  const result = agentAdapterOpenResultSchema.parse(
    await invokeModule('openSession', { ...params, cwd }, signal, {
      async openProcess(request, requested) {
        if (
          used ||
          request.hostSessionId !== sessionId ||
          request.args.length !== 1 ||
          request.args[0] !== codexV2AppServerArgs[0]
        )
          rejected('native process request exceeds its grant');
        used = true;
        const lifetime = AbortSignal.any([signal, requested]);
        lifetime.throwIfAborted();
        const command = await resolvePinnedExecutable(lifetime);
        if (!command) rejected('native executable unavailable');
        const home = await createPrivateCodexV2Home(cwd, gateway, imported ? 'custom' : 'clowder_gateway');
        const host = await scope.take();
        const current = resolveCodexV2Gateway(context, params.model);
        if ((await realpath(current.workingDirectory)) !== cwd) rejected('physical workspace changed');
        lifetime.throwIfAborted();
        return launchCodexV2Process(host, command, cwd, home, current);
      },
    }),
  );
  if (result.ok) {
    if (!used) rejected('native process was not opened');
    admitted.set(sessionId, { instructions, scopeKey });
  }
  return result;
}

async function openOAuthSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  ordinary = false,
) {
  const sessionId = invocationSessionId('openSession', params, context);
  if (context?.action !== 'openSession' || typeof params.instructions !== 'string' || admitted.has(sessionId))
    rejected('managed OAuth open is outside the current invocation');
  const job = windowsProviderHostScopeFor(sessionId);
  if (!job) rejected('Windows invocation Job unavailable');
  const requested = context.requestedNativeSessionId;
  const nativeScope = ordinary ? await readOrdinaryCodexScope(context, job) : undefined;
  const scope = nativeScope ?? (await readCodexV2OAuthScope(context, params.model, job));
  if (requested && !(await codexV2OAuthReceipt(scope.key, requested, false)))
    return { ok: false, code: 'failed', reason: 'Ownership of the saved Codex OAuth history could not be verified' };
  const ordinaryPlan = nativeScope ? await planOrdinaryCodexProcess(nativeScope, signal) : undefined;
  const instructions = ordinary
    ? appendCatCafeGithubWriteRouting(
        params.instructions,
        nativeScope?.ordinary.interactionPort ? 'interactive' : 'unavailable',
      )
    : params.instructions;
  const serverNames = ordinaryPlan?.mcpPolicy.map(({ name }) => name);
  signal.throwIfAborted();
  let used = false;
  let processOpened = false;
  let accountScope: string | undefined;
  let accountAuthorized = false;
  const result = agentAdapterOpenResultSchema.parse(
    await invokeModule(
      'openSession',
      {
        ...params,
        cwd: scope.cwd,
        instructions,
        resume: requested ? { nativeSessionId: requested, onUnavailable: 'fail' } : undefined,
        ...(ordinaryPlan ? { nativePolicy: ordinaryPlan.nativePolicy, mcpPolicy: ordinaryPlan.mcpPolicy } : {}),
      },
      signal,
      {
        ...(ordinary
          ? {
              async authorizeAccount(proof: string, requestedSignal: AbortSignal) {
                const lifetime = AbortSignal.any([signal, requestedSignal]);
                lifetime.throwIfAborted();
                if (!processOpened || accountScope || typeof proof !== 'string' || !/^[a-f0-9]{64}$/u.test(proof))
                  return false;
                accountScope = createHash('sha256')
                  .update(JSON.stringify([scope.key, proof]))
                  .digest('hex');
                accountAuthorized = !requested || (await codexV2OAuthReceipt(accountScope, requested, false));
                lifetime.throwIfAborted();
                return accountAuthorized;
              },
            }
          : {}),
        async openProcess(request, requestedSignal) {
          if (
            used ||
            request.hostSessionId !== sessionId ||
            request.args.length !== 1 ||
            request.args[0] !== 'app-server'
          )
            rejected('managed OAuth process request exceeds its grant');
          used = true;
          const lifetime = AbortSignal.any([signal, requestedSignal]);
          lifetime.throwIfAborted();
          const command = await resolvePinnedExecutable(lifetime);
          if (!command) rejected('native executable unavailable');
          const current = ordinaryPlan
            ? { ...(await readOrdinaryCodexScope(context, job)), ...ordinaryPlan }
            : await readCodexV2OAuthScope(context, params.model, job);
          if (current.key !== scope.key) rejected('managed OAuth execution scope changed');
          await context.nativeLaunch?.assertSessionBindingCurrent?.();
          await ordinaryPlan?.assertLegacyCurrent();
          const host = await job.take();
          lifetime.throwIfAborted();
          const process = launchCodexV2AppServer(host, {
            command,
            args: current.args,
            cwd: current.cwd,
            env: current.env,
          });
          processOpened = true;
          return process;
        },
      },
    ),
  );
  if (!result.ok) return result;
  if (!used || result.binding.state !== 'bound') rejected('managed OAuth connection did not observe a native ID');
  const { nativeSessionId } = result.binding;
  if (requested && nativeSessionId !== requested) rejected('managed OAuth connection changed the saved native ID');
  signal.throwIfAborted();
  if (
    ordinary &&
    (!accountAuthorized ||
      !accountScope ||
      (!requested && !(await codexV2OAuthReceipt(accountScope, nativeSessionId, true))))
  )
    rejected('the native Codex account binding could not be recorded');
  if (!requested && !(await codexV2OAuthReceipt(scope.key, nativeSessionId, true)))
    rejected('the managed OAuth native binding could not be recorded');
  admitted.set(sessionId, { instructions, scopeKey: scope.key, nativeId: nativeSessionId, serverNames });
  return result;
}

async function startTurn(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  usesOAuth: boolean,
  ordinary: boolean,
) {
  const sessionId = invocationSessionId('startTurn', params, context);
  let scopeKey: string;
  let questionScope:
    | {
        job: NonNullable<ReturnType<typeof windowsProviderHostScopeFor>>;
        ordinary: Awaited<ReturnType<typeof readOrdinaryCodexScope>>['ordinary'];
      }
    | undefined;
  let beforeProviderLaunch: Awaited<ReturnType<typeof readCodexV2OAuthScope>>['beforeProviderLaunch'];
  if (usesOAuth) {
    const job = windowsProviderHostScopeFor(sessionId);
    if (!job) rejected('Windows invocation Job unavailable');
    const ordinaryScope = ordinary ? await readOrdinaryCodexScope(context, job) : undefined;
    const current = ordinaryScope ?? (await readCodexV2OAuthScope(context, params.model, job));
    if (ordinaryScope) questionScope = { job, ordinary: ordinaryScope.ordinary };
    scopeKey = current.key;
    beforeProviderLaunch = current.beforeProviderLaunch;
  } else {
    const gateway = resolveCodexV2Gateway(context, params.model);
    scopeKey = codexV2SessionScopeKey(await realpath(gateway.workingDirectory), gateway);
    beforeProviderLaunch = gateway.beforeProviderLaunch;
  }
  const prior = admitted.get(sessionId);
  if (!prior || prior.scopeKey !== scopeKey || params.invocationId !== sessionId || typeof params.prompt !== 'string')
    rejected('turn is not bound to the authorized session');
  await beforeProviderLaunch?.({
    v: 1,
    message: { body: params.prompt },
    nativeInstructions: prior.instructions ? [{ body: prior.instructions }] : [],
    runtime: {
      provider: 'openai',
      carrier: 'app_server',
      protocol: 'json_rpc',
      ...(!ordinary ? { toolExecutionPolicy: 'read_only' as const } : {}),
      ...(typeof params.model === 'string' && params.model ? { model: params.model } : {}),
      ...(typeof params.effort === 'string' && params.effort ? { reasoningEffort: params.effort } : {}),
    },
    tools: {
      finalSurface: 'declared_only',
      declaredServerNames: prior.serverNames ?? [],
      ...(!ordinary ? { catCafeSchemas: [] } : {}),
    },
    providerNativeVisibility: 'unknown',
  });
  if (usesOAuth) await context?.nativeLaunch?.assertSessionBindingCurrent?.();
  signal.throwIfAborted();
  const question =
    questionScope && prior.nativeId
      ? ordinaryCodexQuestionPort(
          questionScope.ordinary,
          questionScope.job.execution,
          prior.nativeId,
          signal,
          () => admitted.get(sessionId) === prior,
        )
      : undefined;
  if (!question) return invokeModule('startTurn', params, signal);
  const stream = (await invokeModule('startTurn', params, signal, {
    requestInteraction: question.requestInteraction,
  }).catch(async (error) => {
    await question.close();
    throw error;
  })) as AsyncIterable<unknown> | undefined;
  if (typeof stream?.[Symbol.asyncIterator] !== 'function') {
    await question.close();
    return stream;
  }
  return (async function* () {
    try {
      yield* stream;
    } finally {
      await question.close();
    }
  })();
}

/** The package owns App Server RPC; this local canary only authorizes the Host transport. */
export function createCodexV2CanaryTransport(): ResolveAgentAdapterV2Transport {
  return ({ instance, packageRecord }, declaration, invokeModule) => {
    const digest = instance.packageDigest;
    if (
      process.platform !== 'win32' ||
      instance.pluginId !== pluginId ||
      packageRecord.pluginId !== pluginId ||
      declaration.id !== contributionId ||
      declaration.protocolVersion !== 2 ||
      packageRecord.provenance?.kind !== 'local-archive' ||
      (digest !== priorArchiveDigest &&
        digest !== codexV2ImportArchiveDigest &&
        digest !== codexV2OAuthArchiveDigest &&
        digest !== codexV2OrdinaryArchiveDigest) ||
      packageRecord.packageDigest !== digest
    )
      return;
    const admitted: RegisteredTurns = new Map();
    const supportsOrdinary = digest === codexV2OrdinaryArchiveDigest;
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      const ordinary =
        supportsOrdinary &&
        (context?.nativeLaunch?.codexOrdinary !== undefined ||
          ordinaryCodexRole(context?.nativeLaunch?.catId) !== undefined);
      const usesOAuth =
        ordinary ||
        ((supportsOrdinary || digest === codexV2OAuthArchiveDigest) && context?.executionAccount?.authType === 'oauth');
      switch (action) {
        case 'openSession':
          if (usesOAuth) return openOAuthSession(invokeModule, admitted, params, signal, context, ordinary);
          if (digest === priorArchiveDigest && context?.nativeLaunch?.codexImportedHistory)
            return {
              ok: false,
              code: 'resume_unavailable',
              reason: 'Update the Codex adapter to resume imported history',
            };
          return openSession(invokeModule, admitted, params, signal, context);
        case 'startTurn':
          return startTurn(invokeModule, admitted, params, signal, context, usesOAuth, ordinary);
        case 'input':
          if (Array.isArray(params.images) && params.images.length)
            return { status: 'rejected', reason: 'invalid_input' };
          break;
        case 'release':
          if (typeof params.sessionId === 'string') admitted.delete(params.sessionId);
          break;
        case 'detect':
          return invokeModule(action, params, signal, { inspect: inspectPinnedCodexExecutable });
      }
      return invokeModule(action, params, signal);
    };
    return Object.assign(transport, {
      sessionLifetime: 'turn' as const,
      windowsProviderHosts: true as const,
      usesSessionInstructions: true as const,
      ...(supportsOrdinary ? { captureInvocationOptionsFor: captureOrdinaryCodexOptions } : {}),
    });
  };
}
