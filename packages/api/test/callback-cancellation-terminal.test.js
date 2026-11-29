import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { CallbackAuthTurnExecutionLifecycle } from '../dist/domains/cats/services/agents/invocation/CallbackAuthTurnExecutionLifecycle.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MemoryAuthInvocationBackend } from '../dist/domains/cats/services/agents/invocation/MemoryAuthInvocationBackend.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { callbacksRoutes } from '../dist/routes/callbacks.js';
import { adaptMessageStore } from './helpers/message-from-fixtures.js';

async function createFixture(threadId = 'thread-1') {
  const canonical = new InMemoryTurnExecutionStore();
  const view = { get: (id) => canonical.get(id) };
  const backend = new MemoryAuthInvocationBackend();
  const registry = new InvocationRegistry({ backend, turnExecutionStore: view });
  const lifecycle = new CallbackAuthTurnExecutionLifecycle(canonical, registry);
  const controller = new AbortController();
  const credentials = await registry.create(
    'user-1',
    'codex',
    threadId,
    'parent-1',
    undefined,
    undefined,
    undefined,
    'strict',
    undefined,
    undefined,
    undefined,
    controller.signal,
  );
  const { invocationId, callbackToken } = credentials;
  canonical.createRunning({
    invocationId,
    parentInvocationId: 'parent-1',
    threadId,
    userId: 'user-1',
    catId: 'codex',
    executionKind: 'ordinary',
    startedAt: Date.now(),
  });
  const end = (status = 'canceled') =>
    lifecycle.transitionTerminal(invocationId, {
      status,
      endedAt: Date.now(),
      terminalReason: status === 'canceled' ? 'user_cancel' : 'provider_exit',
    });
  return {
    canonical,
    view,
    backend,
    registry,
    controller,
    credentials,
    end,
    headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
  };
}

function pauseSnapshot(t, target, method) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = target[method].bind(target);
  let intercepted = false;
  t.mock.method(target, method, async (...args) => {
    const snapshot = await original(...args);
    if (!intercepted) {
      intercepted = true;
      entered.resolve();
      await release.promise;
    }
    return snapshot;
  });
  return { entered: entered.promise, release: release.resolve };
}

for (const [status, reason] of [
  ['succeeded', 'completed'],
  ['failed', 'failed'],
  ['canceled', 'canceled'],
]) {
  for (const method of ['verify', 'verifyLatest', 'peek', 'isLatest']) {
    test(`${method} rejects its old snapshot after canonical ${status}, without signal abort`, async (t) => {
      const f = await createFixture();
      const pause = pauseSnapshot(
        t,
        method === 'isLatest' ? f.backend : f.view,
        method === 'isLatest' ? method : 'get',
      );
      const pending = f.registry[method](f.credentials.invocationId, f.credentials.callbackToken);
      try {
        await pause.entered;
        await f.end(status);
        assert.equal(f.controller.signal.aborted, false);
        assert.equal(f.canonical.get(f.credentials.invocationId).status, status);
        assert.equal((await f.registry.peekRecord(f.credentials.invocationId)).state, reason);
        pause.release();
        assert.deepEqual(await pending, method === 'isLatest' ? false : { ok: false, reason });
      } finally {
        pause.release();
        await pending;
      }
    });
  }
}

for (const method of ['verify', 'verifyLatest', 'peek']) {
  test(`${method} preserves wrong-token priority across stop and terminal cleanup`, async (t) => {
    const f = await createFixture();
    const pause = pauseSnapshot(t, f.backend, method);
    const pending = f.registry[method](f.credentials.invocationId, 'wrong');
    try {
      await pause.entered;
      f.controller.abort();
      await f.end();
      pause.release();
      assert.deepEqual(await pending, { ok: false, reason: 'invalid_token' });
    } finally {
      pause.release();
      await pending;
    }
  });
}

test('an in-flight read is denied while canonical-first auth projection is still pending', async (t) => {
  const f = await createFixture();
  const read = pauseSnapshot(t, f.view, 'get');
  const projectionEntered = Promise.withResolvers();
  const projectionRelease = Promise.withResolvers();
  const commit = f.backend.commitTerminal.bind(f.backend);
  t.mock.method(f.backend, 'commitTerminal', async (input) => {
    projectionEntered.resolve();
    await projectionRelease.promise;
    return commit(input);
  });
  const pending = f.registry.verify(f.credentials.invocationId, f.credentials.callbackToken);
  let terminal;
  try {
    await read.entered;
    terminal = f.end('succeeded');
    await projectionEntered.promise;
    assert.equal(f.canonical.get(f.credentials.invocationId).status, 'succeeded');
    assert.equal((await f.registry.peekRecord(f.credentials.invocationId)).state, 'active');
    assert.equal(f.controller.signal.aborted, false);
    read.release();
    assert.deepEqual(await pending, { ok: false, reason: 'completed' });
  } finally {
    read.release();
    projectionRelease.resolve();
    await pending;
    await terminal;
  }
});

test('real HTTP callback cannot enter its handler after canonical terminal clears the live index', async (t) => {
  const f = await createFixture();
  const pause = pauseSnapshot(t, f.view, 'get');
  const app = Fastify();
  registerCallbackAuthHook(app, f.registry);
  let handlerCalls = 0;
  app.get('/api/callbacks/probe', async () => {
    handlerCalls++;
    return { ok: true };
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  let pending;
  try {
    pending = fetch(`${url}/api/callbacks/probe`, { headers: f.headers });
    await pause.entered;
    f.controller.abort();
    await f.end();
    pause.release();
    const response = await pending;
    await response.arrayBuffer();
    assert.deepEqual([response.status, handlerCalls], [401, 0]);
  } finally {
    pause.release();
    if (pending) await pending;
    await app.close();
  }
});

test('real post-message cannot persist a message from a latest snapshot held across terminal cleanup', async (t) => {
  const messageStore = adaptMessageStore(new MessageStore());
  const threadStore = new ThreadStore();
  const thread = threadStore.create('user-1', 'isolated callback terminal');
  const f = await createFixture(thread.id);
  const app = Fastify();
  await app.register(callbacksRoutes, {
    registry: f.registry,
    messageStore,
    threadStore,
    socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
    evidenceStore: { search: async () => [], health: async () => true },
    reflectionService: { reflect: async () => '' },
    markerQueue: { submit: async () => ({ id: 'unused' }), list: async () => [] },
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const post = (content) =>
    fetch(`${url}/api/callbacks/post-message`, {
      method: 'POST',
      headers: { ...f.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  let pending;
  let pause;
  try {
    const control = await post('admitted before stop');
    assert.equal(control.status, 200);
    assert.equal((await control.json()).status, 'ok');
    assert.equal(messageStore.getByThread(thread.id, 10, 'user-1').length, 1);
    pause = pauseSnapshot(t, f.backend, 'isLatest');
    pending = post('must not be persisted after terminal');
    await pause.entered;
    f.controller.abort();
    await f.end();
    pause.release();
    const response = await pending;
    assert.equal((await response.json()).status, 'stale_ignored');
    assert.equal(messageStore.getByThread(thread.id, 10, 'user-1').length, 1);
  } finally {
    pause?.release();
    if (pending) await pending;
    await app.close();
  }
});
