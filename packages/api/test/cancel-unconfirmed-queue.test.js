import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { queueRoutes } from '../dist/routes/queue.js';
import { harness, waitFor } from './helpers/issue1371-queue-harness.js';

for (const batch of [false, true])
  test(`the Queue owner retains an admitted unknown stop, including batch abort=${batch}`, async (t) => {
    const h = await harness();
    t.after(async () => {
      h.processor.releaseExactTerminalExecutionOwner('thread-1', ['opus', 'codex'], 'inv-1');
      await h.app.close();
    });
    const responses = [];
    const emitted = [];
    const completions = [];
    h.processor.deps.socketManager.broadcastAgentMessage = (message) => emitted.push(message);
    h.processor.registerEntryCompleteHook(h.entry.id, (...args) => completions.push(args));
    h.routeExecution.mock.mockImplementation(
      async function* (userId, _content, threadId, messageId, targets, _intent, options) {
        for (const catId of targets) {
          const childId = `unconfirmed-${catId}`;
          const admitted = await options.onLifecycleInvocationStarted({
            userId,
            threadId,
            catId,
            invocationId: childId,
            parentInvocationId: options.parentInvocationId,
            startedAt: Date.now(),
          });
          responses.push(admitted.responseMessageId);
          await options.onPromptMessagesExposed({
            userId,
            threadId,
            catId,
            invocationId: childId,
            messageIds: [messageId],
            seenAt: Date.now(),
          });
        }
        if (batch) h.tracker.cancelAll(threadId, userId, 'cancel_all');
        else
          targets.forEach((catId) => {
            h.tracker.cancel(threadId, catId, userId, 'user_cancel');
          });
        for (const catId of targets)
          yield {
            type: 'status',
            catId,
            invocationId: `unconfirmed-${catId}`,
            providerTeardown: 'unconfirmed',
            content: '停止尚未确认，执行绑定仍被占用',
            timestamp: Date.now(),
          };
      },
    );
    const execute = h.processor.executeEntry.bind(h.processor);
    let execution;
    h.processor.executeEntry = (...args) => {
      execution = execute(...args);
      return execution;
    };
    h.releaseCreate();
    await h.processor.requestDrain('thread-1');
    await waitFor(() => execution !== undefined);
    await execution;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await h.records.get('inv-1')).status, 'running', 'local cancel is not the parent terminal');
    assert.equal(responses.length, 2);
    assert.equal(
      responses.every((id) => h.store.getById(id).lifecycle.status === 'processing'),
      true,
    );
    assert.equal(h.processor.hasProcessingSlotReservation('thread-1', 'opus', 'inv-1'), true);
    assert.equal(
      h.processor.hasActiveQueueProducer('thread-1', 'user-1', 'opus', 'inv-1'),
      false,
      'the retained reservation must not hide an ownerless parent from recovery',
    );
    assert.deepEqual(h.processor.listAbandonedProviderTeardowns('thread-1', 'user-1'), ['inv-1']);
    assert.deepEqual(h.processor.listAbandonedProviderTeardowns('new-thread', 'user-1'), []);
    assert.deepEqual(h.processor.listAbandonedProviderTeardowns('thread-1', 'different-user'), []);
    assert.equal(completions.length, 0, 'unknown stop is not a completed task');
    assert.equal(emitted.filter((message) => message.providerTeardown === 'unconfirmed').length, 2);
  });

test('a Stop on a terminal turn whose provider teardown is unconfirmed is not reported as confirmed', async (t) => {
  const scope = {
    invocationId: 'child-turn',
    parentInvocationId: 'parent-exec',
    threadId: 'thread-1',
    userId: 'user-1',
    catId: 'codex',
    executionKind: 'ordinary',
    startedAt: 0,
    providerLifecycleTracked: true,
  };
  const turns = new InMemoryTurnExecutionStore();
  turns.createRunning(scope);
  turns.markProviderStarted(scope.invocationId, 0);
  // The turn ended, but its provider was never proven torn down: the exact occupancy
  // that keeps the next turn of this cat/thread blocked is still live.
  await turns.transitionTerminal(scope.invocationId, {
    status: 'canceled',
    endedAt: 1,
    terminalReason: 'user_cancel',
  });
  assert.equal(turns.get(scope.invocationId).providerTeardownAt, undefined);
  const parent = {
    id: scope.parentInvocationId,
    threadId: scope.threadId,
    userId: scope.userId,
    targetCats: [scope.catId],
    status: 'running',
    createdAt: 0,
    updatedAt: 0,
  };
  const controller = new AbortController();
  const messages = [];
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await app.register(queueRoutes, {
    threadStore: { get: async (id) => ({ id, title: 'owned', createdBy: scope.userId }) },
    invocationQueue: new InvocationQueue(),
    invocationTracker: {
      has: (threadId, catId) => threadId === scope.threadId && catId === scope.catId,
      getUserId: () => scope.userId,
      getExecutionId: () => scope.parentInvocationId,
      getController: () => controller,
      getSlotState: () => 'active',
      getCanceledSlotIdentity: () => undefined,
      getActiveSlots: () => [
        {
          catId: scope.catId,
          startedAt: 0,
          activeRun: {
            threadId: scope.threadId,
            targetId: scope.catId,
            invocationId: scope.invocationId,
            responseMessageId: 'response-child',
            inputEntryIds: [],
            inputMessageIds: [],
            privateInputEntryIds: [],
            startedAt: 0,
          },
        },
      ],
    },
    queueProcessor: {
      requestPreparationStop: () => undefined,
      canReleaseSlotForUser: () => true,
      hasProcessingSlotReservation: () => false,
      releaseSlot: () => {},
      hasActiveExecution: () => false,
      isCatBusy: () => false,
    },
    invocationRecordStore: {
      get: async (id) => (id === parent.id ? parent : null),
      listRunningByThread: async () => [parent],
      update: async (_id, patch) => Object.assign(parent, patch),
    },
    turnExecutionStore: turns,
    socketManager: {
      broadcastAgentMessage: (message) => messages.push(message),
      broadcastToRoom() {},
      emitToUser() {},
    },
    agentSessionMutex: {
      forceReleaseByScope: () => ({ releasedHolders: 0, rejectedWaiters: 0, catIds: [] }),
    },
  });
  const response = await app.inject({
    method: 'POST',
    url: `/api/threads/${scope.threadId}/executions/live/${parent.id}/cancel`,
    headers: { 'x-cat-cafe-user': scope.userId },
    payload: { catId: scope.catId },
  });
  assert.equal(response.statusCode, 202, response.body);
  assert.deepEqual(response.json(), {
    ok: true,
    status: 'pending',
    cancelled: false,
    cancellationRequested: true,
  });
  assert.equal(parent.status, 'running');
  assert.equal(
    messages.some((message) => message.type === 'done'),
    false,
  );
});
