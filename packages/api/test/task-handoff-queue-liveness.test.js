import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { queueRoutes } from '../dist/routes/queue.js';
import { taskNativeCallbackFixture } from './helpers/task-native-callback-fixture.js';

const userId = 'native-user';

async function setup(t, { live = false, stopPrevious = false, enqueue = true } = {}) {
  const f = await taskNativeCallbackFixture(t);
  const threadId = f.home.id;
  const old = {
    invocationId: 'previous-child',
    parentInvocationId: 'previous-parent',
    catId: 'codex',
    threadId,
    userId,
  };
  const input = {
    taskId: f.task.id,
    expectedOwnerRevision: 0,
    actor: { ...old, invocationId: 'issuer' },
  };
  async function handoff(targetCatId, requestStop = false, targetThreadId = threadId) {
    const message = f.messages.append({
      from: { kind: 'agent', catId: 'codex' },
      userId,
      threadId: targetThreadId,
      content: 'continue Task',
      mentions: [targetCatId],
      origin: 'callback',
      timestamp: Date.now(),
      extra: {
        taskHandoff: await f.handoffs.prepare({ ...input, targetThreadId, targetCatId, stopPrevious: requestStop }),
      },
    });
    return message;
  }
  const original = await handoff('codex');
  f.turns.createRunning({ ...old, startedAt: 1, executionKind: 'ordinary', providerLifecycleTracked: true });
  await f.handoffs.start(original.id, old, old.parentInvocationId);
  assert.equal(f.turns.markProviderStarted(old.invocationId, 2), true);
  if (!live) f.turns.interruptRunningBefore(10, { endedAt: 10, terminalReason: 'process_restart' });
  async function enqueueTask(target, targetThreadId = threadId) {
    const message = await handoff(target, stopPrevious, targetThreadId);
    const q = await f.queue.enqueueExistingMessageDurable(f.messages, message.id, {
      from: message.from,
      userId,
      threadId: message.threadId,
      kind: 'message_wake',
      ownerAuthProvenance: 'strict',
      content: message.content,
      messageId: message.id,
      sourceId: message.id,
      sourceCategory: 'a2a',
      targetCats: [target],
      intent: 'execute',
      autoExecute: true,
      a2aTriggerMessageId: message.id,
    });
    assert.equal(q.outcome, 'enqueued');
    return q.entry;
  }
  async function enqueueInput(target, replyTo, authorIntent) {
    const from = { kind: 'user', userId };
    const q = await f.queue.send(
      f.messages,
      {
        from,
        threadId,
        userId,
        content: 'inspect queue state',
        mentions: [target],
        timestamp: Date.now(),
        deliveryStatus: 'queued',
        extra: { routingTargetSource: 'explicit' },
        ...(replyTo ? { replyTo } : {}),
      },
      {
        from,
        userId,
        threadId,
        kind: 'conversation_input',
        ownerAuthProvenance: 'strict',
        content: 'inspect queue state',
        targetCats: [target],
        intent: 'execute',
        autoExecute: false,
        ...(authorIntent ? { authorIntentByCatId: { [target]: authorIntent } } : {}),
      },
    );
    assert.equal(q.outcome, 'enqueued');
    return q.entry;
  }
  const starts = [];
  const errors = [];
  const tracker = new InvocationTracker();
  const processor = new QueueProcessor({
    queue: f.queue,
    messageStore: f.messages,
    turnExecutionStore: f.turns,
    taskStore: f.tasks,
    ordinaryTaskHandoffs: f.handoffs,
    invocationRecordStore: f.invocationRecords,
    invocationTracker: tracker,
    router: {
      async resolveExplicitTargets(targets) {
        return [...targets];
      },
      async resolveConversationTargetsAtAdmission(targets) {
        return [...targets];
      },
      async ackCollectedCursors() {},
      async *routeExecution(_userId, _prompt, targetThreadId, sourceId, targets, _intent, options) {
        const [catId] = targets;
        const invocationId = 'test-child-' + sourceId;
        const startedAt = Date.now();
        starts.push({ sourceId, catId });
        if ((await f.messages.getById(sourceId))?.extra?.taskHandoff) {
          f.turns.createRunning({
            userId,
            threadId: targetThreadId,
            catId,
            invocationId,
            parentInvocationId: options.parentInvocationId,
            startedAt,
            executionKind: 'ordinary',
            providerLifecycleTracked: true,
          });
          await f.handoffs.start(
            sourceId,
            { userId, threadId: targetThreadId, catId, invocationId },
            options.parentInvocationId,
          );
        }
        await options.onLifecycleInvocationStarted({
          userId,
          threadId: targetThreadId,
          catId,
          invocationId,
          parentInvocationId: options.parentInvocationId,
          startedAt,
        });
        yield { type: 'done', catId, isFinal: true, timestamp: Date.now() };
      },
    },
    socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
    log: {
      info() {},
      warn() {},
      error(fields, line) {
        errors.push({ line, error: fields.err?.message });
      },
    },
  });
  const head = enqueue ? await enqueueTask('opus') : null;
  const readHead = () => f.queue.getEntrySnapshot(threadId, userId, head.id);
  const assertWaiting = () => {
    const now = readHead();
    assert.equal(now.status, 'queued');
    assert.deepEqual(
      [now.id, now.enqueuedAt, now.position, now.targets],
      [head.id, head.enqueuedAt, head.position, head.targets],
    );
    const current = f.tasks.get(f.task.id);
    assert.equal(current.ownerCatId, 'codex');
    assert.equal(current.ownerRevision, 0);
    assert.equal(current.executionRef.invocationId, old.invocationId);
    assert.equal(f.turns.get(old.invocationId).providerTeardownAt, undefined);
  };
  return {
    ...f,
    threadId,
    old,
    head,
    starts,
    errors,
    processor,
    tracker,
    handoff,
    readHead,
    assertWaiting,
    enqueueInput,
    enqueueTask,
  };
}

