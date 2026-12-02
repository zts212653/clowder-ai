import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/plugin-member-router-fixture.js';

test('one local event uses the existing child kernel, canonical response, tool history and terminal receipt', async (t) => {
  const f = await fixture(t);
  const events = await f.collect();
  assert.equal(f.starts(), 1, JSON.stringify(events.filter((e) => e.type === 'error')));
  assert.match(f.captured[0]!.prompt, /主人给我的真实名字。/);
  assert.match(f.captured[0]!.prompt, /LOCAL_EVENT/);
  assert.ok(!f.captured[0]!.prompt.includes('UNRELATED_HOME_TITLE'));
  const receipt = await f.port.execute({
    sessionId: f.row.sessionId,
    generation: 1,
    executionId: 'event-1',
    semanticCursor: 7,
    content: 'LOCAL_EVENT',
  });
  assert.equal(receipt.phase, 'succeeded');
  assert.ok(receipt.responseMessageId);
  const response = f.messages.getById(receipt.responseMessageId!);
  assert.equal(response?.lifecycle?.status, 'completed');
  assert.deepEqual(response?.mentions, [], 'game text cannot wake outside cats through ordinary mention routing');
  assert.equal(response?.toolEvents?.length, 2);
  assert.equal((await f.port.get(f.row.sessionId))?.consumedCursor, 7);
  assert.equal(f.callback.size, 0);
  assert.equal(f.releases(), 1);
  assert.equal(f.sends(), 1);
  const saved = (await f.store.get(f.row.sessionId))!.value;
  assert.throws(() => f.host.executionScope(saved, f.run), /original_admission_scope_unavailable/);
});

test('a different real source cannot adopt the pending event or start any model', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.collect({ ...f.input, sourceMessageId: 'foreign-source' }), /original_source_mismatch/);
  assert.equal(f.starts(), 0);
  assert.equal(f.releases(), 0);
});

test('revocation while the provider runs cancels only the original child and saves its receipt without advancing input', async (t) => {
  const f = await fixture(t);
  f.afterClaim(async () => {
    const invocationId = [...f.callback.keys()][0]!;
    const current = f.callback.get(invocationId)!;
    const caller = {
      userId: 'owner',
      threadId: f.row.threadId,
      catId: 'member',
      invocationId,
      originTriggerMessageId: f.run.messageId,
      toolExecutionPolicy: {
        mode: 'plugin_native' as const,
        pluginInstanceId: 'installed',
        contributionId: 'player-tools',
        memberSession: { sessionId: f.row.sessionId, generation: 1, executionId: 'event-1' },
      },
    };
    await current(caller);
    await f.owner(() => f.port.revoke(f.row.sessionId));
    f.cancel();
    await assert.rejects(current(caller), /revoked/);
    throw new Error('provider canceled');
  });
  await f.collect();
  const receipt = await f.port.getExecution({ sessionId: f.row.sessionId, generation: 1, executionId: 'event-1' });
  assert.equal(receipt?.phase, 'canceled');
  assert.equal(receipt?.messageId, f.run.messageId);
  assert.equal((await f.port.get(f.row.sessionId))?.consumedCursor, 0);
  assert.equal(f.callback.size, 0);
  assert.equal(f.releases(), 1);
  assert.equal(f.sends(), 1);
});

test('the actual Queue member signal cancels the controlled child while the shared batch remains active', async (t) => {
  const f = await fixture(t),
    member = new AbortController();
  f.afterClaim(async () => {
    member.abort('user_cancel');
    throw new Error('provider stopped');
  });
  await f.collect({ ...f.input, options: { ...f.input.options, signalForCat: () => member.signal } });
  assert.equal(f.input.options.signal.aborted, false);
  const receipt = await f.port.getExecution({ sessionId: f.row.sessionId, generation: 1, executionId: 'event-1' });
  assert.equal(receipt?.phase, 'canceled');
  assert.equal((await f.port.get(f.row.sessionId))?.consumedCursor, 0);
});

test('stop between canonical response creation and member claim saves the unstarted canceled child as an original fact', async (t) => {
  const f = await fixture(t);
  const start = f.input.options.onLifecycleInvocationStarted;
  await f.collect({
    ...f.input,
    options: {
      ...f.input.options,
      onLifecycleInvocationStarted: async (child) => {
        const response = await start(child);
        await f.owner(() => f.port.revoke(f.row.sessionId));
        f.cancel();
        return response;
      },
    },
  });
  const receipt = await f.port.getExecution({ sessionId: f.row.sessionId, generation: 1, executionId: 'event-1' });
  assert.equal(receipt?.phase, 'canceled');
  assert.equal(receipt?.messageId, f.run.messageId);
  assert.ok(receipt?.invocationId);
  assert.equal(f.starts(), 0);
  assert.equal((await f.port.get(f.row.sessionId))?.consumedCursor, 0);
});
