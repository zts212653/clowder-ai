import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { type CatConfig, type CatId, catRegistry, type TurnExecutionKind } from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
  waitForWindowsProviderFinalization,
} from '../../../../utils/windows-provider-host.js';
import { captureInvocationL0Input } from '../../../cats/services/agents/providers/l0-input-capture.js';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import type { AgentMessage, AgentService, AgentServiceOptions, TokenUsage } from '../../../cats/services/types.js';
import { createUnixProviderHostScope } from '../../declared/agent-adapter/launch/agent-adapter-platform-process.js';

import type { DetachedMemberRunProfile } from './detached-runs.js';

const log = createModuleLogger('plugin/detached-provider');

export interface DetachedProviderExecution {
  readonly ownerUserId: string;
  readonly auditThreadId: string;
  readonly executionKind: TurnExecutionKind;
  readonly executions: Pick<
    ITurnExecutionStore,
    'createRunning' | 'markProviderStarted' | 'recordProviderTeardown' | 'transitionTerminal' | 'markResponseSettled'
  >;
  readonly createJob?: typeof createWindowsProviderHostScope;
}

/** Run a transport prepared by Host and settle its execution without a chat response. */
export async function* invokeDetachedProvider(
  execution: DetachedProviderExecution,
  catId: CatId,
  service: AgentService,
  prompt: string,
  options: AgentServiceOptions,
  assertBindingCurrent: () => Promise<void>,
) {
  const { executions, ownerUserId, auditThreadId, executionKind } = execution;
  options.signal?.throwIfAborted();
  const invocationId = randomUUID();
  const audit = {
    executionId: invocationId,
    invocationId,
    threadId: auditThreadId,
    catId,
    userId: ownerUserId,
  };
  const record = await executions.createRunning({
    invocationId,
    parentInvocationId: invocationId,
    catId,
    userId: ownerUserId,
    threadId: audit.threadId,
    executionKind,
    providerLifecycleTracked: true,
    startedAt: Date.now(),
  });
  if (record.outcome !== 'created') throw new Error('detached_execution_not_admitted');
  let completed = false;
  let failed = false;
  let drained = false;
  let scope: Awaited<ReturnType<typeof createWindowsProviderHostScope>> | undefined;
  let disconnect: ReturnType<typeof addAbortListener> | undefined;
  try {
    options.signal?.throwIfAborted();
    const createScope =
      execution.createJob ??
      (process.platform === 'win32' ? createWindowsProviderHostScope : createUnixProviderHostScope);
    scope = await createScope({ execution: audit });
    const job = scope;
    if (options.signal && job)
      disconnect = addAbortListener(options.signal, () => void job.close().catch(() => undefined));
    await assertBindingCurrent();
    options.signal?.throwIfAborted();
    if (!(await executions.markProviderStarted(invocationId, Date.now())))
      throw new Error('detached_provider_entry_rejected');
    const runOptions = {
      ...options,
      invocationId,
      auditContext: audit,
      callbackEnv: {
        ...options.callbackEnv,
        CAT_CAFE_USER_ID: ownerUserId,
        CAT_CAFE_INVOCATION_ID: invocationId,
        CAT_CAFE_THREAD_ID: audit.threadId,
        CAT_CAFE_CAT_ID: catId,
      },
      assertSessionBindingCurrent: assertBindingCurrent,
    };
    const iterator = bindWindowsProviderHostScope(
      () => service.invoke(prompt, runOptions)[Symbol.asyncIterator](),
      scope,
    );
    for await (const message of { [Symbol.asyncIterator]: () => iterator }) {
      if (message.type === 'done') await assertBindingCurrent();
      failed ||= message.type === 'error' && message.errorDisposition !== 'transient';
      completed ||= message.type === 'done' && !message.errorCode;
      yield message;
    }
    drained = true;
  } finally {
    disconnect?.[Symbol.dispose]();
    const settle = async (confirmedAt?: number, delayed = false) => {
      const status = options.signal?.aborted
        ? 'canceled'
        : !delayed && drained && completed && !failed
          ? 'succeeded'
          : 'failed';
      if (confirmedAt !== undefined) await executions.recordProviderTeardown(invocationId, confirmedAt);
      const terminal = await executions.transitionTerminal(invocationId, {
        status,
        ...(status === 'succeeded'
          ? {}
          : { terminalReason: status === 'canceled' ? 'detached_canceled' : 'detached_provider_failed' }),
        endedAt: Date.now(),
      });
      if (!terminal.record || terminal.record.status === 'running') throw new Error('detached_execution_not_finalized');
      const response = await executions.markResponseSettled(
        invocationId,
        terminal.record.responseSettlement ?? { kind: 'no_response', reason: 'empty_turn', settledAt: Date.now() },
      );
      if (response.outcome !== 'settled' && response.outcome !== 'replayed')
        throw new Error('detached_response_not_finalized');
      scope?.clearEvidence();
    };
    if (scope) {
      const job = scope;
      const closed = await waitForWindowsProviderFinalization(audit, () => job.close(), {
        onConfirmed: () => settle(Date.now()),
        onPendingVerification: (verify) => {
          // The caller cannot publish a result before teardown. The same Job owns later proof.
          void verify()
            .then((at) => (at === undefined ? undefined : settle(at, true)))
            .catch(() => {
              log.error({ invocationId }, 'Detached provider teardown could not be recorded');
            });
        },
      });
      if (!closed) throw new Error('detached_provider_teardown_unconfirmed');
    } else await settle();
  }
}

