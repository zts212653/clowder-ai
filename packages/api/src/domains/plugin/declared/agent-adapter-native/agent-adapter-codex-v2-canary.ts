import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { codexApiSharesConversationState, resolveCodexAccountLaunch } from '../../../../config/codex-account-launch.js';
import { codexGatewayCredentialVersion } from '../../../../config/codex-execution-account.js';
import { windowsProviderHostScopeFor } from '../../../../utils/windows-provider-host.js';
import type { ResolveAgentAdapterV2Transport } from '../agent-adapter-access.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import { agentAdapterOpenResultSchema } from '../agent-adapter-session-wire.js';
import {
  codexV2AppServerArgs,
  codexV2SessionScopeKey,
  createPrivateCodexV2Home,
  inspectPinnedCodexExecutable,
  launchCodexV2Process,
  codexV2LaunchRejected as rejected,
  resolvePinnedExecutable,
} from './agent-adapter-codex-v2-process.js';

const pluginId = 'local.agent-codex-app-server-candidate';
const contributionId = 'codex-app-server';
const memberRef = `plugin:${pluginId}/${contributionId}`;
const archiveDigest = 'sha512-MPiGzrhRhJGO0rEWm8OXz1eBdRcGeJTAfBtlr7r1ZQfjHMx8z+ZbXbDJ++OUOQI/qb9LUardng9ovsZOP1DoQw==';
type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type RegisteredTurns = Map<string, { instructions: string; scopeKey: string }>;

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

function currentCoordinates(
  action: 'openSession' | 'startTurn',
  params: Record<string, unknown>,
  context: AgentAdapterV2HostContext | undefined,
) {
  if (context?.action !== action || !context.invocationId || params.sessionId !== context.invocationId)
    rejected('invocation mismatch');
  return { sessionId: context.invocationId, gateway: resolveCodexV2Gateway(context, params.model) };
}

async function openSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
) {
  const { sessionId, gateway } = currentCoordinates('openSession', params, context);
  const imported = context?.nativeLaunch?.codexImportedHistory;
  if (imported) {
    if (context?.action !== 'openSession' || imported.nativeSessionId !== context.requestedNativeSessionId)
      rejected('import does not match the exact resume request');
    if (!imported.published)
      return { ok: false, code: 'resume_unavailable', reason: 'This Codex history has not been imported for this adapter' };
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

async function startTurn(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
) {
  const { sessionId, gateway } = currentCoordinates('startTurn', params, context);
  const scopeKey = codexV2SessionScopeKey(await realpath(gateway.workingDirectory), gateway);
  const prior = admitted.get(sessionId);
  if (!prior || prior.scopeKey !== scopeKey || params.invocationId !== sessionId || typeof params.prompt !== 'string')
    rejected('turn is not bound to the authorized session');
  await gateway.beforeProviderLaunch?.({
    v: 1,
    message: { body: params.prompt },
    nativeInstructions: prior.instructions ? [{ body: prior.instructions }] : [],
    runtime: {
      provider: 'openai',
      carrier: 'app_server',
      protocol: 'json_rpc',
      toolExecutionPolicy: 'read_only',
      ...(typeof params.model === 'string' && params.model ? { model: params.model } : {}),
      ...(typeof params.effort === 'string' && params.effort ? { reasoningEffort: params.effort } : {}),
    },
    tools: { finalSurface: 'declared_only', declaredServerNames: [], catCafeSchemas: [] },
    providerNativeVisibility: 'unknown',
  });
  signal.throwIfAborted();
  return invokeModule('startTurn', params, signal);
}

/** The package owns App Server RPC; this local canary only authorizes the Host transport. */
export function createCodexV2CanaryTransport(): ResolveAgentAdapterV2Transport {
  return ({ instance, packageRecord }, declaration, invokeModule) => {
    if (
      process.platform !== 'win32' ||
      instance.pluginId !== pluginId ||
      packageRecord.pluginId !== pluginId ||
      declaration.id !== contributionId ||
      declaration.protocolVersion !== 2 ||
      packageRecord.provenance?.kind !== 'local-archive' ||
      instance.packageDigest !== archiveDigest ||
      packageRecord.packageDigest !== archiveDigest
    )
      return;
    const admitted: RegisteredTurns = new Map();
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      switch (action) {
        case 'openSession':
          return openSession(invokeModule, admitted, params, signal, context);
        case 'startTurn':
          return startTurn(invokeModule, admitted, params, signal, context);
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
    });
  };
}
