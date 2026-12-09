import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { type CatConfig, catRegistry } from '@cat-cafe/shared';
import {
  type AgentAdapterControlProcess,
  type AgentAdapterLaunchPlan,
  type AgentAdapterNativeRuntime,
  type AgentAdapterSessionIdPattern,
  agentAdapterCompactionSchema,
  agentAdapterReviewSnapshot,
  matchesAgentAdapterSessionId,
} from '@clowder-ai/agent-contract';
import { z } from 'zod';
import { pathsEqual, validateProjectPath } from '../../../../utils/project-path.js';
import {
  createWindowsProviderHostScope,
  withWindowsProviderHostScope,
} from '../../../../utils/windows-provider-host.js';
import { compileL0ViaSubprocess } from '../../../cats/services/agents/providers/l0-compiler.js';
import { captureInvocationL0Input } from '../../../cats/services/agents/providers/l0-input-capture.js';
import { ExecutionAdmissionConflict } from '../../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import type { HostSessionImplementation } from '../../../cats/services/agents/session-contract/implementation-registry.js';
import type {
  AgentService,
  ProviderNativeControlScope,
  ProviderNativeThreadFork,
} from '../../../cats/services/types.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';

const forkResult = z.strictObject({
  sourceRuntimeSessionId: z.string(),
  forkedRuntimeSessionId: z.string(),
});

async function assertNativeControlWorkspace(cwd: string, paths: readonly string[]) {
  const physical = await Promise.all(paths.map((path) => realpath(path)));
  if (!physical.every((directory) => pathsEqual(directory, cwd)))
    throw new ExecutionAdmissionConflict('Native control workspace is outside its admitted scope');
}

