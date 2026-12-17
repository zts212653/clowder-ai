import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ordinaryTaskExpectation } from '../dist/domains/cats/services/stores/ports/OrdinaryTaskMutation.js';
import { hydrateTask, serializeTask } from '../dist/domains/cats/services/stores/redis/RedisTaskCodec.js';
import {
  DECLARED_ISOLATION,
  mountRecoveryApp,
  seedInterruptedHandoff,
} from './helpers/task-manual-recovery-fixture.js';

/** Fill the owner's user-origin Queue to MAX_QUEUE_DEPTH so the next admission is refused. */
async function fillQueueToDepth(f, userId, threadId, depth = 5) {
  for (let index = 0; index < depth; index += 1) {
    const filler = f.messages.append({
      from: { kind: 'user', userId },
      userId,
      threadId,
      content: `queued work ${index}`,
      mentions: ['opus'],
      timestamp: Date.now(),
    });
    const admitted = await f.queue.enqueueExistingMessageDurable(f.messages, filler.id, {
      from: { kind: 'user', userId },
      threadId,
      userId,
      kind: 'message_wake',
      content: filler.content,
      messageId: filler.id,
      sourceId: filler.id,
      sourceCategory: 'a2a',
      targetCats: ['opus'],
      ownerAuthProvenance: 'unknown',
      intent: 'execute',
      autoExecute: true,
    });
    assert.equal(admitted.outcome, 'enqueued', `queue filler ${index} must fit under MAX_QUEUE_DEPTH`);
  }
}

test('an owner recovers the same Task after restart without losing history or running the successor twice', async (t) => {
  const { f, userId, threadId, headers, original, previous, task, actor, oldExecution, executionRef } =
    await seedInterruptedHandoff(t);
  const { app, processor, starts, bindings, post } = await mountRecoveryApp(t, f, task.id);

  const url = `/api/tasks/${task.id}`;
  const payload = {
    expectedOwnerRevision: 0,
    executionRef,
    targetCatId: 'opus',
    clientMessageId: 'design-recovery-1',
    reason: 'Original provider exit could not be confirmed after the desktop restarted',
    isolation: DECLARED_ISOLATION,
  };
  const history = async () => {
    const response = await app.inject({ url: '/api/messages', query: { threadId }, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().messages;
  };
  const first = await post(payload);
  assert.equal(first.statusCode, 200, first.body);
  const { sourceMessageId, task: recovered } = first.json();
  assert.ok(sourceMessageId);
  assert.equal(recovered.id, task.id);
  assert.equal(recovered.ownerRevision, 1);
  assert.equal(recovered.ownerCatId, 'opus');

  await t.test('the same Task, original messages and old terminal remain readable', async () => {
    const detail = await app.inject({ url, headers });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().sourceMessageId, original.id);
    assert.equal(detail.json().threadId, threadId);
    const rows = await history();
    for (const source of [original, previous]) {
      assert.equal(rows.find((row) => row.id === source.id)?.content, source.content);
    }
    const audit = f.messages.getById(sourceMessageId)?.extra?.taskManualRecovery;
    assert.deepEqual(audit.oldExecutionRef, executionRef);
    assert.equal(audit.taskId, task.id);
    assert.equal(audit.operatorUserId, userId);
    assert.equal(audit.reason, payload.reason);
    assert.deepEqual(audit.isolation, payload.isolation);
    assert.deepEqual(f.turns.get(actor.invocationId), oldExecution);
  });

  const replay = await post(payload);
  await t.test('the original and repeated request start exactly one successor', async () => {
    await processor.requestDrain(threadId);
    assert.deepEqual(starts, [{ sourceId: sourceMessageId, catId: 'opus', threadId }]);
    assert.equal(f.tasks.get(task.id).ownerRevision, 1);
    const audits = f.messages.getByThread(threadId, 100, userId).filter((row) => row.extra?.taskManualRecovery);
    assert.deepEqual(
      audits.map((row) => row.id),
      [sourceMessageId],
    );
  });
  await t.test('a repeated request acknowledges the original accepted recovery receipt', () => {
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().sourceMessageId, sourceMessageId);
    assert.equal(replay.json().task.id, task.id);
  });
  await t.test('the queued successor binds its running child to the original Task', () => {
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].taskId, task.id);
    assert.equal(bindings[0].executionRef.invocationId, `successor-child:${sourceMessageId}`);
    assert.equal(bindings[0].executionRef.sourceMessageId, sourceMessageId);
  });
  await t.test('the original receipt remains acknowledged after the bound successor finishes', async () => {
    const { invocationId } = bindings[0].executionRef;
    await f.turns.recordProviderTeardown(invocationId, Date.now());
    await f.turns.transitionTerminal(invocationId, { status: 'succeeded', endedAt: Date.now() });
    await f.handoffs.finish(task.id, invocationId);
    assert.equal(f.tasks.get(task.id).executionRef, null);
    assert.equal(hydrateTask(serializeTask(f.tasks.get(task.id))).lastReleasedExecutionSourceId, sourceMessageId);
    const finishedRetry = await post(payload);
    assert.equal(finishedRetry.statusCode, 200, finishedRetry.body);
    assert.equal(finishedRetry.json().sourceMessageId, sourceMessageId);
    assert.equal(finishedRetry.json().queue, 'replayed');
    assert.equal(starts.length, 1);
  });
});