async function until(test, description) {
  const end = Date.now() + 1800;
  while (!test()) {
    assert.ok(Date.now() < end, description);
    await delay(10);
  }
}

test('a release targets only live same-user threads of this Task, once per thread', async (t) => {
  const f = await setup(t, { live: true, enqueue: false });
  const foreign = f.threads.create('foreign', 'Other user', process.cwd());
  const wakes = [];
  f.handoffs.deps.onExecutionReleased = (id) => {
    wakes.push(id);
  };
  f.handoffs.deps.delegates.getForTask = async (id, home, owner, user) => {
    assert.deepEqual([id, home, owner, user], [f.task.id, f.home.id, 'codex', userId]);
    return [
      { catId: 'sonnet', threadId: f.child.id, evidenceRef: 'first' },
      { catId: 'opus', threadId: f.child.id, evidenceRef: 'second' },
      { catId: 'sonnet', threadId: foreign.id, evidenceRef: 'foreign' },
      { catId: 'opus', threadId: 'missing', evidenceRef: 'gone' },
    ];
  };
  f.turns.transitionTerminal(f.old.invocationId, { status: 'succeeded', endedAt: 3, providerTeardownAt: 3 });
  await f.handoffs.finishInvocation(f.old);
  assert.deepEqual(wakes.sort(), [f.home.id, f.child.id].sort());
});

for (const failure of ['delegate lookup', 'child read']) {
  test(`a failed ${failure} cannot strand another Task of the same writer`, async (t) => {
    const f = await setup(t, { live: true, enqueue: false });
    const ref = f.tasks.get(f.task.id).executionRef;
    const other = f.tasks.create({
      threadId: f.home.id,
      title: 'Also created by this writer',
      createdBy: ref.catId,
      ownerCatId: ref.catId,
      userId,
      sourceMessageId: ref.sourceMessageId,
      initialExecutionRef: ref,
    });
    const wakes = [];
    f.handoffs.deps.onExecutionReleased = (id) => {
      wakes.push(id);
    };
    f.handoffs.deps.delegates.getForTask = async (id) => {
      if (id === other.id) return [{ catId: 'sonnet', threadId: f.child.id, evidenceRef: 'other' }];
      if (failure === 'delegate lookup') throw new Error('delegate lookup failed');
      return [{ catId: 'sonnet', threadId: 'unreadable', evidenceRef: 'first' }];
    };
    f.handoffs.deps.threads = {
      get(id) {
        if (id === 'unreadable') throw new Error('child read failed');
        return f.threads.get(id);
      },
    };
    f.turns.transitionTerminal(f.old.invocationId, { status: 'succeeded', endedAt: 3, providerTeardownAt: 3 });
    await f.handoffs.finishInvocation(f.old);
    assert.equal(f.tasks.get(f.task.id).executionRef, null);
    assert.equal(f.tasks.get(other.id).executionRef, null);
    assert.deepEqual(wakes.sort(), [f.home.id, f.home.id, f.child.id].sort());
  });
}

