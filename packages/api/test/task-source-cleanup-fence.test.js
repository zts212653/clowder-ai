import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';
import { taskNativeCallbackFixture } from './helpers/task-native-callback-fixture.js';

async function actor(f, source) {
  const auth = await f.registry.create('native-user', 'codex', f.home.id, undefined, undefined, undefined, source?.id);
  await f.turns.createRunning({
    invocationId: auth.invocationId,
    parentInvocationId: auth.invocationId,
    threadId: f.home.id,
    userId: 'native-user',
    catId: 'codex',
    executionKind: 'ordinary',
    providerLifecycleTracked: true,
    startedAt: Date.now(),
  });
  return { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
}

const redis = ownedRedisFixture('source-cleanup');

for (const backend of ['memory', 'redis']) {
  test(`${backend}: a withdrawn native handoff cannot clean its stopped predecessor before applying the assignment`, async (t) => {
    const f = await taskNativeCallbackFixture(t, backend === 'redis' ? redis.client(`${randomUUID()}:`) : undefined);
    const old = await actor(f);
    const started = await f.app.inject({
      method: 'POST',
      url: '/api/callbacks/update-task',
      headers: old,
      payload: { taskId: f.task.id, expectedOwnerRevision: 0, status: 'doing' },
    });
    assert.equal(started.statusCode, 200, started.body);
    await f.turns.transitionTerminal(old['x-invocation-id'], {
      status: 'succeeded',
      endedAt: Date.now(),
      providerTeardownAt: Date.now(),
    });
    const next = await actor(f);
    const before = structuredClone(await f.tasks.get(f.task.id));
    const mutate = f.tasks.mutateOrdinaryTask.bind(f.tasks);
    let withdrawn;
    f.tasks.mutateOrdinaryTask = async (command, fence) => {
      if (command.kind === 'release_execution' && !withdrawn) {
        const messages = await f.messages.getByThread(f.child.id);
        const handoff = messages.find((message) => message.extra?.taskHandoff?.taskId === f.task.id);
        assert.ok(handoff, 'actual callback persisted its native handoff before cleanup');
        withdrawn = handoff.id;
        await f.messages.softDelete(handoff.id, 'native-user');
      }
      return mutate(command, fence);
    };
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: next,
      payload: {
        content: 'Hand off the existing work',
        threadId: f.child.id,
        targetCats: ['sonnet'],
        clientMessageId: 'withdraw-before-handoff-cleanup',
        action: f.action,
      },
    });
    assert.ok(withdrawn);
    assert.equal(response.statusCode, 409, response.body);
    assert.deepEqual(await f.tasks.get(f.task.id), before);
    const queued = f.queue.list(f.child.id, 'native-user');
    assert.equal(
      queued.length,
      1,
      'the Message+Queue admission committed legally before withdrawal is not rolled back',
    );
    assert.equal(queued[0].payload.messageId, withdrawn);
    await assert.rejects(
      f.handoffs.start(
        withdrawn,
        {
          userId: 'native-user',
          catId: 'sonnet',
          threadId: f.child.id,
          invocationId: 'unstarted-native-child',
        },
        'unstarted-native-parent',
      ),
    );
    assert.deepEqual(await f.tasks.get(f.task.id), before, 'the queued revoked source cannot bind a new writer');
  });
}

for (const backend of ['memory', 'redis'])
  for (const barrier of ['release_execution', 'update']) {
    test(`${backend}: withdrawing the persisted source before ${barrier} fences callback cleanup and the final write`, async (t) => {
      const f = await taskNativeCallbackFixture(t, backend === 'redis' ? redis.client(`${randomUUID()}:`) : undefined);
      const old = await actor(f);
      const update = (headers, data) =>
        f.app.inject({
          method: 'POST',
          url: '/api/callbacks/update-task',
          headers,
          payload: { taskId: f.task.id, expectedOwnerRevision: 0, ...data },
        });
      assert.equal((await update(old, { status: 'doing' })).statusCode, 200);
      await f.turns.transitionTerminal(old['x-invocation-id'], {
        status: 'succeeded',
        endedAt: Date.now(),
        providerTeardownAt: Date.now(),
      });
      const source = await f.messages.append({
        from: { kind: 'user', userId: 'native-user' },
        userId: 'native-user',
        threadId: f.home.id,
        content: 'Continue the existing task',
        mentions: [],
        timestamp: Date.now(),
      });
      const next = await actor(f, source);
      const before = structuredClone(await f.tasks.get(f.task.id));
      const mutate = f.tasks.mutateOrdinaryTask.bind(f.tasks);
      let reached = false;
      f.tasks.mutateOrdinaryTask = async (command, fence) => {
        if (command.kind === barrier && !reached) {
          reached = true;
          await f.messages.softDelete(source.id, 'native-user');
        }
        return mutate(command, fence);
      };
      const response = await update(next, { why: 'This must never commit after withdrawal' });
      assert.ok(reached, 'the real aggregate write barrier must be reached');
      assert.equal(response.statusCode, 409, response.body);
      const after = await f.tasks.get(f.task.id);
      assert.equal(after.why, before.why);
      assert.deepEqual(after.executionRef ?? null, barrier === 'update' ? null : before.executionRef);
      assert.ok((await f.messages.getById(source.id)).deletedAt);
      assert.equal((await f.turns.get(old['x-invocation-id'])).status, 'succeeded');
      if (barrier === 'release_execution') {
        assert.equal(
          await f.handoffs.releaseStoppedExecution(after),
          true,
          'independent lifecycle cleanup retains authority',
        );
        assert.equal((await f.tasks.get(f.task.id)).executionRef ?? null, null);
      }
    });
  }