test('a full Queue refuses the recovery, then the identical request starts one successor once capacity frees', async (t) => {
  const { f, userId, threadId, task, executionRef } = await seedInterruptedHandoff(t);
  const { processor, starts, bindings, post } = await mountRecoveryApp(t, f, task.id);
  const payload = {
    expectedOwnerRevision: 0,
    executionRef,
    targetCatId: 'opus',
    clientMessageId: 'design-recovery-full',
    reason: 'Original provider exit could not be confirmed after the desktop restarted',
    isolation: DECLARED_ISOLATION,
  };
  await fillQueueToDepth(f, userId, threadId);

  const blocked = await post(payload);
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.equal(blocked.json().code, 'QUEUE_FULL');
  const moved = f.tasks.get(task.id);
  assert.equal(moved.ownerCatId, 'opus', 'the Task move is already durable and must not be reported as success');
  assert.equal(moved.ownerRevision, 1);
  assert.deepEqual(starts, [], 'a recovery without a Queue row must not start anything yet');
  assert.deepEqual(bindings, []);

  await processor.requestDrain(threadId);
  const retried = await post(payload);
  assert.equal(retried.statusCode, 200, retried.body);
  const { sourceMessageId } = retried.json();
  assert.equal(f.tasks.get(task.id).ownerRevision, 1, 'retry must acknowledge the same recovery, not move again');
  await processor.requestDrain(threadId);
  assert.deepEqual(
    starts.filter((row) => row.sourceId === sourceMessageId),
    [{ sourceId: sourceMessageId, catId: 'opus', threadId }],
    'released capacity must let the same accepted recovery start exactly one successor',
  );
  assert.equal(bindings.filter((row) => row.sourceId === sourceMessageId).length, 1);
});