test('releasing the home writer starts the waiting approved child without another queue event', async (t) => {
  const f = await setup(t, { live: true, enqueue: false });
  const entry = await f.enqueueTask('sonnet', f.child.id);
  const wakes = [];
  f.handoffs.deps.onExecutionReleased = (threadId) => {
    wakes.push(threadId);
    return f.processor.requestDrain(threadId);
  };

  assert.equal(await f.processor.progressOwnedCarrier(entry, 'sonnet'), 'owned_deferred_busy');
  await f.handoffs.finish(f.task.id, f.old.invocationId);
  assert.deepEqual(wakes, []);
  assert.deepEqual(f.starts, []);
  assert.equal(f.queue.getEntrySnapshot(f.child.id, userId, entry.id).status, 'queued');

  f.turns.transitionTerminal(f.old.invocationId, { status: 'succeeded', endedAt: 3, providerTeardownAt: 3 });
  await f.handoffs.finish(f.task.id, f.old.invocationId);
  assert.deepEqual(wakes.sort(), [f.home.id, f.child.id].sort());
  await until(() => f.tasks.get(f.task.id).executionRef?.threadId === f.child.id, 'child writer did not start');
  const writer = f.tasks.get(f.task.id).executionRef;
  assert.equal(writer.sourceMessageId, entry.payload.messageId);
  assert.equal(f.turns.get(writer.invocationId).status, 'running');
  await f.handoffs.finish(f.task.id, f.old.invocationId);
  assert.equal(wakes.length, 2);
  assert.deepEqual(f.starts, [{ sourceId: entry.payload.messageId, catId: 'sonnet' }]);
  assert.deepEqual(f.errors, []);
});

for (const [name, authorIntent] of [
  ['ordinary next work', undefined],
  ['guidance already fell back', { requested: 'continue_current', fallbackAt: 12, fallbackReason: 'no_active_parent' }],
]) {
  test('teardown waiting preserves the Task head and starts its independent next source once: ' + name, async (t) => {
    const f = await setup(t);
    const next = await f.enqueueInput('gemini', undefined, authorIntent);
    await f.processor.requestDrain(f.threadId);
    await until(() => f.starts.length === 1, 'independent next source did not start');
    assert.deepEqual(f.starts, [{ sourceId: next.payload.messageId, catId: 'gemini' }]);
    f.assertWaiting();

    // Use the canonical store write to represent an independently verified teardown.
    f.turns.recordProviderTeardown(f.old.invocationId, 20);
    await f.processor.requestDrain(f.threadId);
    await until(() => f.starts.length === 2, 'formal handoff did not start after teardown');
    assert.deepEqual(f.starts[1], { sourceId: f.head.payload.messageId, catId: 'opus' });
    assert.equal(f.tasks.get(f.task.id).ownerCatId, 'opus');
    assert.equal(f.tasks.get(f.task.id).ownerRevision, 1);
    await f.processor.requestDrain(f.threadId);
    assert.equal(f.starts.length, 2);
    const oldTurn = f.turns.get(f.old.invocationId);
    assert.deepEqual([oldTurn.status, oldTurn.terminalReason, oldTurn.endedAt], ['interrupted', 'process_restart', 10]);
    assert.deepEqual(f.errors, []);
  });
}

