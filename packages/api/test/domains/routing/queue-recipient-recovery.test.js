import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { InvocationTracker } from '../../../dist/domains/cats/services/agents/invocation/InvocationTracker.js';
import { QueueProcessor } from '../../../dist/domains/cats/services/agents/invocation/QueueProcessor.js';
import { AgentRouter } from '../../../dist/domains/cats/services/agents/routing/AgentRouter.js';
import { InvocationRecordStore } from '../../../dist/domains/cats/services/stores/ports/InvocationRecordStore.js';
import { AddressedPluginQueueDelivery } from '../../../dist/domains/plugin/manager/addressing/addressed-plugin-queue-delivery.js';
import { PluginAddressedTargets } from '../../../dist/domains/plugin/manager/addressing/plugin-addressed-targets.js';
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

test('exhausted admission does not spin or discard the source if its durable claim fails', async (t) => {
  const f = await pendingFirstMessage(t, { explicit: true });
  const claim = t.mock.method(
    f.queue,
    'claimPreAdmissionFailureAcrossUsersDurable',
    async () => {
      throw new Error('claim unavailable');
    },
    { times: 2 },
  );
  await assert.rejects(f.processor.requestDrain(f.threadId), /claim unavailable/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(f.queue.list(f.threadId, 'owner')[0]?.id, f.entryId);
  assert.equal(f.processor.queueRetryAt(f.entryId), undefined);
  claim.mock.restore();
  await f.processor.requestDrain(f.threadId);
  assert.equal(f.queue.list(f.threadId, 'owner').length, 0);
  const failures = f.messages.getByThread(f.threadId).filter((m) => m.lifecycle?.kind === 'delivery_failure');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].lifecycle.inputMessageId, f.userMessageId);
});

for (const mode of ['drain', 'manual', 'refresh-failed', 'resolution-failed', 'inventory-failed']) {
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
    let reads = 0;
    if (mode === 'inventory-failed') {
      const targets = new PluginAddressedTargets({
        inventory: {
          async snapshot() {
            // Bound this fault so a regression that wakes the same entry cannot spin the suite.
            if (++reads <= 4) throw new Error('recipient inventory unavailable');
            return { instances: [], packages: [] };
          },
        },
        memberAliases: () => [],
      });
      f.router.addressedPlugins = targets;
      f.processor.addressedDelivery = new AddressedPluginQueueDelivery({ targets });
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
    if (mode === 'inventory-failed') {
      assert.ok(reads > 0 && reads <= 2, 'No unbounded re-resolution for an optional label');
      assert.match(failures[0].content, /codex/);
    }
    assert.equal((await f.send()).json().userMessageId, f.userMessageId);
    assert.equal(f.queue.list(f.threadId, 'owner').length, 0);
  });
}