async function checkUnboundRecovery(t, exitConfirmed) {
  const { f, userId, threadId, task, executionRef } = await seedInterruptedHandoff(t, { exitConfirmed });
  const { processor, starts, bindings, routedSources, post } = await mountRecoveryApp(t, f, task.id);
  const payload = {
    expectedOwnerRevision: 0,
    executionRef,
    targetCatId: 'opus',
    clientMessageId: 'design-recovery-unbound',
    reason: 'Original provider exit could not be confirmed after the desktop restarted',
    isolation: DECLARED_ISOLATION,
  };
  // A previous attempt already moved the Task and its source is marked delivered, but the
  // successor never reached bind_execution, so no execution is bound to that source.
  const key = `task-manual-recovery:${task.id}:0:${executionRef.invocationId}:opus:design-recovery-unbound`;
  const accepted = (
    await f.messages.appendIdempotent({
      userId,
      from: { kind: 'user', userId },
      threadId,
      content: `结束旧委托并隔离恢复任务「${task.title}」：${payload.reason}`,
      mentions: ['opus'],
      timestamp: Date.now(),
      origin: 'callback',
      deliveryStatus: 'queued',
      idempotencyKey: key,
      extra: {
        taskManualRecovery: {
          v: 1,
          taskId: task.id,
          oldExecutionRef: executionRef,
          expectedOwnerRevision: 0,
          reason: payload.reason,
          targetCatId: 'opus',
          operatorUserId: userId,
          isolation: DECLARED_ISOLATION,
          at: Date.now(),
        },
      },
    })
  ).message;
  if (exitConfirmed) await f.messages.markDelivered(accepted.id, Date.now());
  else {
    const admission = await f.queue.enqueueExistingMessageDurable(f.messages, accepted.id, {
      from: { kind: 'user', userId },
      threadId,
      userId,
      kind: 'message_wake',
      content: accepted.content,
      messageId: accepted.id,
      sourceId: accepted.id,
      sourceCategory: 'a2a',
      targetCats: ['opus'],
      ownerAuthProvenance: 'unknown',
      intent: 'execute',
      autoExecute: true,
    });
    assert.equal(admission.outcome, 'enqueued');
  }
  const moved = await f.tasks.mutateOrdinaryTask({
    kind: 'recover_execution',
    taskId: task.id,
    expected: ordinaryTaskExpectation(f.tasks.get(task.id)),
    ownerCatId: 'opus',
    messageRef: `message:${accepted.id}`,
  });
  assert.equal(moved.kind, 'updated', JSON.stringify(moved));
  assert.equal(f.tasks.get(task.id).executionRef, null);

  const retried = await post(payload);
  assert.equal(retried.statusCode, 409, retried.body);
  assert.equal(retried.json().code, exitConfirmed ? 'RECOVERY_INCOMPLETE' : 'RECOVERY_CARRIER_UNSUPPORTED');
  assert.equal(f.tasks.get(task.id).ownerCatId, 'opus');
  assert.equal(f.tasks.get(task.id).ownerRevision, 1);
  assert.equal(f.tasks.get(task.id).executionRef, null);
  await processor.requestDrain(threadId);
  assert.deepEqual(routedSources, []);
  assert.deepEqual(starts, [], 'an incomplete recovery must never start a second successor');
  assert.deepEqual(bindings, []);
}

test('an accepted recovery whose successor never bound returns an incomplete receipt', (t) =>
  checkUnboundRecovery(t, true));
test('a queued legacy recovery without exit proof cannot dispatch after a restart', (t) =>
  checkUnboundRecovery(t, false));

test('an unsupported execution carrier preserves the original owner and binding even for distinct declared roots', async (t) => {
  const { f, userId, threadId, task, executionRef, oldExecution } = await seedInterruptedHandoff(t, {
    exitConfirmed: false,
  });
  const { processor, starts, post } = await mountRecoveryApp(t, f, task.id);
  const historyBefore = f.messages.getByThread(threadId, 100, userId);
  const payload = {
    expectedOwnerRevision: 0,
    executionRef,
    targetCatId: 'opus',
    clientMessageId: 'design-recovery-unsafe',
    reason: 'The older API generation is gone; assume its provider stopped',
    isolation: DECLARED_ISOLATION,
  };
  const untrusted = await post({
    ...payload,
    hostGeneration: 'api:1:1234',
    providerTeardownAt: Date.now(),
  });
  assert.equal(untrusted.statusCode, 400, untrusted.body);
  const refused = await post(payload);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal(refused.json().code, 'RECOVERY_CARRIER_UNSUPPORTED');
  const kept = f.tasks.get(task.id);
  assert.equal(kept.ownerCatId, 'codex');
  assert.equal(kept.ownerRevision, 0);
  assert.deepEqual(kept.executionRef, executionRef);
  assert.deepEqual(f.turns.get(executionRef.invocationId), oldExecution);
  assert.deepEqual(f.messages.getByThread(threadId, 100, userId), historyBefore);
  await processor.requestDrain(threadId);
  assert.deepEqual(starts, []);
});
