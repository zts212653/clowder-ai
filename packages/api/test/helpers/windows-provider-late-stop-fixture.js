import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingProviderStops } from '../../dist/domains/cats/services/agents/invocation/pending-provider-stops.js';
import { InMemoryTurnExecutionStore } from '../../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { DraftStore } from '../../dist/domains/cats/services/stores/ports/DraftStore.js';
import { createLifecycleDelivery } from '../../dist/domains/messaging/lifecycle-delivery.js';
import {
  clearWindowsJobExecutionLink,
  recordWindowsJobExecutionLink,
} from '../../dist/utils/windows-job-execution-links.js';
import { createWindowsProviderHostScope } from '../../dist/utils/windows-provider-host.js';
import { harness } from './issue1371-queue-harness.js';
import { invokeSingleCat, setWindowsJobScope } from './windows-provider-invocation-fixture.js';

export async function startWindowsLateStopQueue(
  t,
  {
    betweenChecks,
    failsFirstWrite,
    forceReset,
    foregroundProof,
    foregroundStop,
    native,
    proofBeforeStop,
    singleTarget,
    stopDuringProofWrite,
    memberFailure,
    stopDuringTerminalWrite,
    stopsAfterDeadline,
    successWinsStop,
  },
) {
  const turns = new InMemoryTurnExecutionStore();
  const drafts = new DraftStore();
  const h = await harness({
    turnExecutionStore: turns,
    draftStore: drafts,
    ...(singleTarget || foregroundStop ? { targetCats: ['opus'] } : {}),
  });
  const releaseProof = Promise.withResolvers();
  const proofObserved = Promise.withResolvers();
  const firstWriteFailure = Promise.withResolvers();
  const allowRetry = Promise.withResolvers();
  const status = Promise.withResolvers();
  const entered = Promise.withResolvers();
  // These observations are updated by the provider and read by the test.
  const state = {
    calls: 0,
    proofMayReturn: false,
    negativeChecks: 0,
    positiveChecks: 0,
    teardownWrites: 0,
    memberReceiptWrites: 0,
  };
  let scope;
  const childId = 'late-job-child';
  const threadId = 'thread-1';
  const userId = 'user-1';
  const catId = 'opus';
  const ownership = { threadId, userId, catId, invocationId: childId };
  const stopWriting = Promise.withResolvers();
  const allowStopWrite = Promise.withResolvers();
  const successWriting = Promise.withResolvers();
  const allowSuccessWrite = Promise.withResolvers();
  const proofWriting = Promise.withResolvers();
  const allowProofWrite = Promise.withResolvers();
  const replyWriting = Promise.withResolvers();
  const allowReplyWrite = Promise.withResolvers();
  if (singleTarget || stopDuringTerminalWrite) {
    const transition = turns.transitionTerminal.bind(turns);
    turns.transitionTerminal = async (id, terminal) => {
      if (id === childId && terminal.status === 'canceled' && !proofBeforeStop) {
        stopWriting.resolve();
        await allowStopWrite.promise;
      }
      if (id === childId && terminal.status === 'succeeded' && (proofBeforeStop || stopDuringTerminalWrite)) {
        successWriting.resolve();
        await allowSuccessWrite.promise;
      }
      return transition(id, terminal);
    };
  }
  if (successWinsStop) {
    const commitReply = h.store.commitLifecycleResponseTerminal.bind(h.store);
    h.store.commitLifecycleResponseTerminal = async (id, patch) => {
      if (id === state.responseId && patch.status === 'completed') {
        replyWriting.resolve();
        await allowReplyWrite.promise;
      }
      return commitReply(id, patch);
    };
  }
  if (stopDuringProofWrite) {
    const recordTeardown = turns.recordProviderTeardown.bind(turns);
    turns.recordProviderTeardown = async (id, at) => {
      recordTeardown(id, at);
      proofWriting.resolve();
      await allowProofWrite.promise;
    };
  }
  const subscriptionEvents = [];
  if (stopsAfterDeadline || foregroundStop) {
    h.processor.setStreamingHook(
      createLifecycleDelivery({
        subscribers: () => [{ subscriberId: 'fixture-subscriber', method: 'fixture.lifecycle', wire: false }],
        supportsAction: () => true,
        invoke: async (_id, _method, input) => {
          subscriptionEvents.push(input);
          return { deliveryId: input.deliveryId };
        },
        enqueueThread: async (_threadId, operation) => operation(),
        drain: async () => {},
        presentation: async () => ({
          actor: { displayName: 'Fixture', emoji: '🐱' },
          thread: { shortId: threadId },
        }),
      }),
    );
  }
  if (forceReset) {
    h.records.listRunningByThread = async () => {
      const record = await h.records.get('inv-1');
      return record?.status === 'running' ? [record] : [];
    };
  }
  if (failsFirstWrite) {
    const recordTeardown = turns.recordProviderTeardown.bind(turns);
    turns.recordProviderTeardown = (id, at) => {
      if (id === childId && ++state.teardownWrites === 1) {
        firstWriteFailure.resolve();
        throw new Error('temporary teardown store failure');
      }
      if (foregroundProof && id === childId && state.teardownWrites === 2) {
        return allowRetry.promise.then(() => recordTeardown(id, at));
      }
      return recordTeardown(id, at);
    };
  }
  const cacheDir = native ? mkdtempSync(join(tmpdir(), 'late-windows-job-')) : undefined;
  const previousCache = process.env.PSModuleAnalysisCachePath;
  if (cacheDir) process.env.PSModuleAnalysisCachePath = join(cacheDir, 'ModuleAnalysisCache');
  const fallback = async function* (u, _c, th, msg, _targets, _intent, opt) {
    const replacementId = 'next-job-child';
    const next = await opt.onLifecycleInvocationStarted({
      userId: u,
      threadId: th,
      catId,
      invocationId: replacementId,
      parentInvocationId: opt.parentInvocationId,
      startedAt: Date.now(),
    });
    await opt.onPromptMessagesExposed({
      userId: u,
      threadId: th,
      catId,
      invocationId: replacementId,
      messageIds: [msg],
      seenAt: Date.now(),
    });
    state.nextResponseId = next.responseMessageId;
    await h.store.commitLifecycleResponseTerminal(state.nextResponseId, {
      invocationId: replacementId,
      status: 'completed',
      completedAt: Date.now(),
      content: 'only queued successor',
      mentions: [],
    });
    yield { type: 'done', catId, invocationId: replacementId, timestamp: Date.now() };
  };
  const createProofScope = (options) => {
    const link = stopsAfterDeadline
      ? recordWindowsJobExecutionLink({
          jobName: `Local\\ClowderProviderJob-${randomUUID()}`,
          execution: options.execution,
        })
      : undefined;
    if (link) t.after(() => clearWindowsJobExecutionLink(link.path));
    return {
      execution: options.execution,
      async close() {
        state.verificationStartedAt ??= performance.now();
        if (betweenChecks && !state.proofMayReturn) {
          state.negativeChecks++;
          return false;
        }
        await releaseProof.promise;
        const confirmed = scope ? await scope.close() : true;
        if (confirmed) {
          state.positiveChecks++;
          proofObserved.resolve(true);
        }
        return confirmed;
      },
      clearEvidence() {
        scope?.clearEvidence();
        if (link) clearWindowsJobExecutionLink(link.path);
      },
    };
  };
  // The Unix factory returns a scope synchronously; only a real Windows host needs async preparation.
  setWindowsJobScope(
    native
      ? async (options) => {
          scope = await createWindowsProviderHostScope(options);
          return createProofScope(options);
        }
      : createProofScope,
  );
  t.after(async () => {
    releaseProof.resolve();
    allowRetry.resolve();
    allowStopWrite.resolve();
    allowSuccessWrite.resolve();
    allowProofWrite.resolve();
    allowReplyWrite.resolve();
    if (scope && (await scope.close())) scope.clearEvidence();
    if (cacheDir) {
      if (previousCache === undefined) delete process.env.PSModuleAnalysisCachePath;
      else process.env.PSModuleAnalysisCachePath = previousCache;
      rmSync(cacheDir, { recursive: true, force: true });
    }
    await h.app.close();
  });
  h.routeExecution.mock.mockImplementation(async function* (u, c, th, msg, targets, intent, opt) {
    if (++state.calls > 1) return yield* fallback(u, c, th, msg, targets, intent, opt);
    const secondCat = 'codex';
    if (targets.includes(secondCat)) {
      turns.createRunning({
        invocationId: 'completed-sibling',
        parentInvocationId: opt.parentInvocationId,
        threadId,
        userId,
        catId: secondCat,
        executionKind: 'ordinary',
        startedAt: Date.now(),
        outputFence: 'open',
      });
      const second = await opt.onLifecycleInvocationStarted({
        userId,
        threadId,
        catId: secondCat,
        invocationId: 'completed-sibling',
        parentInvocationId: opt.parentInvocationId,
        startedAt: Date.now(),
      });
      await opt.onPromptMessagesExposed({
        userId,
        threadId,
        catId: secondCat,
        invocationId: 'completed-sibling',
        messageIds: [msg],
        seenAt: Date.now(),
      });
      state.siblingResponseId = second.responseMessageId;
      await h.store.commitLifecycleResponseTerminal(state.siblingResponseId, {
        invocationId: 'completed-sibling',
        status: 'completed',
        completedAt: Date.now(),
        content: 'ordinary sibling',
        mentions: [],
      });
      turns.transitionTerminal('completed-sibling', { status: 'succeeded', endedAt: Date.now() });
      yield { type: 'done', catId: secondCat, invocationId: 'completed-sibling', timestamp: Date.now() };
    }
    const stop = new AbortController();
    for await (const event of invokeSingleCat(
      {
        registry: {
          create: async () => ({ invocationId: childId, callbackToken: 'fixture-token' }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => undefined,
          getOrCreate: async () => ({}),
          store: async () => {},
          delete: async () => {},
          resolveWorkingDirectory: tmpdir,
        },
        threadStore: null,
        apiUrl: 'http://127.0.0.1:0',
        turnExecutionStore: turns,
      },
      {
        ...ownership,
        parentInvocationId: opt.parentInvocationId,
        prompt: 'fixture',
        isLastCat: true,
        signal: foregroundStop ? opt.signalForCat(catId) : stop.signal,
        onLifecycleInvocationStarted: async (input) => {
          const admitted = await opt.onLifecycleInvocationStarted(input);
          state.responseId = admitted.responseMessageId;
          return admitted;
        },
        service: {
          windowsProviderHosts: true,
          async *invoke() {
            if (scope) {
              const host = await scope.take();
              const writer = host.launch({
                command: process.execPath,
                args: ['-e', 'console.log(process.pid); setInterval(() => {}, 1000);'],
              });
              const [chunk] = await once(writer.stdout, 'data');
              state.providerPid = Number(String(chunk).trim());
              assert.equal(process.kill(state.providerPid, 0), true);
            }
            entered.resolve();
            await opt.onPromptMessagesExposed({ ...ownership, messageIds: [msg], seenAt: Date.now() });
            drafts.upsert({
              ...ownership,
              content: 'the original reply from the exact child',
              updatedAt: Date.now(),
            });
            yield {
              type: 'text',
              catId,
              content: 'the original reply from the exact child',
              timestamp: Date.now(),
            };
            yield { type: 'done', catId, timestamp: Date.now() };
          },
        },
      },
    )) {
      if (event.providerTeardown === 'unconfirmed') {
        if (stopDuringProofWrite) {
          const stop = pendingProviderStops.get(event);
          assert.equal(stop?.invocationId, childId);
          pendingProviderStops.set(event, {
            ...stop,
            async settleMemberReceipt(messageId) {
              assert.equal(messageId, state.responseId);
              const { lifecycle } = h.store.getById(messageId);
              assert.equal(lifecycle.invocationId, childId);
              assert.equal(lifecycle.status, 'canceled');
              assert.equal(lifecycle.reason, 'user_cancel');
              state.memberReceiptWrites++;
              if (memberFailure === 'pending' || (memberFailure === 'retry' && state.memberReceiptWrites === 1))
                throw new Error('member receipt storage is unavailable');
            },
          });
        }
        status.resolve();
      }
      if (event.type !== 'done') yield event;
    }
  });
  h.releaseCreate();
  return {
    h,
    turns,
    state,
    childId,
    threadId,
    userId,
    catId,
    releaseProof,
    proofObserved,
    firstWriteFailure,
    allowRetry,
    status,
    entered,
    stopWriting,
    allowStopWrite,
    successWriting,
    allowSuccessWrite,
    proofWriting,
    allowProofWrite,
    replyWriting,
    allowReplyWrite,
    subscriptionEvents,
  };
}
