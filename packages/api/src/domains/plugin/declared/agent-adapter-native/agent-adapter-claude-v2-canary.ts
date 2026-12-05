import { randomUUID } from 'node:crypto';
import { resolveCliEffortOverride } from '@cat-cafe/shared';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { ResolveAgentAdapterV2Transport } from '../agent-adapter/agent-adapter-access.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter/agent-adapter-session-provider.js';
import { agentAdapterOpenResultSchema } from '../agent-adapter/agent-adapter-session-wire.js';
import { claudeV2CanaryPluginId as pluginId } from '../agent-adapter-official-clients.js';
import {
  claudeNativeProfileArchiveDigest,
  createClaudeNativeProfileTurnTransport,
} from './agent-adapter-claude-native-profile-transport.js';
import {
  type ClaudeV2ProcessScope,
  createClaudeV2OpenProcess,
  inspectPinnedClaudeExecutable,
  withClaudeV2CatalogProcess,
} from './agent-adapter-claude-v2-process.js';

const contributionId = 'claude-sdk';
export const claudeV2CatalogRef = Object.freeze({ pluginId, contributionId });
type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type RegisteredTurns = Map<string, { key: string; instructions: string; requestedNativeSessionId?: string }>;

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude SDK V2 canary: ${reason}`);
}

function readScope(context: AgentAdapterV2HostContext | undefined, params: Record<string, unknown>) {
  const launch = context?.nativeLaunch;
  const account = context?.executionAccount;
  const preferences = launch?.executionPreferences;
  if (
    !context?.invocationId ||
    params.sessionId !== context.invocationId ||
    !launch?.durableSessionId ||
    !launch.projectRoot ||
    !launch.workingDirectory ||
    context.cwd !== launch.workingDirectory ||
    launch.unsupportedFeatures ||
    context.toolExecutionPolicy ||
    account?.authType !== 'api_key' ||
    preferences?.clientId !== 'anthropic' ||
    !preferences.model
  )
    rejected('role or frozen execution coordinates unavailable');
  const effort = resolveCliEffortOverride(
    preferences.clientId,
    preferences.model,
    preferences.effort,
    launch.reasoningEffortOverride,
  ).effective;
  return {
    scope: {
      catId: launch.catId,
      invocationId: context.invocationId,
      durableSessionId: launch.durableSessionId,
      projectRoot: launch.projectRoot,
      cwd: launch.workingDirectory,
      executionAccount: account,
      model: preferences.model,
      effort,
      unsupportedFeatures: false,
    } satisfies ClaudeV2ProcessScope,
    beforeProviderLaunch: launch.beforeProviderLaunch,
  };
}

function scopeKey(scope: ReturnType<typeof readScope>['scope']) {
  const { executionAccount, ...coordinates } = scope;
  return JSON.stringify([coordinates, executionAccount.accountRef, executionAccount.accountRevision]);
}

async function openSession(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
) {
  if (context?.action !== 'openSession' || typeof params.instructions !== 'string')
    rejected('open request is outside its invocation');
  const { scope } = readScope(context, params);
  const { invocationId, model, effort, cwd } = scope;
  if (params.cwd !== cwd || params.model !== model || admitted.has(invocationId))
    rejected('open request does not match the frozen role');
  const result = agentAdapterOpenResultSchema.parse(
    await invokeModule('openSession', { ...params, model, effort }, signal),
  );
  if (result.ok)
    admitted.set(invocationId, {
      key: scopeKey(scope),
      instructions: params.instructions,
      requestedNativeSessionId: context.requestedNativeSessionId,
    });
  return result;
}

async function startTurn(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
) {
  if (context?.action !== 'startTurn' || typeof params.prompt !== 'string')
    rejected('turn request is outside its invocation');
  const { scope, beforeProviderLaunch } = readScope(context, params);
  const { invocationId, model, effort } = scope;
  const prior = admitted.get(invocationId);
  if (!prior || prior.key !== scopeKey(scope) || params.invocationId !== invocationId)
    rejected('turn is not bound to the authorized session');
  const openProcess = createClaudeV2OpenProcess(
    { ...scope, resumeNativeSessionId: prior.requestedNativeSessionId },
    context.recordNativeExitDetail,
  );
  admitted.delete(invocationId);
  await beforeProviderLaunch?.({
    v: 1,
    message: { body: params.prompt },
    nativeInstructions: [{ body: prior.instructions }],
    runtime: {
      provider: 'anthropic',
      carrier: 'agent_sdk',
      protocol: 'sdk-streaming-input',
      toolExecutionPolicy: 'read_only',
      model,
      reasoningEffort: effort,
    },
    tools: { finalSurface: 'declared_only', declaredServerNames: [], catCafeSchemas: [] },
    providerNativeVisibility: 'unknown',
  });
  signal.throwIfAborted();
  return invokeModule('startTurn', params, signal, { openProcess });
}

/** The package owns the SDK; the Host only vets the configured role and one native spawn. */
export function createClaudeV2CanaryTransport(
  archiveDigest: string,
  nativeProfile?: { owner: string; mcpServerPath: string },
): ResolveAgentAdapterV2Transport {
  return ({ instance, packageRecord }, declaration, invokeModule) => {
    if (
      instance.pluginId !== pluginId ||
      packageRecord.pluginId !== pluginId ||
      declaration.id !== contributionId ||
      declaration.protocolVersion !== 2 ||
      packageRecord.provenance?.kind !== 'local-archive' ||
      !(
        instance.packageDigest === archiveDigest ||
        (nativeProfile && instance.packageDigest === claudeNativeProfileArchiveDigest)
      ) ||
      packageRecord.packageDigest !== instance.packageDigest
    )
      return;

    const admitted: RegisteredTurns = new Map();
    const profile =
      nativeProfile && instance.packageDigest === claudeNativeProfileArchiveDigest
        ? createClaudeNativeProfileTurnTransport(invokeModule, nativeProfile)
        : undefined;
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      switch (action) {
        case 'openSession':
          if (profile && context?.nativeLaunch?.claudeNativeProfile) return profile.open(params, signal, context);
          return openSession(invokeModule, admitted, params, signal, context);
        case 'startTurn':
          if (profile && context?.nativeLaunch?.claudeNativeProfile) return profile.turn(params, signal, context);
          return startTurn(invokeModule, admitted, params, signal, context);
        case 'input':
          if (Array.isArray(params.images) && params.images.length)
            return { status: 'rejected', reason: 'invalid_input' };
          break;
        case 'release':
          if (typeof params.sessionId === 'string') {
            admitted.delete(params.sessionId);
            if (profile) {
              try {
                return await invokeModule(action, params, signal);
              } finally {
                await profile.release(params.sessionId);
              }
            }
          }
          break;
        case 'detect':
          return invokeModule(action, params, signal, { inspect: inspectPinnedClaudeExecutable });
        case 'catalog': {
          if (!profile || context?.action !== 'catalog') rejected('catalog request is outside its authorized scope');
          const requestId = randomUUID();
          return withClaudeV2CatalogProcess(context.command, requestId, signal, (openProcess, cwd) =>
            invokeModule('catalog', { requestId, cwd }, signal, { openProcess }),
          );
        }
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
