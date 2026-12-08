import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createWindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import { compileL0ViaSubprocess } from '../../../../cats/services/agents/providers/l0-compiler.js';
import { captureInvocationL0Input } from '../../../../cats/services/agents/providers/l0-input-capture.js';
import { ExecutionAdmissionConflict } from '../../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import type { AgentService } from '../../../../cats/services/types.js';
import type { ResolveAgentAdapterV2Transport } from '../../agent-adapter/agent-adapter-access.js';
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
import { claudeV2CanaryRoleRef, withClaudeV2CatalogProcess } from './agent-adapter-claude-v2-process.js';

export const claudeV2CatalogRef = Object.freeze({
  pluginId: 'official.agent-claude-code',
  contributionId: 'claude-sdk',
});
type ModuleInvoke = Parameters<ResolveAgentAdapterV2Transport>[2];

function rejected(reason: string): never {
  throw new HostProviderLaunchRejected(`Claude SDK adapter: ${reason}`);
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
export function createClaudeSdkTransport(nativeProfile?: {
  owner: string;
  mcpServerPath: string;
}): ResolveAgentAdapterV2Transport {
  return (admission, declaration, invokeModule) => {
    if (!isVerifiedAgentArchive(admission, declaration, claudeV2CanaryRoleRef)) return;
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
          rejected('session requires an admitted launch plan');
        case 'startTurn':
          if (profile && context?.nativeLaunch?.claudeNativeProfile) return profile.turn(params, signal, context);
          rejected('turn requires an admitted launch plan');
        case 'input':
          if (Array.isArray(params.images) && params.images.length)
            return { status: 'rejected', reason: 'invalid_input' };
          break;
        case 'release':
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
