import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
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
    targetThreadId: threadId,
  };
  async function handoff(targetCatId, requestStop = false) {
    const message = f.messages.append({
      from: { kind: 'agent', catId: 'codex' },
      userId,
      threadId,
      content: 'continue Task',
      mentions: [targetCatId],
      origin: 'callback',
      timestamp: Date.now(),
      extra: { taskHandoff: await f.handoffs.prepare({ ...input, targetCatId, stopPrevious: requestStop }) },
    });
    return message;
  }
  const original = await handoff('codex');
  f.turns.createRunning({ ...old, startedAt: 1, executionKind: 'ordinary', providerLifecycleTracked: true });
  await f.handoffs.start(original.id, old, old.parentInvocationId);
  assert.equal(f.turns.markProviderStarted(old.invocationId, 2), true);
  if (!live) f.turns.interruptRunningBefore(10, { endedAt: 10, terminalReason: 'process_restart' });
  async function enqueueTask(target) {
    const message = await handoff(target, stopPrevious);
    const q = await f.queue.enqueueExistingMessageDurable(f.messages, message.id, {
      from: message.from,
      userId,
      threadId,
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
      async *routeExecution(_userId, _prompt, _threadId, sourceId, targets, _intent, options) {
        const [catId] = targets;
        const invocationId = 'test-child-' + sourceId;
        const startedAt = Date.now();
        starts.push({ sourceId, catId });
        if ((await f.messages.getById(sourceId))?.extra?.taskHandoff) {
          f.turns.createRunning({
            userId,
            threadId,
            catId,
            invocationId,
            parentInvocationId: options.parentInvocationId,
            startedAt,
            executionKind: 'ordinary',
            providerLifecycleTracked: true,
          });
          await f.handoffs.start(sourceId, { userId, threadId, catId, invocationId }, options.parentInvocationId);
        }
        await options.onLifecycleInvocationStarted({
          userId,
          threadId,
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
