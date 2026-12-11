/**
 * F202 Train C1 — the Host→plugin direction over the in-process module carrier.
 *
 * The carrier already holds the action table returned by a package's `start(host)`, so every
 * Host→plugin action resolves through that one table. Protocol-specific validation belongs at
 * the carrier-neutral caller (for example `PluginRuntimeCarrierRouter.deliver`).
 *
 * WHY EVERY FAILURE PATH REJECTS. Callers read a resolved promise as "the package accepted this
 * work"; the delivery driver advances its cursor on exactly that signal. A method the package
 * never implemented must therefore reject rather than quietly do nothing, or a message would be
 * recorded as delivered while nobody ever received it.
 *
 * Actions are resolved only as own properties. A shared object-root property can never stand in
 * for an implemented Host callback.
 *
 * THE EFFECT BOUNDARY (F202 W2-3 h3b). `attempt` also says whether a failure came before the
 * package's action ran (`not_started`: no module loaded, no such action) or after it was entered
 * (`unknown`: it threw, synchronously or not, and may already have acted). The line is the action
 * call itself, never an error code: the action can throw anything, a Host error included.
 */

import { Readable } from 'node:stream';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import {
  attemptPluginAction,
  type HostPluginInvocationPort,
  invocationNotStarted,
  type PluginInvocationOutcome,
  settlePluginInvocation,
} from '../../carrier/host-invocation.js';
import {
  currentPluginCallContext,
  currentPluginOwnerRequestContext,
  type PluginCallContext,
  withoutPluginCallContext,
} from '../../carrier/plugin-call-context.js';
import {
  consumeOwnerOperationInvocation,
  withCurrentOwnerOperation,
} from '../../carrier/plugin-owner-operation-context.js';
import { snapshotPluginProtocolData } from '../../carrier/plugin-protocol-data.js';
import { currentScheduledAction } from '../../carrier/plugin-schedule-context.js';
import { RetainedRemoteValue } from '../../execution-worker/protocol.js';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import { projectAgentAdapterProcess } from './project-agent-adapter-process.js';

export interface ModuleHostInvocationDeps {
  /** The carrier holding the action table returned by an active module's start(). */
  readonly runtime: {
    actions(pluginInstanceId: string): Readonly<Record<string, unknown>> | undefined;
    operationActivationSignal?(pluginInstanceId: string): AbortSignal | undefined;
  };
}

export type ModuleActionControl =
  | AbortSignal
  | {
      readonly signal: AbortSignal;
      readonly nativeRuntime?: AgentAdapterNativeRuntime;
    };

export interface ModuleHostInvocation extends Pick<HostPluginInvocationPort, 'invoke'> {
  attempt(
    targetId: string,
    method: string,
    params: unknown,
    control?: ModuleActionControl,
  ): Promise<PluginInvocationOutcome>;
}

/**
 * Resolve an action the package itself returned, and nothing that merely exists because every
 * JavaScript object inherits it.
 */
function resolvePackageAction(actions: Readonly<Record<string, unknown>>, method: string): unknown {
  return Object.hasOwn(actions, method) ? actions[method] : undefined;
}

/** Whether a loaded module's action table implements `method`, under the same rule the calls use. */
export function exposesModuleAction(actions: Readonly<Record<string, unknown>> | undefined, method: string): boolean {
  return actions !== undefined && typeof resolvePackageAction(actions, method) === 'function';
}

/** Preserve authenticated facts without passing registry credentials or mutable aliases. */
function projectNativeContext(caller: PluginCallContext | undefined) {
  return caller
    ? Object.freeze({
        catId: caller.catId,
        threadId: caller.threadId,
        userId: caller.userId,
        invocationId: caller.invocationId,
        producerKind: caller.explicitPostProducer ? 'agent-key' : 'invocation',
        ...(caller.signal ? { signal: caller.signal } : {}),
        ...(caller.acceptedSource ? { acceptedSource: Object.freeze({ ...caller.acceptedSource }) } : {}),
        ...(caller.outputOperation ? { outputOperation: Object.freeze({ id: caller.outputOperation.id }) } : {}),
        ownerAuthProvenance: caller.ownerAuthProvenance ?? 'unknown',
        ...(caller.browserAuthority ? { browserAuthority: caller.browserAuthority } : {}),
        ...(caller.browserAuthority === 'confirmed' && caller.browserActionBinding
          ? { browserActionBinding: Object.freeze({ ...caller.browserActionBinding }) }
          : {}),
        ...(caller.invocationLatest === undefined ? {} : { invocationLatest: caller.invocationLatest }),
        ...(caller.ownerDisplayName ? { ownerDisplayName: caller.ownerDisplayName } : {}),
        ...(caller.originTriggerMessageId === undefined
          ? {}
          : { originTriggerMessageId: caller.originTriggerMessageId }),
        ...(caller.toolExecutionPolicy === undefined
          ? {}
          : { toolExecutionPolicy: snapshotPluginProtocolData(caller.toolExecutionPolicy) }),
        ...(caller.source === undefined ? {} : { source: Object.freeze({ ...caller.source }) }),
        assertCurrent: () => caller.assertCurrent(),
      })
    : undefined;
}

