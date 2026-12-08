import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolveCliEffortOverride } from '@cat-cafe/shared';
import { createWindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { compileL0ViaSubprocess } from '../../../../cats/services/agents/providers/l0-compiler.js';
import { captureInvocationL0Input } from '../../../../cats/services/agents/providers/l0-input-capture.js';
import { ExecutionAdmissionConflict } from '../../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentService } from '../../../../cats/services/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
import { observeFirstAdapterInputDelivery } from '../../agent-adapter/agent-adapter-input-delivery.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter/agent-adapter-session-provider.js';
import { agentAdapterOpenResultSchema } from '../../agent-adapter/agent-adapter-session-wire.js';
import { isVerifiedAgentArchive } from '../../agent-adapter/verified-agent-archive.js';
import { readClaudeCatalogConfiguration } from './agent-adapter-claude-catalog-settings.js';
import { inspectClaudeExecutable } from './agent-adapter-claude-executable.js';
import { prepareClaudeNativeProfileLease } from './agent-adapter-claude-native-profile.js';
import {
  createClaudeNativeProfileTurnTransport,
  runClaudeNativeCompaction,
} from './agent-adapter-claude-native-profile-transport.js';
import {
  claudeNativeForkFor,
  grantClaudeLocalSessions,
  selectClaudeNativeControlSource,
} from './agent-adapter-claude-v2-import.js';
import {
  allowsClaudeV2NativeRead,
  type ClaudeV2ProcessScope,
  claudeV2CanaryRoleRef,
  createClaudeV2OpenProcess,
  hasClaudeV2ResumeTranscript,
  isClaudeV2ReadWorkspaceSeparated,
  readClaudeSdkImageBlocks,
  withClaudeV2CatalogProcess,
} from './agent-adapter-claude-v2-process.js';

export const claudeV2CatalogRef = Object.freeze({
  pluginId: 'official.agent-claude-code',
  contributionId: 'claude-sdk',
});
type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];
type RegisteredTurns = Map<string, { key: string; instructions: string; requestedNativeSessionId?: string }>;

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude SDK adapter: ${reason}`);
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
    onProviderInputDelivered: launch.onProviderInputDelivered,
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
  const { requestedNativeSessionId } = context;
  if (requestedNativeSessionId !== undefined) {
    signal.throwIfAborted();
    const exists = await hasClaudeV2ResumeTranscript(scope, requestedNativeSessionId);
    signal.throwIfAborted();
    if (!exists) return { ok: false, code: 'resume_unavailable', reason: 'Exact Claude Code session is unavailable' };
  }
  const result = agentAdapterOpenResultSchema.parse(
    await invokeModule('openSession', { ...params, model, effort }, signal),
  );
  if (result.ok)
    admitted.set(invocationId, {
      key: scopeKey(scope),
      instructions: params.instructions,
      requestedNativeSessionId,
    });
  return result;
}

async function startTurn(
  invokeModule: ModuleInvoke,
  admitted: RegisteredTurns,
  params: Record<string, unknown>,
  signal: AbortSignal,
  context: AgentAdapterV2HostContext | undefined,
  protectedHostPaths: readonly string[] | undefined,
) {
  if (
    context?.action !== 'startTurn' ||
    typeof params.prompt !== 'string' ||
    Object.hasOwn(params, 'nativeToolMode') ||
    Object.hasOwn(params, 'imageBlocks')
  )
    rejected('turn request is outside its invocation');
  const { scope, beforeProviderLaunch, onProviderInputDelivered } = readScope(context, params);
  const body = params.prompt;
  const { invocationId, model, effort } = scope;
  const prior = admitted.get(invocationId);
  if (!prior || prior.key !== scopeKey(scope) || params.invocationId !== invocationId)
    rejected('turn is not bound to the authorized session');
  const imageBlocks = await readClaudeSdkImageBlocks(context.nativeLaunch?.messageImageInput, signal);
  const nativeRead = Boolean(
    protectedHostPaths &&
      allowsClaudeV2NativeRead(scope.catId) &&
      (await isClaudeV2ReadWorkspaceSeparated(scope, protectedHostPaths).catch(() => false)),
  );
  const openProcess = createClaudeV2OpenProcess(
    { ...scope, nativeRead, resumeNativeSessionId: prior.requestedNativeSessionId },
    protectedHostPaths,
    context.recordNativeExitDetail,
  );
  admitted.delete(invocationId);
  const request = await beforeProviderLaunch?.({
    v: 1,
    inputDeliveryEvidence: 'transport_ack',
    message: { body },
    nativeInstructions: [{ body: prior.instructions }],
    runtime: {
      provider: 'anthropic',
      carrier: 'agent_sdk',
      protocol: 'sdk-streaming-input',
      ...(!nativeRead ? { toolExecutionPolicy: 'read_only' } : {}),
      model,
      reasoningEffort: effort,
    },
    tools: { finalSurface: 'declared_only', declaredServerNames: [], catCafeSchemas: [] },
    providerNativeVisibility: 'unknown',
  });
  signal.throwIfAborted();
  const stream = (await invokeModule(
    'startTurn',
    {
      ...params,
      prompt: body,
      ...(nativeRead ? { nativeToolMode: 'native-read' } : {}),
      ...(imageBlocks?.length ? { imageBlocks } : {}),
    },
    signal,
    { openProcess },
  )) as AsyncIterable<unknown>;
  return observeFirstAdapterInputDelivery(stream, {
    initialDeliveryId: params.initialDeliveryId,
    body,
    request,
    onDelivered: onProviderInputDelivered,
    signal,
  });
}

function claudeNativeCompactFor(
  catId: string,
  owner: string,
  invoke: ModuleInvoke,
): AgentService['requestNativeCompaction'] {
  if (process.platform !== 'win32') return;
  return async ({ sessionId, invocationId, timeoutMs, scope, frozenL0Input, onObserved }) => {
    const selected = selectClaudeNativeControlSource(catId, owner, sessionId, scope);
    if (!scope || !selected || selected.role.accountRef?.trim())
      throw new ExecutionAdmissionConflict('Claude native compaction source is unavailable');
    const { role, projectRoot, cwd, configRoot, assertCurrent } = selected;
    const signal = AbortSignal.timeout(timeoutMs);
    const { threadId, durableSessionId } = scope.source;
    const model = role.defaultModel;
    const instructions = await compileL0ViaSubprocess({
      frozenInput:
        frozenL0Input ?? captureInvocationL0Input({ catId, userId: owner, catConfig: role, readOnlyCatalog: true }),
      requireFrozenInput: true,
      catId: role.id,
      userId: owner,
    });
    if (!instructions) rejected('compaction instructions are unavailable');
    signal.throwIfAborted();
    const job = await createWindowsProviderHostScope({
      execution: { executionId: invocationId, invocationId, threadId, catId, userId: owner },
    });
    try {
      const lease = await prepareClaudeNativeProfileLease(
        {
          invocationId,
          durableSessionId,
          owner,
          projectRoot,
          cwd,
          model,
          command: role.cli?.command,
          configRoot,
          permissionMode: 'plan',
          mcpServerNames: [],
          resumeNativeSessionId: sessionId,
          assertCurrent,
        },
        job,
        signal,
      ).catch((error: unknown) => {
        if (error instanceof HostProviderLaunchRejected) throw new ExecutionAdmissionConflict(error.message);
        throw error;
      });
      if (!lease.ok) throw new ExecutionAdmissionConflict('Claude native compaction source is unavailable');
      return await runClaudeNativeCompaction(
        invoke,
        lease,
        { sessionId, invocationId, cwd, model, instructions },
        signal,
        onObserved,
      );
    } finally {
      if (!(await job.close())) rejected('native compaction Job exit is unconfirmed');
      job.clearEvidence();
    }
  };
}

/** The package owns the SDK; the Host only vets the configured role and one native spawn. */
export function createClaudeSdkTransport(
  protectedHostPaths: readonly string[] = [],
  nativeProfile?: { owner: string; mcpServerPath: string },
): ResolveAgentAdapterV2Transport {
  return (admission, declaration, invokeModule) => {
    if (!isVerifiedAgentArchive(admission, declaration, claudeV2CanaryRoleRef)) return;
    const admitted: RegisteredTurns = new Map();
    const profile = nativeProfile ? createClaudeNativeProfileTurnTransport(invokeModule, nativeProfile) : undefined;
    const transport: NonNullable<ReturnType<ResolveAgentAdapterV2Transport>> = async (
      action,
      params,
      signal,
      context,
    ) => {
      switch (action) {
        case 'describe':
          return invokeModule(action, { initialReadReceipt: true }, signal);
        case 'openSession':
          if (profile && context?.nativeLaunch?.claudeNativeProfile) return profile.open(params, signal, context);
          return openSession(invokeModule, admitted, params, signal, context);
        case 'startTurn':
          if (profile && context?.nativeLaunch?.claudeNativeProfile) return profile.turn(params, signal, context);
          return startTurn(invokeModule, admitted, params, signal, context, protectedHostPaths);
        case 'input':
          if (Array.isArray(params.images) && params.images.length)
            return { status: 'rejected', reason: 'invalid_input' };
          break;
        case 'release':
          if (typeof params.sessionId === 'string') admitted.delete(params.sessionId);
          if (typeof params.sessionId === 'string' && profile) {
            try {
              return await invokeModule(action, params, signal);
            } finally {
              await profile.release(params.sessionId);
            }
          }
          break;
        case 'detect':
          return invokeModule(action, params, signal, { inspect: inspectClaudeExecutable });
        case 'listLocalSessions':
        case 'inspectLocalSession':
          if (context?.action !== action || !context.roleId) rejected('local history is outside the selected member');
          return invokeModule(action, params, signal, {
            localSessions: grantClaudeLocalSessions(context.roleId, context.localSession),
          });
        case 'catalog': {
          if (context?.action !== 'catalog') rejected('catalog request is outside its authorized scope');
          const requestId = randomUUID();
          const workspace = await realpath(context.cwd);
          const configuration = await readClaudeCatalogConfiguration(workspace);
          return withClaudeV2CatalogProcess(context.command, requestId, signal, (openProcess, privateCwd) =>
            invokeModule(
              'catalog',
              {
                requestId,
                cwd: profile ? privateCwd : workspace,
                ...(typeof params.model === 'string' && { requestedModel: params.model }),
                ...configuration,
              },
              signal,
              { openProcess },
            ),
          );
        }
      }
      return invokeModule(action, params, signal);
    };
    return Object.assign(transport, {
      contextIdentity: { provider: 'anthropic', carrier: 'agent_sdk' } as const,
      sessionLifetime: 'turn' as const,
      windowsProviderHosts: true as const,
      acceptsNativeImages: true as const,
      negotiatesInitialReadReceipt: true as const,
      nativeControlFor: (catId: string) => ({
        requestNativeFork: nativeProfile ? claudeNativeForkFor(catId, nativeProfile.owner) : undefined,
        requestNativeCompaction: nativeProfile
          ? claudeNativeCompactFor(catId, nativeProfile.owner, invokeModule)
          : undefined,
      }),
      usesSessionInstructions: true as const,
    });
  };
}
