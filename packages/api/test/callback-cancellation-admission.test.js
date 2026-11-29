import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MemoryAuthInvocationBackend } from '../dist/domains/cats/services/agents/invocation/MemoryAuthInvocationBackend.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { callbacksRoutes } from '../dist/routes/callbacks.js';
import { adaptMessageStore } from './helpers/message-from-fixtures.js';
import { createTestContext } from './helpers/refresh-token-test-app.js';

function createWithSignal(registry, signal, threadId = 'thread-1') {
  return registry.create(
    'user-1',
    'codex',
    threadId,
    undefined,
    undefined,
    undefined,
    undefined,
    'strict',
    undefined,
    undefined,
    undefined,
    signal,
  );
}

test('the live stop signal refuses every credential check without changing the durable terminal', async () => {
  const backend = new MemoryAuthInvocationBackend();
  const registry = new InvocationRegistry({ backend });
  const controller = new AbortController();
  const credentials = await createWithSignal(registry, controller.signal);
  controller.abort();
  for (const method of ['verify', 'verifyLatest', 'peek']) {
    assert.deepEqual(await registry[method](credentials.invocationId, credentials.callbackToken), {
      ok: false,
      reason: 'canceled',
    });
    assert.deepEqual(await registry[method](credentials.invocationId, 'wrong'), { ok: false, reason: 'invalid_token' });
  }
  assert.equal(await registry.isLatest(credentials.invocationId), false);
  assert.equal((await registry.peekRecord(credentials.invocationId)).state, 'active');
  await registry.commitTerminal({
    invocationId: credentials.invocationId,
    disposition: 'canceled',
    endedAt: Date.now(),
    endReason: 'provider_teardown_complete',
  });
  const reconstructed = new InvocationRegistry({ backend });
  assert.deepEqual(await reconstructed.verify(credentials.invocationId, credentials.callbackToken), {
    ok: false,
    reason: 'canceled',
  });
});

for (const method of ['verify', 'verifyLatest', 'peek', 'isLatest']) {
  for (const terminalCleanup of [false, true]) {
    test(`stop during backend ${method} remains visible; terminal cleanup=${terminalCleanup}`, async (t) => {
      const backend = new MemoryAuthInvocationBackend();
      const registry = new InvocationRegistry({ backend });
      const controller = new AbortController();
      const credentials = await createWithSignal(registry, controller.signal);
      const original = backend[method].bind(backend);
      t.mock.method(backend, method, async (...args) => {
        const result = await original(...args);
        controller.abort();
        if (terminalCleanup) {
          await registry.commitTerminal({
            invocationId: credentials.invocationId,
            disposition: 'canceled',
            endedAt: Date.now(),
            endReason: 'provider_teardown_complete',
          });
        }
        return result;
      });
      const result = await registry[method](credentials.invocationId, credentials.callbackToken);
      assert.deepEqual(result, method === 'isLatest' ? false : { ok: false, reason: 'canceled' });
    });
  }
}

for (const existingCooldown of [false, true]) {
  test(`a stopped refresh request cannot claim cooldown or return rate limited; existing=${existingCooldown}`, async (t) => {
    const backend = new MemoryAuthInvocationBackend();
    const { registry, createApp } = await createTestContext({ backend });
    const controller = new AbortController();
    const credentials = await createWithSignal(registry, controller.signal);
    if (existingCooldown) await registry.tryClaimRefreshCooldown(credentials.invocationId, 300_000);
    const claim = t.mock.method(backend, 'tryClaimRefreshCooldown', backend.tryClaimRefreshCooldown.bind(backend));
    controller.abort();
    const app = await createApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/callbacks/refresh-token',
        headers: {
          'x-invocation-id': credentials.invocationId,
          'x-callback-token': credentials.callbackToken,
        },
      });
      assert.equal(response.statusCode, 401, response.body);
      assert.equal(response.json().reason, 'canceled');
      assert.equal(claim.mock.callCount(), 0, 'a stopped request never enters the cooldown mutation');
    } finally {
      await app.close();
    }
  });
}

test('post-message rechecks stop at its existing latest-invocation boundary after initial authentication', async (t) => {
  const registry = new InvocationRegistry();
  const messageStore = adaptMessageStore(new MessageStore());
  const threadStore = new ThreadStore();
  const thread = threadStore.create('user-1', 'callback stop');
  const controller = new AbortController();
  const credentials = await createWithSignal(registry, controller.signal, thread.id);
  const app = Fastify();
  await app.register(callbacksRoutes, {
    registry,
    messageStore,
    threadStore,
    socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
    evidenceStore: { search: async () => [], health: async () => true },
    reflectionService: { reflect: async () => '' },
    markerQueue: { submit: async () => ({ id: 'unused' }), list: async () => [] },
  });
  const post = (content) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: {
        'x-invocation-id': credentials.invocationId,
        'x-callback-token': credentials.callbackToken,
      },
      payload: { content },
    });
  try {
    const control = await post('admitted before stop');
    assert.equal(control.statusCode, 200, control.body);
    const before = messageStore.getByThread(thread.id, 10, 'user-1').length;
    assert.equal(before, 1);
    const verify = registry.verify.bind(registry);
    t.mock.method(registry, 'verify', async (...args) => {
      const result = await verify(...args);
      assert.equal(result.ok, true, 'the request passed initial authentication');
      controller.abort();
      return result;
    });
    await post('must not be persisted after stop');
    assert.equal(messageStore.getByThread(thread.id, 10, 'user-1').length, before);
  } finally {
    await app.close();
  }
});
