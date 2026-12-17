import assert from 'node:assert/strict';
import { describe, mock, test } from 'node:test';
import Fastify from 'fastify';

const { InMemoryTurnExecutionStore } = await import(
  '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js'
);
const { TurnExecutionStartupReconciler } = await import(
  '../dist/domains/cats/services/agents/invocation/TurnExecutionStartupReconciler.js'
);
const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
const { InvocationQueue } = await import('../dist/domains/cats/services/agents/invocation/InvocationQueue.js');
const { InvocationTracker } = await import('../dist/domains/cats/services/agents/invocation/InvocationTracker.js');
const { queueRoutes } = await import('../dist/routes/queue.js');
const { PersistedQueueDelivery } = await import(
  '../dist/domains/cats/services/agents/invocation/PersistedQueueDelivery.js'
);
const { createDeliverFn } = await import('../dist/infrastructure/scheduler/delivery.js');
const { continueRestartInterruptedCats, RESTART_CONTINUATION_CONNECTOR, RESTART_CONTINUATION_CONTENT } = await import(
  '../dist/domains/cats/services/agents/invocation/restart-continuation/RestartContinuation.js'
);

const { lifecycleResponseIdempotencyKey, responseOutcomeForEndedTurn, settleResponseFromDraft } = await import(
  '../dist/domains/cats/services/agents/invocation/response-draft-settlement.js'
);

const PROCESS_STARTED_AT = 1_000;

function running(invocationId, overrides = {}) {
  return {
    invocationId,
    parentInvocationId: `parent-${invocationId}`,
    threadId: 'thread-a',
    userId: 'user-1',
    catId: 'opus',
    executionKind: 'ordinary',
    startedAt: 100,
    ...overrides,
  };
}

/** The real home path: History + Queue admission through the scheduler's system delivery. */
function createHome() {
  const turns = new InMemoryTurnExecutionStore();
  const messages = new MessageStore();
  const queue = new InvocationQueue(undefined, { resolveTargets: async (requested) => [...requested] });
  // The Queue processor owns the actual wake; here it records the request and leaves the entry queued.
  const wakes = [];
  const progress = async (entry, targetCatId) => {
    wakes.push({ entryId: entry.id, targetCatId });
    return 'owned_deferred_busy';
  };
  const delivery = new PersistedQueueDelivery({ messages, queue, progress });
  const socketManager = { broadcastAgentMessage: mock.fn(), broadcastToRoom: mock.fn(), emitToUser: mock.fn() };
  const deliver = createDeliverFn({ messageStore: messages, socketManager, persistedQueueDelivery: delivery });
  const log = { warn: mock.fn() };
  return { turns, messages, queue, deliver, log, wakes, deps: { turns, messages, queue, deliver, log } };
}

async function restartInterrupt(turns) {
  const reconciled = await new TurnExecutionStartupReconciler({ store: turns, now: () => 2_000 }).reconcile({
    processStartedAt: PROCESS_STARTED_AT,
  });
  return reconciled.invocationIds;
}

/** Admitted input stays queued, off the delivered timeline, until the Queue hands it to the cat. */
function continuationMessages(messages, threadId) {
  return messages
    .getByThreadIncludingQueued(threadId, 50)
    .filter((m) => m.source?.connector === RESTART_CONTINUATION_CONNECTOR);
}