for (const [name, blocked] of [
  ['handoff target', (f) => f.enqueueInput('opus')],
  ['previous writer target', (f) => f.enqueueInput('codex')],
  ['same Task', (f) => f.enqueueTask('gemini')],
  [
    'current-turn guidance',
    (f) =>
      f.enqueueInput('gemini', undefined, {
        requested: 'continue_current',
        boundParentInvocationId: 'other-active-parent',
      }),
  ],
  ['shared reply source', (f) => f.enqueueInput('gemini', f.head.payload.messageId)],
]) {
  test('teardown waiting keeps a following source with ' + name + ' queued', async (t) => {
    const f = await setup(t);
    const next = await blocked(f);
    const after = await f.enqueueInput('kimi');
    await f.processor.requestDrain(f.threadId);
    await f.processor.requestDrain(f.threadId);
    f.assertWaiting();
    assert.equal(f.queue.getEntrySnapshot(f.threadId, userId, next.id).status, 'queued');
    assert.equal(f.queue.getEntrySnapshot(f.threadId, userId, after.id).status, 'queued');
    assert.deepEqual(f.starts, []);
  });
}

test('first processing of an old handoff stops its exact predecessor and starts one successor', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await setup(t, { live: true, stopPrevious: true });
  const oldExecution = f.tasks.get(f.task.id).executionRef;
  const stopExecution = t.mock.fn(async (ref, owner) => {
    assert.deepEqual(ref, oldExecution);
    assert.equal(owner, userId);
    f.turns.transitionTerminal(ref.invocationId, {
      status: 'canceled',
      endedAt: Date.now(),
      terminalReason: 'user_cancel',
      providerTeardownAt: Date.now(),
    });
    return true;
  });
  f.handoffs.deps.stopExecution = stopExecution;

  t.mock.timers.setTime(f.head.enqueuedAt + 121_000);
  await f.processor.requestDrain(f.threadId);
  assert.equal(stopExecution.mock.callCount(), 1);
  await until(() => f.starts.length === 1, 'the successor did not start after exact teardown');
  await f.processor.requestDrain(f.threadId);
  assert.equal(stopExecution.mock.callCount(), 1);
  assert.deepEqual(f.starts, [{ sourceId: f.head.payload.messageId, catId: 'opus' }]);
  assert.equal(f.tasks.get(f.task.id).ownerRevision, 1);
  assert.equal(f.turns.get(oldExecution.invocationId).terminalReason, 'user_cancel');
  assert.deepEqual(f.errors, []);
});

for (const receipt of ['handoff source', 'legacy Queue ledger']) {
  test(`callback replay and the Queue reuse the accepted Stop from the ${receipt}`, async (t) => {
    const f = await setup(t, { live: true, enqueue: false });
    const predecessor = f.tasks.get(f.task.id).executionRef;
    const stopExecution = t.mock.fn(async () => true);
    f.handoffs.deps.stopExecution = stopExecution;
    const request = { targetCats: ['opus'], action: { ...f.action, stopPreviousExecution: true } };
    const first = await f.send(request);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(stopExecution.mock.callCount(), 1);
    assert.deepEqual(stopExecution.mock.calls[0].arguments, [predecessor, userId]);
    assert.deepEqual(f.starts, []);
    const { messageId } = first.json();
    const admitted = await f.queue.getDurableEntriesForMessages(f.threadId, [messageId]);
    assert.equal(admitted.get(messageId)?.length, 1);

    if (receipt === 'legacy Queue ledger') {
      await f.messages.updateExtra(messageId, { taskHandoffStopAcceptedAt: undefined });
      const [entry] = admitted.get(messageId);
      const claim = await f.queue.markProcessingDurable(f.threadId, userId, {
        entryId: entry.id,
        targetCats: ['opus'],
      });
      assert.ok(claim?.claimId);
      const claimed = await f.queue.getDurableEntry(f.threadId, entry.id);
      const acceptedAt = Date.now();
      claimed.delivery.taskHandoffStopAcceptedAt = acceptedAt;
      const recorded = await f.queue.ledgerStore.commit(
        f.threadId,
        entry.id,
        claim.claimId,
        'claimed',
        acceptedAt,
        claimed,
      );
      assert.equal(recorded.outcome, 'updated');
      assert.equal(await f.queue.restoreClaimedEntries(f.threadId, [entry.id]), true);
    }

    const retried = await f.send(request);
    assert.equal(retried.statusCode, 200, retried.body);
    assert.equal(retried.json().messageId, messageId);
    assert.equal(stopExecution.mock.callCount(), 1, 'callback replay must reuse the accepted Stop');
    await f.queue.hydrateFromLedger(f.messages);
    await f.processor.requestDrain(f.threadId);
    assert.deepEqual(f.starts, []);
    assert.equal(stopExecution.mock.callCount(), 1);

    f.turns.transitionTerminal(predecessor.invocationId, {
      status: 'canceled',
      endedAt: Date.now(),
      terminalReason: 'user_cancel',
      providerTeardownAt: Date.now(),
    });
    await f.processor.requestDrain(f.threadId);
    await until(() => f.starts.length === 1, 'the successor did not start after exact teardown');
    await f.processor.requestDrain(f.threadId);
    assert.deepEqual(f.starts, [{ sourceId: messageId, catId: 'opus' }]);
    assert.equal(stopExecution.mock.callCount(), 1);
  });
}

