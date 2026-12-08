import { realpath } from 'node:fs/promises';
import { catRegistry } from '@cat-cafe/shared';
import {
  type AgentAdapterLaunchPlan,
  type AgentAdapterSessionIdPattern,
  agentAdapterCompactionSchema,
  matchesAgentAdapterSessionId,
} from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { pathsEqual } from '../../../../utils/project-path.js';
import { ExecutionAdmissionConflict } from '../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import type { HostSessionImplementation } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import type { ProviderNativeControlScope, ProviderNativeThreadFork } from '../../../cats/services/types.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';

const forkResult = z.strictObject({
  sourceRuntimeSessionId: z.string(),
  forkedRuntimeSessionId: z.string(),
});

export function createDeclaredNativeControls(input: {
  catId: string;
  implementationKeys: readonly string[];
  pattern: AgentAdapterSessionIdPattern;
  source: ProviderNativeThreadFork['source'];
  plans: readonly AgentAdapterLaunchPlan[];
  lifetime: AbortSignal;
  invoke: (
    action: 'fork' | 'compact',
    params: { sessionId: string },
    context: AgentAdapterV2HostContext,
    signal: AbortSignal,
  ) => Promise<unknown>;
}): HostSessionImplementation['nativeControl'] {
  async function controlContext(
    action: 'fork' | 'compact',
    scope: ProviderNativeControlScope | undefined,
    invocationId: string,
    sessionId: string,
    target?: string,
  ) {
    const role = catRegistry.tryGet(input.catId)?.config;
    const boundary = scope?.source.hostExecutionBoundary;
    const cwd = scope?.source.workingDirectory;
    if (
      !scope ||
      !cwd ||
      !role ||
      !boundary ||
      !input.implementationKeys.includes(boundary.implementationKey) ||
      boundary.clientId !== role.clientId ||
      ![role.carrier, 'undeclared'].includes(boundary.carrier) ||
      (role.accountRef !== undefined && role.accountRef !== boundary.accountRef) ||
      (scope.source.nativeSessionBinding && scope.source.nativeSessionBinding.cliSessionId !== sessionId) ||
      !matchesAgentAdapterSessionId(input.pattern, sessionId) ||
      (action === 'fork' && !target)
    )
      throw new ExecutionAdmissionConflict('Native control session is unavailable');
    const physical = await Promise.all(
      [cwd, boundary.workspaceRoot, ...(target ? [target] : [])].map((path) => realpath(path)),
    );
    if (!physical.every((directory) => pathsEqual(directory, cwd)))
      throw new ExecutionAdmissionConflict('Native control workspace is outside its admitted scope');
    return {
      action,
      cwd,
      invocationId,
      roleId: input.catId,
      nativeSessionId: sessionId,
      profileOwner: { userId: scope.userId, threadId: scope.source.threadId },
      profileProjectRoot: boundary.projectRoot,
      controlAccountRef: boundary.accountRef ?? undefined,
    } satisfies AgentAdapterV2HostContext;
  }

  return {
    ...(input.plans.some(({ action }) => action === 'fork') && {
      async requestNativeFork({ scope, invocationId, sessionId, timeoutMs }) {
        const active = AbortSignal.any([input.lifetime, AbortSignal.timeout(timeoutMs)]);
        const context = await controlContext('fork', scope, invocationId, sessionId, scope?.target.workingDirectory);
        const result = forkResult.parse(await input.invoke('fork', { sessionId }, context, active));
        if (
          result.sourceRuntimeSessionId !== sessionId ||
          result.forkedRuntimeSessionId === sessionId ||
          !matchesAgentAdapterSessionId(input.pattern, result.forkedRuntimeSessionId)
        )
          throw new ExecutionAdmissionConflict('Native fork is outside its admitted session');
        return { ...result, source: input.source, observedAt: Date.now() };
      },
    }),
    ...(input.plans.some(({ action }) => action === 'compact') && {
      async requestNativeCompaction({ scope, invocationId, sessionId, timeoutMs, onObserved }) {
        const active = AbortSignal.any([input.lifetime, AbortSignal.timeout(timeoutMs)]);
        const context = await controlContext('compact', scope, invocationId, sessionId);
        let observed: z.infer<typeof agentAdapterCompactionSchema> | undefined;
        const result = agentAdapterCompactionSchema.parse(
          await input.invoke(
            'compact',
            { sessionId },
            {
              ...context,
              async publishCompaction(event: z.infer<typeof agentAdapterCompactionSchema>, signal: AbortSignal) {
                signal.throwIfAborted();
                if (event.runtimeSessionId !== sessionId || observed)
                  throw new ExecutionAdmissionConflict('Native compaction is outside its admitted session');
                await onObserved?.(event);
                observed = event;
              },
            },
            active,
          ),
        );
        if (
          !observed ||
          observed.eventId !== result.eventId ||
          result.runtimeSessionId !== sessionId ||
          observed.evidenceRef !== result.evidenceRef
        )
          throw new ExecutionAdmissionConflict('Native compaction result is unavailable');
        return observed;
      },
    }),
  };
}