async function createStopFixture(t) {
  const home = createHome();
  const stopped = running('requested-stop', { providerLifecycleTracked: true });
  const sibling = running('sibling', { parentInvocationId: stopped.parentInvocationId, catId: 'codex' });
  const tracker = new InvocationTracker();
  const controller = tracker.start(
    stopped.threadId,
    stopped.catId,
    stopped.userId,
    [stopped.catId, sibling.catId],
    stopped.parentInvocationId,
  );
  home.turns.createRunning(stopped);
  home.turns.markProviderStarted(stopped.invocationId, stopped.startedAt);
  home.turns.createRunning(sibling);
  const broadcasts = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(queueRoutes, {
    threadStore: { get: async (id) => ({ id, createdBy: stopped.userId }) },
    invocationQueue: home.queue,
    invocationTracker: tracker,
    invocationRecordStore: {
      listRunningByThread: async () => [
        {
          id: stopped.parentInvocationId,
          threadId: stopped.threadId,
          userId: stopped.userId,
          targetCats: [stopped.catId, sibling.catId],
          status: 'running',
          createdAt: stopped.startedAt,
          updatedAt: stopped.startedAt,
        },
      ],
    },
    queueProcessor: {
      hasProcessingSlotReservation: () => true,
      canReleaseSlotForUser: () => true,
    },
    socketManager: { broadcastAgentMessage: (msg) => broadcasts.push(msg) },
    agentSessionMutex: { forceReleaseByScope: () => ({ releasedHolders: 0, rejectedWaiters: 0 }) },
    turnExecutionStore: home.turns,
  });
  const stop = (withExpectedChild = true) =>
    app.inject({
      method: 'POST',
      url: '/api/threads/thread-a/executions/live/parent-requested-stop/cancel',
      headers: { 'x-cat-cafe-user': stopped.userId },
      payload: { catId: stopped.catId, ...(withExpectedChild ? { expectedInvocationId: stopped.invocationId } : {}) },
    });
  return { home, stopped, sibling, tracker, controller, broadcasts, stop };
}