test('an old handoff does not stop a replacement execution under the same task owner revision', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await setup(t, { live: true, stopPrevious: true });
  const predecessor = f.tasks.get(f.task.id).executionRef;
  f.turns.transitionTerminal(predecessor.invocationId, { status: 'succeeded', endedAt: 3, providerTeardownAt: 3 });
  await f.handoffs.finish(f.task.id, predecessor.invocationId);
  const replacement = { ...f.old, invocationId: 'replacement-child', parentInvocationId: 'replacement-parent' };
  f.turns.createRunning({ ...replacement, startedAt: Date.now(), executionKind: 'ordinary' });
  await f.handoffs.start(predecessor.sourceMessageId, replacement, replacement.parentInvocationId);
  const stopExecution = t.mock.fn(async () => true);
  f.handoffs.deps.stopExecution = stopExecution;
  assert.equal(f.tasks.get(f.task.id).ownerRevision, 0);

  t.mock.timers.setTime(f.head.enqueuedAt + 121_000);
  await f.processor.requestDrain(f.threadId);
  assert.equal(stopExecution.mock.callCount(), 0);
  assert.equal(f.turns.get(replacement.invocationId).status, 'running');
  assert.equal(f.tasks.get(f.task.id).executionRef.invocationId, replacement.invocationId);
  assert.equal(f.readHead()?.status, 'queued');
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.errors, []);
});

test('a rejected Stop stays retryable and a different child under the same parent stays live', async (t) => {
  const f = await setup(t, { live: true, stopPrevious: true });
  const cancelExact = t.mock.fn(() => ({ cancelled: true }));
  const projected = { catId: f.old.catId, activeRun: { invocationId: 'other-child' } };
  f.handoffs.deps.tracker = { getActiveSlots: () => [projected], cancelExact };
  const stopExecution = t.mock.fn(async () => false);
  f.handoffs.deps.stopExecution = stopExecution;

  await f.processor.requestDrain(f.threadId);
  assert.equal(cancelExact.mock.callCount(), 0);
  assert.equal(stopExecution.mock.callCount(), 1);
  const sourceId = f.head.payload.messageId;
  assert.equal((await f.messages.getById(sourceId))?.extra?.taskHandoffStopAcceptedAt, undefined);
  f.assertWaiting();

  projected.activeRun.invocationId = f.old.invocationId;
  await f.processor.requestDrain(f.threadId);
  assert.deepEqual(cancelExact.mock.calls[0]?.arguments, [
    f.threadId,
    f.old.catId,
    f.old.parentInvocationId,
    userId,
    'task_handoff',
  ]);
  assert.equal(typeof (await f.messages.getById(sourceId))?.extra?.taskHandoffStopAcceptedAt, 'number');
  await f.queue.hydrateFromLedger(f.messages);
  await f.processor.requestDrain(f.threadId);
  assert.equal(cancelExact.mock.callCount(), 1);
  assert.equal(stopExecution.mock.callCount(), 1);
  f.assertWaiting();
  assert.deepEqual(f.starts, []);
});