async function withNativeControlJob<Result>(
  options: Parameters<typeof createWindowsProviderHostScope>[0],
  operation: () => Promise<Result>,
) {
  const job = await createWindowsProviderHostScope(options);
  let retired = false;
  const result = await withWindowsProviderHostScope(job, operation).finally(async () => {
    retired = await job.close();
    if (retired) job.clearEvidence();
  });
  if (!retired) throw new Error('Native control job is still retiring');
  return result;
}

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
    target?: { workingDirectory?: string; threadId: string; durableSessionId: string },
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
      (action === 'fork' && !target?.workingDirectory)
    )
      throw new ExecutionAdmissionConflict('Native control session is unavailable');
    await assertNativeControlWorkspace(cwd, [
      cwd,
      boundary.workspaceRoot,
      ...(target?.workingDirectory ? [target.workingDirectory] : []),
    ]);
    const profileProjectRoot = await validateProjectPath(boundary.projectRoot);
    if (!profileProjectRoot || !pathsEqual(profileProjectRoot, boundary.projectRoot))
      throw new ExecutionAdmissionConflict('Native control project is outside its admitted scope');
    return {
      action,
      cwd,
      invocationId,
      roleId: input.catId,
      model: role.defaultModel,
      nativeSessionId: sessionId,
      profileOwner: { userId: scope.userId, threadId: scope.source.threadId },
      profileProjectRoot,
      controlAccountRef: boundary.accountRef ?? undefined,
      controlSourceSession: scope.source.durableSessionId,
      ...(target && { controlTarget: { threadId: target.threadId, durableSessionId: target.durableSessionId } }),
    } satisfies AgentAdapterV2HostContext;
  }

  return {
    ...(input.plans.some(({ action }) => action === 'fork') && {
      async requestNativeFork({ scope, invocationId, sessionId, timeoutMs }) {
        const active = AbortSignal.any([input.lifetime, AbortSignal.timeout(timeoutMs)]);
        const context = await controlContext('fork', scope, invocationId, sessionId, scope?.target);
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
      async requestNativeCompaction({ scope, invocationId, sessionId, timeoutMs, onObserved, frozenL0Input }) {
        const active = AbortSignal.any([input.lifetime, AbortSignal.timeout(timeoutMs)]);
        const context = await controlContext('compact', scope, invocationId, sessionId);
        const plan = input.plans.find(({ action }) => action === 'compact');
        const executable = plan?.executable;
        let instructions: string | undefined;
        if (executable?.source === 'packageNode' && executable.nativeInput?.nativeSettings) {
          const role = catRegistry.tryGet(input.catId)?.config;
          if (!role) throw new ExecutionAdmissionConflict('Native compaction member is unavailable');
          const userId = context.profileOwner.userId;
          instructions =
            (await compileL0ViaSubprocess({
              frozenInput:
                frozenL0Input ??
                captureInvocationL0Input({ catId: role.id, userId, catConfig: role, readOnlyCatalog: true }),
              requireFrozenInput: true,
              catId: role.id,
              userId,
            })) ?? undefined;
          if (!instructions) throw new ExecutionAdmissionConflict('Native compaction instructions are unavailable');
        }
        active.throwIfAborted();
        let observed: z.infer<typeof agentAdapterCompactionSchema> | undefined;
        const result = agentAdapterCompactionSchema.parse(
          await input.invoke(
            'compact',
            { sessionId },
            {
              ...context,
              instructions,
              ...(plan?.mode === 'read_only' && { controlReadOnly: true as const }),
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

type ControlMethods = Required<
  Pick<
    AgentService,
    | 'requestNativeStatus'
    | 'requestNativeCompaction'
    | 'requestNativeFork'
    | 'requestNativeReview'
    | 'requestNativeGoal'
    | 'requestNativeCapabilitySource'
  >
>;
type AccountControl = Parameters<ControlMethods['requestNativeStatus']>[0];
type ControlResults = {
  status: Awaited<ReturnType<ControlMethods['requestNativeStatus']>>;
  compact: Awaited<ReturnType<ControlMethods['requestNativeCompaction']>>;
  fork: Awaited<ReturnType<ControlMethods['requestNativeFork']>>;
  review: Awaited<ReturnType<ControlMethods['requestNativeReview']>>;
  goal: Awaited<ReturnType<ControlMethods['requestNativeGoal']>>;
  capabilitySource: Awaited<ReturnType<ControlMethods['requestNativeCapabilitySource']>>;
};

/** Publish one signed Worker operation over an account-scoped, invocation-owned connection. */
export function createProcessNativeControls({
  catId,
  implementationKeys,
  carrier,
  clientId,
  pattern,
  invoke,
  withAccountProcess,
}: {
  catId: string;
  implementationKeys: readonly string[];
  carrier: CatConfig['carrier'];
  clientId: string;
  pattern: AgentAdapterSessionIdPattern;
  invoke: (
    action: keyof ControlResults,
    params: Record<string, unknown>,
    signal: AbortSignal,
    native: AgentAdapterNativeRuntime,
  ) => Promise<unknown>;
  withAccountProcess: <Result>(
    member: CatConfig,
    input: AccountControl & { cwd: string },
    signal: AbortSignal,
    run: (control: AgentAdapterControlProcess) => Promise<Result>,
    publishReview?: AgentAdapterControlProcess['publishReview'],
  ) => Promise<Result>;
}): HostSessionImplementation['nativeControl'] {
  if (catRegistry.tryGet(catId)?.config.carrier !== carrier) return;
  async function dispatch<Action extends keyof ControlResults>(
    action: Action,
    input: AccountControl,
    request?: unknown,
    publishReview?: Parameters<ControlMethods['requestNativeReview']>[0]['onUpdate'],
    target?: Parameters<ControlMethods['requestNativeFork']>[0]['scope'],
  ): Promise<ControlResults[Action]> {
    const { sessionId, scope, invocationId, timeoutMs } = input;
    const role = catRegistry.tryGet(catId)?.config;
    const status = action === 'status';
    const cwd = status ? input.cwd : scope?.source.workingDirectory;
    const boundary = scope?.source.hostExecutionBoundary;
    if (
      !role ||
      role.carrier !== carrier ||
      role.clientId !== clientId ||
      !cwd ||
      !isAbsolute(cwd) ||
      !matchesAgentAdapterSessionId(pattern, sessionId)
    )
      throw new ExecutionAdmissionConflict('Native control session is unavailable');
    const boundId = scope?.source.nativeSessionBinding?.cliSessionId;
    const targetCwd = target?.target.workingDirectory;
    if (
      (boundId && boundId !== sessionId) ||
      (!status && !boundary) ||
      (action === 'fork' && !targetCwd) ||
      (input.cwd !== undefined && !pathsEqual(input.cwd, cwd))
    )
      throw new ExecutionAdmissionConflict('Native control session is unavailable');
    if (
      boundary &&
      (role.clientId !== boundary.clientId ||
        ![carrier, 'undeclared'].includes(boundary.carrier) ||
        !implementationKeys.includes(boundary.implementationKey) ||
        !pathsEqual(boundary.workspaceRoot, cwd))
    )
      throw new ExecutionAdmissionConflict('Native control session is unavailable');
    await assertNativeControlWorkspace(cwd, [
      cwd,
      ...(boundary ? [boundary.workspaceRoot] : []),
      ...(targetCwd ? [targetCwd] : []),
    ]);

    const finished = new AbortController();
    const lifetime = AbortSignal.any([finished.signal, AbortSignal.timeout(timeoutMs)]);
    let owner: Promise<unknown> | undefined;
    try {
      const result = await invoke(
        action,
        {
          sessionId,
          ...((status || action === 'capabilitySource') && { cwd }),
          ...(request !== undefined && { request }),
        },
        lifetime,
        {
          async withControlProcess(requested, run) {
            if (owner) throw new Error('authoritative_native_control_already_dispatched');
            const signal = AbortSignal.any([requested, lifetime]);
            signal.throwIfAborted();
            const connect = () =>
              withAccountProcess(
                role,
                { ...input, cwd, ...(status && { scope: undefined }) },
                signal,
                run,
                publishReview &&
                  (async (update) => {
                    signal.throwIfAborted();
                    await publishReview(agentAdapterReviewSnapshot.parse(update));
                  }),
              );
            const connection =
              scope && process.platform === 'win32'
                ? withNativeControlJob(
                    {
                      execution: {
                        executionId: invocationId,
                        invocationId,
                        catId,
                        userId: scope.userId,
                        threadId: scope.source.threadId,
                      },
                    },
                    connect,
                  )
                : connect();
            owner = connection;
            return connection;
          },
        },
      );
      if (!owner) throw new Error('authoritative_native_control_not_dispatched');
      await owner;
      lifetime.throwIfAborted();
      return result as ControlResults[Action];
    } finally {
      finished.abort();
      await owner?.catch(() => undefined);
    }
  }
  return {
    requestNativeStatus: (input) => dispatch('status', input),
    async requestNativeCompaction(input) {
      const event = agentAdapterCompactionSchema.parse(await dispatch('compact', input));
      if (event.runtimeSessionId !== input.sessionId)
        throw new ExecutionAdmissionConflict('Native compaction is outside its admitted session');
      await input.onObserved?.(event);
      return event;
    },
    async requestNativeFork(input) {
      const fork = await dispatch('fork', input, undefined, undefined, input.scope);
      if (
        fork.sourceRuntimeSessionId !== input.sessionId ||
        fork.forkedRuntimeSessionId === input.sessionId ||
        !matchesAgentAdapterSessionId(pattern, fork.forkedRuntimeSessionId)
      )
        throw new ExecutionAdmissionConflict('Native fork is outside its admitted session');
      return fork;
    },
    requestNativeGoal: (input) => dispatch('goal', input, input.request),
    requestNativeReview: async (input) =>
      agentAdapterReviewSnapshot.parse(await dispatch('review', input, input.request, input.onUpdate)),
    async requestNativeCapabilitySource(input) {
      if (input.sessionId) {
        const result = await dispatch('capabilitySource', { ...input, sessionId: input.sessionId }).catch(
          () => undefined,
        );
        if (result) return result;
      }
      return {
        availability: 'unavailable',
        providerVersion: 'unknown',
        observedAt: new Date().toISOString(),
        artifacts: [],
        issues: ['Scoped skills inventory is unavailable'],
      };
    },
  };
}
