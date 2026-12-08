import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import type { CatId } from '@cat-cafe/shared';
import { renderFrozenL0Input } from '@cat-cafe/shared/l0-input';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
  waitForWindowsProviderFinalization,
} from '../../../utils/windows-provider-host.js';
import type { ITurnExecutionStore } from '../../cats/services/stores/ports/TurnExecutionStore.js';
import type { AgentService, AgentServiceOptions } from '../../cats/services/types.js';
import { createUnixProviderHostScope } from '../../plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import { memoryOperationsThreadId } from '../MemoryOperationsThread.js';
import { lunaReadOnlyToolPolicy } from './LunaNativeRun.js';

const log = createModuleLogger('memory/luna-plugin');

export interface LunaPluginExecution {
  purpose: 'summarize' | 'recall';
  ownerUserId: string;
  sourceThreadId: string;
  executions: Pick<
    ITurnExecutionStore,
    'createRunning' | 'markProviderStarted' | 'recordProviderTeardown' | 'transitionTerminal' | 'markResponseSettled'
  >;
  createJob?: typeof createWindowsProviderHostScope;
}

export async function* invokeLunaPlugin(
  background: LunaPluginExecution,
  catId: CatId,
  service: AgentService,
  prompt: string,
  options: AgentServiceOptions,
  assertBindingCurrent: () => Promise<void>,
) {
  const { executions, ownerUserId, sourceThreadId, purpose } = background;
  if (
    !ownerUserId ||
    !sourceThreadId ||
    options.callbackEnv?.CAT_CAFE_USER_ID !== ownerUserId ||
    options.toolExecutionPolicy !== lunaReadOnlyToolPolicy
  )
    throw new Error('curation_owner_or_policy_mismatch');
  options.signal?.throwIfAborted();
  await assertBindingCurrent();
  const snapshot = await service.captureInvocationOptions?.({
    signal: options.signal,
    memoryCuration: purpose,
    toolExecutionPolicy: lunaReadOnlyToolPolicy,
    workingDirectory: options.workingDirectory,
    accountRef: options.executionAccount?.accountRef,
    accountEnv: options.accountEnv,
    mcpSupport: false,
  });
  options.signal?.throwIfAborted();
  const invocationId = randomUUID();
  const audit = {
    executionId: invocationId,
    invocationId,
    threadId: memoryOperationsThreadId(ownerUserId),
    catId,
    userId: ownerUserId,
  };
  const chain = createHash('sha256')
    .update(JSON.stringify([ownerUserId, catId, purpose, sourceThreadId]))
    .digest('hex');
  const record = await executions.createRunning({
    invocationId,
    parentInvocationId: invocationId,
    catId,
    userId: ownerUserId,
    threadId: audit.threadId,
    executionKind: 'memory_curation',
    providerLifecycleTracked: true,
    startedAt: Date.now(),
  });
  if (record.outcome !== 'created') throw new Error('curation_execution_not_admitted');
  let completed = false;
  let failed = false;
  let drained = false;
  let scope: Awaited<ReturnType<typeof createWindowsProviderHostScope>> | undefined;
  let disconnect: ReturnType<typeof addAbortListener> | undefined;
  try {
    options.signal?.throwIfAborted();
    const createScope =
      background.createJob ??
      (process.platform === 'win32' ? createWindowsProviderHostScope : createUnixProviderHostScope);
    scope = await createScope({ execution: audit });
    const job = scope;
    if (options.signal) disconnect = addAbortListener(options.signal, () => void job.close().catch(() => undefined));
    await assertBindingCurrent();
    options.signal?.throwIfAborted();
    if (!(await executions.markProviderStarted(invocationId, Date.now())))
      throw new Error('curation_provider_entry_rejected');
    const runOptions = {
      ...options,
      codexOrdinaryNativeProfile: snapshot?.codexOrdinaryNativeProfile,
      systemPrompt: options.frozenL0Input
        ? [renderFrozenL0Input(options.frozenL0Input), options.systemPrompt].filter(Boolean).join('\n\n')
        : options.systemPrompt,
      memoryCuration: purpose,
      hostSessionId: `memory:${chain}`,
      invocationId,
      auditContext: audit,
      callbackEnv: {
        ...options.callbackEnv,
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
          : { terminalReason: status === 'canceled' ? 'curation_canceled' : 'curation_provider_failed' }),
        endedAt: Date.now(),
      });
      if (!terminal.record || terminal.record.status === 'running') throw new Error('curation_execution_not_finalized');
      const response = await executions.markResponseSettled(
        invocationId,
        terminal.record.responseSettlement ?? { kind: 'no_response', reason: 'empty_turn', settledAt: Date.now() },
      );
      if (response.outcome !== 'settled' && response.outcome !== 'replayed')
        throw new Error('curation_response_not_finalized');
      scope?.clearEvidence();
    };
    if (scope) {
      const job = scope;
      const closed = await waitForWindowsProviderFinalization(audit, () => job.close(), {
        onConfirmed: () => settle(Date.now()),
        onPendingVerification: (verify) => {
          // The memory consumer returns without committing an unconfirmed response. The same Job owns later proof.
          void verify()
            .then((at) => (at === undefined ? undefined : settle(at, true)))
            .catch(() => {
              log.error({ invocationId }, 'Memory provider teardown could not be recorded');
            });
        },
      });
      if (!closed) throw new Error('curation_provider_teardown_unconfirmed');
    } else await settle();
  }
}
