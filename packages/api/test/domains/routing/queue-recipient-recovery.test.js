import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { InvocationTracker } from '../../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { AgentRouter } from '../../../dist/domains/cats/services/agents/routing/AgentRouter.js';
import { InvocationRecordStore } from '../../../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { queueHttpFixture } from '../../helpers/1398-queue-http-fixture.js';

async function pendingFirstMessage(t, { explicit = false, refresh, retries = 0 } = {}) {
  const f = await queueHttpFixture(t);
  const threadId = f.thread.id;
  f.threads.updatePreferredCats(threadId, ['codex']);
  const key = randomUUID();
  const send = () =>
    f.app.inject({
      method: 'POST',
      url: '/api/messages',
      headers: { 'x-cat-cafe-user': 'owner' },
      payload: { threadId, content: 'hello', ...(explicit ? { mentions: ['codex'] } : {}), idempotencyKey: key },
    });
  const response = await send();
  assert.equal(response.statusCode, 202, response.body);
  const { entryId, entries, userMessageId } = response.json();
  assert.deepEqual(entries, [{ entryId, targetCatId: 'codex' }]);

  f.agents.markUnavailable('codex', { code: 'not-registered', message: 'registry not ready' });
  const router = new AgentRouter({
    agentRegistry: f.agents,
    registry: f.registry,
    messageStore: f.messages,
    threadStore: f.threads,
    refreshServices: async () => {
      await refresh?.(f.agents);
      router.refreshFromRegistry(f.agents);
    },
  });
  const processor = new QueueProcessor(
    {
      queue: f.queue,
      invocationTracker: new InvocationTracker(),
      invocationRecordStore: new InvocationRecordStore(),
      messageStore: f.messages,
      threadStore: f.threads,
      router,
      socketManager: { emitToUser() {}, broadcastAgentMessage() {}, broadcastToRoom() {} },
      log: { info() {}, warn() {}, error() {} },
    },
    { retryDeferral: { baseDelayMs: 20, maxRetryAttempts: retries } },
  );
  return { ...f, router, processor, entryId, threadId, userMessageId, send };
}

test('a first message refreshes a temporarily missing recipient before starting the exact member once', async (t) => {
  const calls = [];
  const f = await pendingFirstMessage(t, {
    refresh: (agents) =>
      agents.register('codex', {
        async *invoke() {
          calls.push('codex');
          yield { type: 'text', catId: 'codex', content: 'OK', timestamp: Date.now() };
          yield { type: 'done', catId: 'codex', isFinal: true, timestamp: Date.now() };
        },
      }),
  });
  await f.processor.requestDrain(f.threadId);
  await t.waitFor(
    () => assert.ok(f.messages.getByThread(f.threadId).some((m) => m.lifecycle?.status === 'completed')),
    { timeout: 5000 },
  );
  assert.deepEqual(calls, ['codex']);
  assert.equal(f.queue.list(f.threadId, 'owner').length, 0);
  assert.equal((await f.send()).json().userMessageId, f.userMessageId);
  assert.deepEqual(
    f.messages.getById(f.userMessageId).lifecycle.dispatchRefs.map((ref) => ref.targetId),
    ['codex'],
  );
});

for (const mode of ['drain', 'manual', 'refresh-failed', 'resolution-failed']) {
  test(`an unavailable first recipient cannot strand a queued message after its retry budget (${mode})`, async (t) => {
    const f = await pendingFirstMessage(t, {
      explicit: true,
      retries: mode === 'drain' ? 1 : 0,
      refresh: () => {
        if (mode === 'refresh-failed') throw new Error('registry read failed');
      },
    });
    if (mode === 'resolution-failed') {
      t.mock.method(f.router, 'resolveExplicitTargets', async () => {
        throw new Error('recipient inventory unavailable');
      });
    }
    if (mode === 'manual') await f.processor.processNext(f.threadId, 'owner');
    else await f.processor.requestDrain(f.threadId);
    if (mode === 'drain') {
      assert.ok(f.processor.queueRetryAt(f.entryId));
      await t.waitFor(() => assert.equal(f.processor.queueRetryAt(f.entryId), undefined));
      await f.processor.requestDrain(f.threadId);
    }
    assert.equal(f.queue.list(f.threadId, 'owner').length, 0);
    assert.equal(f.processor.queueRetryAt(f.entryId), undefined);
    const failures = f.messages.getByThread(f.threadId).filter((m) => m.lifecycle?.kind === 'delivery_failure');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].lifecycle.inputMessageId, f.userMessageId);
    assert.equal(failures[0].lifecycle.reason, 'control_plane_unavailable');
    assert.match(failures[0].content, /未送达/);
    assert.equal((await f.send()).json().userMessageId, f.userMessageId);
    assert.equal(f.queue.list(f.threadId, 'owner').length, 0);
  });
}