/** Reuse the HTTP route's captured facts and lifetime; no package-supplied identity. */
export function projectOwnerHttpContext(instanceId: string) {
  const caller = currentPluginOwnerRequestContext(instanceId);
  return caller
    ? Object.freeze({
        kind: 'owner-http-request' as const,
        userId: caller.userId,
        pluginInstanceId: instanceId,
        operation: caller.operation,
        ...(caller.requestIdentity ? { requestIdentity: caller.requestIdentity } : {}),
        signal: caller.signal,
        assertCurrent: () => caller.assertCurrent(),
      })
    : undefined;
}

export function createModuleHostInvocation(deps: ModuleHostInvocationDeps): ModuleHostInvocation {
  const attempt = async (
    targetId: string,
    method: string,
    params: unknown,
    control?: ModuleActionControl,
  ): Promise<PluginInvocationOutcome> => {
    const actions = deps.runtime.actions(targetId);
    if (!actions) {
      return invocationNotStarted(
        new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', `${targetId} has no module loaded in this Host`),
      );
    }
    const candidate = resolvePackageAction(actions, method);
    if (typeof candidate !== 'function') {
      return invocationNotStarted(
        new ExternalPluginRuntimeError('PROTOCOL_VIOLATION', `${targetId} does not expose action ${method}`),
      );
    }
    // The boundary: from here the package's own code runs.
    const caller = currentPluginCallContext(targetId);
    const context = projectNativeContext(caller);
    const { signal, nativeRuntime } = control instanceof AbortSignal ? { signal: control } : (control ?? {});
    const openProcess =
      nativeRuntime?.openProcess && signal
        ? projectAgentAdapterProcess(
            nativeRuntime.openProcess.bind(nativeRuntime),
            signal,
            deps.runtime.operationActivationSignal?.(targetId),
          )
        : undefined;
    const {
      openProcess: _nativeOpen,
      inspect: nativeInspect,
      run: _nativeRun,
      acp,
      ...otherRuntime
    } = nativeRuntime ?? {};
    const inspect =
      nativeInspect && signal
        ? async (caller: unknown) => {
            const activation = deps.runtime.operationActivationSignal?.(targetId);
            if (!activation)
              throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Agent inspection activation unavailable');
            if (!(caller instanceof AbortSignal)) throw new TypeError('Agent inspection requires an AbortSignal');
            const inspection = AbortSignal.any([signal, activation, caller]);
            inspection.throwIfAborted();
            const result = await nativeInspect(inspection);
            inspection.throwIfAborted();
            return result;
          }
        : undefined;
    const run = nativeRuntime?.run?.bind(nativeRuntime);
    const port =
      nativeRuntime && signal
        ? Object.freeze({
            ...otherRuntime,
            ...(openProcess ? { openProcess } : {}),
            ...(inspect ? { inspect } : {}),
            ...(run
              ? {
                  run: async (...args: Parameters<typeof run>) =>
                    new RetainedRemoteValue(Readable.from(await run(...args))),
                }
              : {}),
            ...(acp
              ? {
                  acp: {
                    ...acp,
                    prompt: async (...args: Parameters<typeof acp.prompt>) =>
                      new RetainedRemoteValue(Readable.from(await acp.prompt(...args))),
                  },
                }
              : {}),
          })
        : undefined;
    const scheduled = currentScheduledAction(targetId, method);
    const publicContext = scheduled
      ? Object.freeze({
          schedule: Object.freeze({
            contributionId: scheduled.contributionId,
            occurrenceId: scheduled.occurrenceId,
            scheduledAt: scheduled.scheduledAt,
            timeZone: scheduled.timeZone,
          }),
          signal: scheduled.signal,
        })
      : signal
        ? Object.freeze({ ...context, signal, ...(port ? { nativeRuntime: port } : {}) })
        : context;
    const ownerHttpContext = scheduled ? undefined : projectOwnerHttpContext(targetId);
    return attemptPluginAction(() =>
      consumeOwnerOperationInvocation(
        targetId,
        method,
        deps.runtime.operationActivationSignal?.(targetId),
        () => {
          if (deps.runtime.actions(targetId) !== actions)
            throw new ExternalPluginRuntimeError('INSTANCE_NOT_RUNNABLE', 'Owner operation activation changed');
        },
        async (owner) =>
          owner
            ? withoutPluginCallContext(() =>
                withCurrentOwnerOperation(owner, async () => candidate.call(actions, params, undefined, owner)),
              )
            : candidate.call(actions, params, publicContext, ownerHttpContext),
      ),
    );
  };
  return {
    attempt,
    invoke: async (targetId, method, params) => settlePluginInvocation(await attempt(targetId, method, params)),
  };
}