describe('F048 Phase C restart continuation', () => {
  test('an accepted Stop survives restart even when the provider never confirms teardown', async (t) => {
    const { home, stopped, sibling, controller, broadcasts, stop: requestStop } = await createStopFixture(t);
    let recordedAtAbort;
    controller.signal.addEventListener('abort', () => {
      recordedAtAbort = home.turns.get(stopped.invocationId).userStopRequestedAt;
    });
    const stop = await requestStop();
    assert.equal(controller.signal.reason, 'user_cancel', stop.body);
    assert.equal(home.turns.get(stopped.invocationId).status, 'running');
    assert.equal(home.turns.get(stopped.invocationId).providerTeardownAt, undefined);
    assert.equal(
      broadcasts.some((msg) => msg.type === 'done'),
      false,
    );

    const reconciler = new TurnExecutionStartupReconciler({ store: home.turns });
    const protectedPass = await reconciler.reconcile({
      processStartedAt: PROCESS_STARTED_AT,
      protectedInvocationIds: [stopped.invocationId, sibling.invocationId],
    });
    assert.deepEqual(protectedPass.invocationIds, []);
    assert.equal(home.turns.get(stopped.invocationId).status, 'running');
    const interrupted = await reconciler.reconcile({ processStartedAt: PROCESS_STARTED_AT });
    const result = await continueRestartInterruptedCats(home.deps, interrupted.invocationIds);
    assert.deepEqual(
      result.delivered.map((wake) => wake.interruptedInvocationId),
      [sibling.invocationId],
    );
    assert.deepEqual(
      result.skipped.map(({ reason }) => reason),
      ['user_stopped'],
    );
    assert.equal(home.turns.get(stopped.invocationId).status, 'canceled');
    assert.equal(home.turns.get(stopped.invocationId).terminalReason, 'user_cancel');
    assert.equal(home.turns.get(stopped.invocationId).providerTeardownAt, undefined);
    assert.equal(home.turns.get(stopped.invocationId).userStopRequestedAt, recordedAtAbort);
    assert.ok(Number.isFinite(recordedAtAbort), 'intent was present before the local abort');
    assert.equal(home.wakes.length, 1);
    assert.equal(continuationMessages(home.messages, 'thread-a').length, 1);
    assert.equal(stop.statusCode, 202, stop.body);
    assert.deepEqual(stop.json(), { ok: true, status: 'pending', cancelled: false, cancellationRequested: true });

    await home.deliver({
      userId: stopped.userId,
      threadId: stopped.threadId,
      targetCatId: stopped.catId,
      content: 'Please retry this separately.',
      idempotencyKey: 'new-retry-after-stop',
    });
    assert.equal(home.wakes.length, 2);
    assert.equal(home.wakes[1].targetCatId, stopped.catId);
  });

  for (const [stage, method] of [
    ['read', 'get'],
    ['write', 'recordUserStopRequested'],
  ]) {
    test(`a Stop ${stage} error still cancels the exact live execution and reports missing restart protection`, async (t) => {
      const { home, stopped, controller, broadcasts, stop } = await createStopFixture(t);
      const failure = async () => {
        throw new Error('injected Stop ledger failure');
      };
      const write =
        stage === 'write'
          ? t.mock.method(home.turns, 'recordUserStopRequested', failure)
          : t.mock.method(home.turns, 'recordUserStopRequested');
      if (stage === 'read') t.mock.method(home.turns, 'get', failure, { times: 1 });

      const response = await stop(false);
      assert.equal(response.statusCode, 202, response.body);
      assert.deepEqual(response.json(), {
        ok: true,
        status: 'pending',
        cancelled: false,
        cancellationRequested: true,
        stopIntentPersistence: 'unconfirmed',
      });
      assert.equal(write.mock.callCount(), stage === 'write' ? 1 : 0);
      assert.equal(controller.signal.reason, 'user_cancel');
      assert.equal(broadcasts.filter(({ type }) => type === 'status').length, 1);
      assert.equal(
        broadcasts.some(({ type }) => type === 'done'),
        false,
      );
      const turn = home.turns.get(stopped.invocationId);
      assert.equal(turn.status, 'running');
      assert.equal(turn.userStopRequestedAt, undefined);
      assert.equal(turn.providerTeardownAt, undefined);
    });

    for (const sameParent of [false, true]) {
      test(`Stop ${stage} failure does not cancel a newer ${sameParent ? 'child of the same parent' : 'parent'}`, async (t) => {
        const { home, stopped, tracker, broadcasts, stop } = await createStopFixture(t);
        const entered = Promise.withResolvers();
        const result = Promise.withResolvers();
        t.mock.method(
          home.turns,
          method,
          () => {
            entered.resolve();
            return result.promise;
          },
          { times: 1 },
        );

        const pending = stop(false);
        await entered.promise;
        const parentId = sameParent ? stopped.parentInvocationId : 'parent-replacement';
        tracker.complete(stopped.threadId, stopped.catId);
        const replacement = tracker.start(stopped.threadId, stopped.catId, stopped.userId, [stopped.catId], parentId);
        tracker.bindLifecycleActiveRun(
          {
            threadId: stopped.threadId,
            targetId: stopped.catId,
            invocationId: 'child-replacement',
            responseMessageId: 'reply-replacement',
            inputEntryIds: [],
            inputMessageIds: [],
            privateInputEntryIds: [],
            startedAt: 200,
          },
          parentId,
        );
        result.reject(new Error('injected Stop ledger failure after replacement'));

        const response = await pending;
        assert.equal(response.statusCode, 200, response.body);
        assert.deepEqual(response.json(), { ok: true, cancelled: false });
        assert.equal(replacement.signal.aborted, false);
        assert.deepEqual(broadcasts, []);
        assert.equal(home.turns.get(stopped.invocationId).userStopRequestedAt, undefined);
      });
    }
  }

  test('wakes each cat the restart cut off, once per thread, as a visible system input', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-older', { startedAt: 100 }));
    await home.turns.createRunning(running('opus-latest', { startedAt: 200 }));
    await home.turns.createRunning(running('codex-b', { threadId: 'thread-b', catId: 'codex', startedAt: 150 }));
    // Not cut off by this restart: stopped by a person before it, or a watcher with its own owner.
    await home.turns.createRunning(running('stopped', { threadId: 'thread-c', catId: 'gemini' }));
    await home.turns.transitionTerminal('stopped', { status: 'canceled', endedAt: 500, terminalReason: 'user_stop' });
    await home.turns.createRunning(running('watcher', { threadId: 'thread-d', executionKind: 'watcher' }));

    const result = await continueRestartInterruptedCats(home.deps, await restartInterrupt(home.turns));

    assert.deepEqual(
      result.delivered.map(({ threadId, catId, interruptedInvocationId }) => [
        threadId,
        catId,
        interruptedInvocationId,
      ]),
      [
        ['thread-a', 'opus', 'opus-latest'],
        ['thread-b', 'codex', 'codex-b'],
      ],
    );
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.failed, []);

    const [visible] = continuationMessages(home.messages, 'thread-a');
    assert.equal(continuationMessages(home.messages, 'thread-a').length, 1);
    assert.equal(visible.content, RESTART_CONTINUATION_CONTENT);
    assert.deepEqual(visible.from, { kind: 'system', service: RESTART_CONTINUATION_CONNECTOR });
    assert.equal(visible.source.meta.interruptedInvocationId, 'opus-latest');
    for (const thread of ['thread-c', 'thread-d']) assert.equal(continuationMessages(home.messages, thread).length, 0);

    const [entry] = home.queue.listPendingAcrossUsers('thread-a');
    assert.deepEqual(entry.targets, ['opus'], 'the Queue owes the wake to the interrupted cat');
    assert.ok(
      home.wakes.some((wake) => wake.entryId === entry.id && wake.targetCatId === 'opus'),
      'admission asks the Queue processor to run that cat',
    );
    assert.equal(entry.execution.ownerAuthProvenance, 'unknown', 'a retired authority is never revived');
    assert.equal(entry.execution.readOnlyToolPolicy, undefined);
  });

  test('a repeated startup pass does not send a second continuation', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-a'));
    const interrupted = await restartInterrupt(home.turns);

    await continueRestartInterruptedCats(home.deps, interrupted);
    const replay = await continueRestartInterruptedCats(home.deps, interrupted);

    assert.deepEqual(replay.delivered, []);
    assert.equal(continuationMessages(home.messages, 'thread-a').length, 1);
    assert.equal(home.queue.listPendingAcrossUsers('thread-a').length, 1);
  });

  test('the same continuation identity replays instead of admitting a second input', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-a'));
    const interrupted = await restartInterrupt(home.turns);
    const first = await continueRestartInterruptedCats(home.deps, interrupted);
    // The Queue may already have run the first continuation; the delivery key alone must hold.
    const replay = await continueRestartInterruptedCats({ ...home.deps, queue: emptyQueue() }, interrupted);

    assert.equal(replay.delivered[0].messageId, first.delivered[0].messageId);
    assert.equal(continuationMessages(home.messages, 'thread-a').length, 1);
  });

  test('a cat that already has input waiting in the Queue is left to that input', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-a'));
    const interrupted = await restartInterrupt(home.turns);
    await home.deliver({
      userId: 'user-1',
      threadId: 'thread-a',
      targetCatId: 'opus',
      content: 'You 在重启前追加的一句话',
      idempotencyKey: 'queued-before-restart',
    });

    const result = await continueRestartInterruptedCats(home.deps, interrupted);

    assert.deepEqual(result.delivered, []);
    assert.deepEqual(
      result.skipped.map(({ catId, reason }) => [catId, reason]),
      [['opus', 'queued_work']],
    );
    assert.equal(continuationMessages(home.messages, 'thread-a').length, 0);
  });

  test('a continuation that is cut off again is not woken into the same crash', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-first'));
    const first = await continueRestartInterruptedCats(home.deps, await restartInterrupt(home.turns));
    const continuationId = first.delivered[0].messageId;

    // The woken cat started its continuation turn, then the runtime went down again.
    await home.turns.createRunning(
      running('opus-continuation', { startedAt: 3_000, causal: { triggerMessageId: continuationId } }),
    );
    const response = await home.messages.append({
      userId: 'user-1',
      threadId: 'thread-a',
      from: { kind: 'agent', catId: 'opus' },
      content: '',
      mentions: [],
      origin: 'stream',
      timestamp: 3_000,
      idempotencyKey: lifecycleResponseIdempotencyKey('opus-continuation'),
      lifecycle: {
        kind: 'response',
        status: 'processing',
        invocationId: 'opus-continuation',
        orderKey: '3000:opus',
        targetId: 'opus',
        inputEntryIds: [],
        inputMessageIds: [continuationId],
        startedAt: 3_000,
      },
    });
    const reconciler = new TurnExecutionStartupReconciler({
      store: home.turns,
      now: () => 4_000,
      settleEndedTurnResponse: (turn) =>
        settleResponseFromDraft(
          { messageStore: home.messages, turnStore: home.turns },
          {
            userId: turn.userId,
            threadId: turn.threadId,
            invocationId: turn.invocationId,
            ...responseOutcomeForEndedTurn(turn),
          },
        ),
    });
    const again = await reconciler.reconcile({ processStartedAt: 3_500 });
    const result = await continueRestartInterruptedCats({ ...home.deps, queue: emptyQueue() }, again.invocationIds);

    assert.deepEqual(result.delivered, []);
    assert.deepEqual(
      result.skipped.map(({ interruptedInvocationId, reason }) => [interruptedInvocationId, reason]),
      [['opus-continuation', 'interrupted_again']],
    );
    assert.equal(continuationMessages(home.messages, 'thread-a').length, 1);
    const turn = await home.turns.get('opus-continuation');
    assert.equal(turn.status, 'interrupted');
    assert.equal(turn.causal.triggerMessageId, continuationId);
    const ended = await home.messages.getById(response.id);
    assert.equal(ended.lifecycle.invocationId, turn.invocationId);
    assert.equal(ended.lifecycle.status, 'interrupted');
    assert.equal(ended.lifecycle.reason, 'restart_shutdown_repeat');
    assert.equal(ended.content, '');
    assert.equal(home.messages.getByThreadIncludingQueued('thread-a', 50).length, 2);
    const later = await reconciler.reconcile({ processStartedAt: 4_500 });
    assert.deepEqual(later.invocationIds, []);
    assert.equal(later.settledResponseCount, 0);
    assert.deepEqual(await home.messages.getById(response.id), ended);
  });

  test('one failed delivery is logged and the other cats are still woken', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-a', { startedAt: 100 }));
    await home.turns.createRunning(running('codex-b', { threadId: 'thread-b', catId: 'codex', startedAt: 150 }));
    const interrupted = await restartInterrupt(home.turns);
    const deliver = async (opts) => {
      if (opts.threadId === 'thread-a') throw new Error('queue unavailable');
      return home.deliver(opts);
    };

    const result = await continueRestartInterruptedCats({ ...home.deps, deliver }, interrupted);

    assert.deepEqual(
      result.failed.map(({ catId, error }) => [catId, error]),
      [['opus', 'Error: queue unavailable']],
    );
    assert.deepEqual(
      result.delivered.map(({ catId }) => catId),
      ['codex'],
    );
    assert.equal(home.log.warn.mock.callCount(), 1);
  });

  test('an unreadable interrupted record costs only its own wake and never fails startup', async () => {
    const home = createHome();
    await home.turns.createRunning(running('opus-a', { startedAt: 100 }));
    await home.turns.createRunning(running('codex-b', { threadId: 'thread-b', catId: 'codex', startedAt: 150 }));
    const interrupted = await restartInterrupt(home.turns);
    const turns = {
      get: async (invocationId) => {
        if (invocationId === 'opus-a') throw new Error('redis read failed');
        return home.turns.get(invocationId);
      },
      hasMemberTurnStartedAfter: (query) => home.turns.hasMemberTurnStartedAfter(query),
    };

    const result = await continueRestartInterruptedCats({ ...home.deps, turns }, interrupted);

    assert.deepEqual(
      result.delivered.map(({ catId }) => catId),
      ['codex'],
    );
    assert.equal(home.log.warn.mock.callCount(), 1);
  });
});

function emptyQueue() {
  return { listPendingAcrossUsers: () => [], findProcessingByCat: () => null };
}