export interface DetachedProviderText {
  text: string;
  success: boolean;
  sessionId?: string;
  usage?: TokenUsage;
  modelId: string;
}

/** Collect the provider stream after its execution finalizer has drained. */
export async function collectDetachedProviderText(
  messages: AsyncIterable<AgentMessage>,
  modelId: string,
  resumed: boolean,
): Promise<DetachedProviderText> {
  const state: DetachedProviderText = { text: '', success: false, modelId };
  let failed = false;
  let observedResponse = false;
  try {
    for await (const message of messages) {
      if (message.type === 'text')
        state.text = message.textMode === 'replace' ? (message.content ?? '') : state.text + (message.content ?? '');
      if (message.type === 'error' && message.errorDisposition !== 'transient') failed = true;
      if (message.sessionId) state.sessionId = message.sessionId;
      if (message.metadata?.sessionId) state.sessionId = message.metadata.sessionId;
      if (message.metadata?.usage) state.usage = message.metadata.usage;
      if (message.metadata?.model) state.modelId = message.metadata.model;
      observedResponse ||= Boolean(message.metadata?.servedResponseId);
      if (message.type === 'done') {
        state.success = true;
        failed ||= Boolean(message.errorCode);
      }
    }
  } catch {
    failed = true;
  }
  state.success &&= !failed && state.text.trim().length > 0;
  // A canceled resume may report the token count from its existing context.
  if (resumed && !observedResponse && !state.text.trim()) delete state.usage;
  return state;
}

interface ReadOnlyMemberBinding {
  readonly catConfig: CatConfig;
  readonly service: AgentService;
  readonly identity: string;
  readonly modelId: string;
  readonly options: AgentServiceOptions;
  assertCurrent(): void;
}

/** Project the granted invocation into a scheduled, read-only carrier without adding business inputs. */
export function createScheduledReadOnlyMemberProvider(options: {
  readonly projectRoot: string;
  resolveBinding(catId: string): ReadOnlyMemberBinding;
  invoke(
    coordinate: { readonly ownerUserId: string; readonly sourceThreadId: string },
    catId: CatId,
    service: AgentService,
    prompt: string,
    options: AgentServiceOptions,
    assertCurrent: () => Promise<void>,
  ): AsyncIterable<AgentMessage>;
}): Omit<DetachedMemberRunProfile, 'schedules'> {
  const { projectRoot, resolveBinding, invoke } = options;
  return {
    async describe(catId) {
      const modelLabel = catRegistry.tryGet(catId)?.config.displayName ?? catId;
      try {
        resolveBinding(catId);
        return { modelLabel, available: true };
      } catch {
        return { modelLabel, available: false };
      }
    },
    resolve(ownerUserId, { threadId, catId }, assertCurrent) {
      const {
        identity,
        modelId,
        catConfig,
        service,
        options: invocationOptions,
        assertCurrent: assertBinding,
      } = resolveBinding(catId);
      return {
        identity,
        modelId,
        async run({ prompt, instructions, openingContext, sessionId }, signal) {
          const frozenL0Input = captureInvocationL0Input({
            catId,
            catConfig,
            userId: ownerUserId,
            model: modelId,
            openingCapsule: openingContext ?? null,
          });
          const messages = invoke(
            { ownerUserId, sourceThreadId: threadId },
            catConfig.id,
            service,
            prompt,
            {
              ...invocationOptions,
              frozenL0Input,
              callbackEnv: { ...invocationOptions.callbackEnv, CAT_CAFE_USER_ID: ownerUserId },
              workingDirectory: projectRoot,
              systemPrompt: instructions,
              signal,
              ...(sessionId ? { sessionId } : {}),
            },
            async () => {
              await assertCurrent();
              assertBinding();
            },
          );
          const { usage, ...result } = await collectDetachedProviderText(messages, modelId, Boolean(sessionId));
          return usage
            ? {
                ...result,
                usage: {
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  totalTokens: usage.totalTokens,
                  cacheReadTokens: usage.cacheReadTokens,
                },
              }
            : result;
        },
      };
    },
  };
}