test(
  'bounded handoff wait stops automatic provider probes and consumes a later exact receipt once',
  { timeout: 8000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await setup(t);
    let probed = 0;
    f.handoffs.deps.providerIsStopped = async () => {
      probed++;
      return false;
    };
    await f.processor.requestDrain(f.threadId);
    assert.equal(probed, 1);
    t.mock.timers.setTime(f.head.enqueuedAt + 120_001);
    await f.processor.requestDrain(f.threadId);
    await f.processor.requestDrain(f.threadId);
    assert.equal(probed, 1, 'automatic provider probing must end at the original deadline');
    f.assertWaiting();
    assert.deepEqual(f.starts, []);

    f.turns.recordProviderTeardown(f.old.invocationId, 20);
    await f.processor.requestDrain(f.threadId);
    await until(() => f.starts.length === 1, 'the exact late receipt did not wake the original handoff');
    await f.processor.requestDrain(f.threadId);
    assert.deepEqual(f.starts, [{ sourceId: f.head.payload.messageId, catId: 'opus' }]);
    assert.equal(f.tasks.get(f.task.id).ownerRevision, 1);
  },
);

async function queueApi(t, f) {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(queueRoutes, {
    threadStore: f.threads,
    invocationQueue: f.queue,
    queueProcessor: f.processor,
    invocationTracker: f.tracker,
    socketManager: { emitToUser() {}, broadcastAgentMessage() {} },
    messageStore: f.messages,
    ordinaryTaskHandoffs: f.handoffs,
  });
  return app;
}

test(
  'an expired hold reports the current owner and its exact withdrawal preserves the live Task and source',
  { timeout: 8000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await setup(t);
    const app = await queueApi(t, f);
    const url = '/api/threads/' + f.threadId + '/queue';
    const headers = { 'x-cat-cafe-user': userId };
    const oldTask = f.tasks.get(f.task.id);
    const oldTurn = f.turns.get(f.old.invocationId);
    const source = f.messages.getById(f.head.payload.messageId);
    const before = await app.inject({ url, headers });
    assert.equal(before.statusCode, 200, before.body);
    assert.equal(before.json().queue[0].taskHandoffWait?.phase, 'waiting');
    t.mock.timers.setTime(f.head.enqueuedAt + 120_001);
    const after = await app.inject({ url, headers });
    assert.equal(after.statusCode, 200, after.body);
    assert.deepEqual(after.json().queue[0].taskHandoffWait, {
      phase: 'blocked',
      reason: 'exit_unconfirmed',
      ownerCatId: 'codex',
      deadlineAt: f.head.enqueuedAt + 120_000,
    });
    const remove = (target, owner = userId) =>
      app.inject({
        method: 'DELETE',
        url:
          url +
          '/' +
          encodeURIComponent(f.head.id) +
          '?expectedSourceMessageId=' +
          encodeURIComponent(source.id) +
          '&expectedTargetCatId=' +
          target,
        headers: { 'x-cat-cafe-user': owner },
      });
    assert.equal((await remove('codex')).statusCode, 409);
    assert.equal((await remove('opus', 'another-user')).statusCode, 403);
    assert.equal((await remove('opus')).statusCode, 200);
    assert.equal((await remove('opus')).statusCode, 404);
    assert.equal(f.readHead(), null);
    assert.equal(f.messages.getById(source.id).content, source.content);
    const withdrawn = f.messages.getById(source.id)?.extra?.taskHandoffWithdrawn;
    assert.equal(withdrawn?.sourceMessageId, source.id);
    assert.equal(withdrawn?.taskId, f.task.id);
    assert.equal(withdrawn?.targetCatId, 'opus');
    assert.equal(withdrawn?.operatorUserId, userId);
    assert.deepEqual(await f.handoffs.apply(source.id), { kind: 'refused', reason: 'task_handoff_withdrawn' });
    assert.deepEqual(f.tasks.get(f.task.id), oldTask);
    assert.deepEqual(f.turns.get(f.old.invocationId), oldTurn);
    await f.processor.requestDrain(f.threadId);
    assert.deepEqual(f.starts, []);
  },
);

