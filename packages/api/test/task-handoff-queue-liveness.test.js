import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { InvocationTracker } from '../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { taskNativeCallbackFixture } from './helpers/task-native-callback-fixture.js';

const userId = 'native-user';

async function setup(t) {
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
  async function handoff(targetCatId) {
    const message = f.messages.append({
      from: { kind: 'agent', catId: 'codex' },
      userId,
      threadId,
      content: 'continue Task',
      mentions: [targetCatId],
      origin: 'callback',
      timestamp: Date.now(),
      extra: { taskHandoff: await f.handoffs.prepare({ ...input, targetCatId }) },
    });
    return message;
  }
  const original = await handoff('codex');
  f.turns.createRunning({ ...old, startedAt: 1, executionKind: 'ordinary', providerLifecycleTracked: true });
  await f.handoffs.start(original.id, old, old.parentInvocationId);
  assert.equal(f.turns.markProviderStarted(old.invocationId, 2), true);
  f.turns.interruptRunningBefore(10, { endedAt: 10, terminalReason: 'process_restart' });
  async function enqueueTask(target) {
    const message = await handoff(target);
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
  const processor = new QueueProcessor({
    queue: f.queue,
    messageStore: f.messages,
    turnExecutionStore: f.turns,
    taskStore: f.tasks,
    ordinaryTaskHandoffs: f.handoffs,
    invocationRecordStore: f.invocationRecords,
    invocationTracker: new InvocationTracker(),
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
  const head = await enqueueTask('opus');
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
    assert.deepEqual(call.arguments, [f.head.payload.messageId]);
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