test(
  'repeated recovery checks do not start a still-live Task, then one exact proof admits the same source',
  { timeout: 8000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await setup(t, { live: true });
    const app = await queueApi(t, f);
    t.mock.timers.setTime(f.head.enqueuedAt + 120_001);
    await f.queue.hydrateFromLedger(f.messages);
    const headers = { 'x-cat-cafe-user': userId };
    const base = '/api/threads/' + f.threadId + '/queue';
    const raw = (await app.inject({ url: base, headers })).json().queue[0];
    assert.equal(raw.taskHandoffWait.reason, 'execution_active');
    assert.equal(raw.taskHandoffWait.phase, 'blocked');
    assert.equal(raw.taskHandoffWait.deadlineAt, f.head.enqueuedAt + 120_000);
    let hasExitProof = false;
    f.handoffs.deps.providerIsStopped = async (ref, user) => {
      assert.equal(ref.invocationId, f.old.invocationId);
      assert.equal(ref.parentInvocationId, f.old.parentInvocationId);
      assert.equal(user, userId);
      return hasExitProof;
    };
    const check = (targetCatId = 'opus') =>
      app.inject({
        method: 'POST',
        url: base + '/' + encodeURIComponent(f.head.id) + '/continue',
        headers,
        payload: { targetCatId },
      });
    assert.equal((await check('codex')).json().code, 'ENTRY_SCOPE_CHANGED');
    assert.equal((await check()).json().code, 'TASK_HANDOFF_EXIT_UNCONFIRMED');
    assert.equal((await check()).json().code, 'TASK_HANDOFF_EXIT_UNCONFIRMED');
    assert.equal(f.turns.get(f.old.invocationId).status, 'running');
    assert.equal(f.turns.get(f.old.invocationId).providerTeardownAt, undefined);
    assert.equal(f.tasks.get(f.task.id).ownerRevision, 0);
    assert.deepEqual(f.starts, []);

    hasExitProof = true;
    assert.equal((await check()).statusCode, 200);
    await until(() => f.starts.length === 1, 'verified recheck did not drain the original source');
    await check();
    await f.processor.requestDrain(f.threadId);
    assert.deepEqual(f.starts, [{ sourceId: f.head.payload.messageId, catId: 'opus' }]);
    assert.equal(f.tasks.get(f.task.id).ownerRevision, 1);
  },
);

test(
  "a refused Task handoff retires its head and completes the same member's next request in one drain",
  { timeout: 15000 },
  async (t) => {
    const f = await setup(t);
    const replacement = await f.handoff('gemini');
    f.turns.recordProviderTeardown(f.old.invocationId, 20);
    const reassigned = await f.handoffs.apply(replacement.id);
    assert.equal(reassigned.kind, 'applied');
    assert.equal(reassigned.task.ownerRevision, 1);

    const next = await f.enqueueInput('opus');
    const apply = t.mock.method(f.handoffs, 'apply');
    await f.processor.requestDrain(f.threadId);

    assert.equal(apply.mock.callCount(), 1);
    const [call] = apply.mock.calls;
    assert.deepEqual(call.arguments, [f.head.payload.messageId, undefined, f.head.enqueuedAt]);
    assert.deepEqual(await call.result, { kind: 'refused', reason: 'task_assignment_changed' });
    assert.equal(await f.queue.getDurableEntry(f.threadId, f.head.id), null);
    assert.notEqual(
      (await f.queue.getDurableEntry(f.threadId, next.id))?.status,
      'queued',
      'the same drain claims the successor',
    );

    while (f.processor.isThreadBusy(f.threadId)) await delay(5, undefined, { signal: t.signal });
    assert.deepEqual(f.starts, [{ sourceId: next.payload.messageId, catId: 'opus' }]);
    const terminal = f.invocationRecords.listLatestTerminalByThreadIds([f.threadId], userId).get(f.threadId);
    assert.equal(terminal?.userMessageId, next.payload.messageId);
    assert.equal(terminal.status, 'succeeded');
    assert.equal(await f.queue.getDurableEntry(f.threadId, next.id), null);
    assert.deepEqual(f.errors, []);
  },
);
