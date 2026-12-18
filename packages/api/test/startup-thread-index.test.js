import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import { INDEX_THREADS_OBSERVE, INDEX_THREADS_WRITE } from '@clowder-ai/plugin-memory-contract/maintenance';
import { createTimelineChanges } from '../dist/domains/cats/services/stores/shared/timeline-changes.js';
import { currentPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { createThreadIndexObserver } from '../dist/domains/plugin/host-surface/memory/thread-index-observer.js';

test('startup and live dirty observations pass only exact owner coordinates to the current index worker', async () => {
  const provider = new MemoryPluginHost();
  const observe = createThreadIndexObserver(provider, 'owner');
  const instance = { pluginInstanceId: 'private-index' };
  const packageRecord = {
    pluginId: 'official.memory',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  };
  const calls = [];
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  const actions = {
    exposes: async () => true,
    async attempt(id, method, request) {
      if (method === 'memory.describe') {
        return {
          status: 'returned',
          value: {
            ...memoryDescriptor(),
            operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, INDEX_THREADS_OBSERVE],
          },
        };
      }
      const caller = currentPluginCallContext(id);
      assert.equal(caller.userId, 'owner');
      assert.equal(caller.threadId, request.input.threadId);
      assert.equal(caller.ownerAuthProvenance, 'strict');
      await caller.assertCurrent();
      calls.push(request);
      if (request.input.messageId === 'first') {
        entered.resolve();
        await released.promise;
      }
      return { status: 'returned', value: null };
    },
  };
  const live = { userId: 'owner', threadId: 'owned-thread' };
  await observe({ ...live, messageId: 'before-startup' });
  await provider.admit({ instance, packageRecord }, actions);
  await observe({ ...live, messageId: 'before-readiness' });
  assert.deepEqual(calls, []);
  provider.markReady(instance.pluginInstanceId);
  await observe({ ...live, userId: 'another-owner', messageId: 'foreign' });
  const pending = observe({ ...live, messageId: 'first' });
  await entered.promise;
  try {
    await observe({ ...live, messageId: 'next', immediate: true });
  } finally {
    released.resolve();
  }
  await pending;
  provider.beginStop(instance.pluginInstanceId);
  await provider.finishStop(instance.pluginInstanceId);
  await observe({ ...live, messageId: 'after-stop' });
  assert.deepEqual(calls, [
    { operation: INDEX_THREADS_OBSERVE, input: { threadId: 'owned-thread', messageId: 'first', immediate: undefined } },
    { operation: INDEX_THREADS_OBSERVE, input: { threadId: 'owned-thread', messageId: 'next', immediate: true } },
  ]);
});

test('Host retains offline timeline changes per owner until the active reader accepts them', async () => {
  const provider = new MemoryPluginHost();
  const observe = createThreadIndexObserver(provider, 'owner');
  const instance = { pluginInstanceId: 'reader' };
  const packageRecord = {
    pluginId: 'official.memory',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  };
  const calls = [];
  let rejectFirst = true;
  const actions = {
    exposes: async () => true,
    async attempt(id, method, request) {
      if (method === 'memory.describe') {
        return {
          status: 'returned',
          value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, INDEX_THREADS_OBSERVE] },
        };
      }
      const caller = currentPluginCallContext(id);
      assert.equal(caller.userId, 'owner');
      assert.equal(caller.ownerAuthProvenance, 'strict');
      assert.equal(caller.threadId, request.input.threadId);
      await caller.assertCurrent();
      assert.equal(request.input.immediate, true);
      assert.equal(request.input.messageId, undefined);
      calls.push(request.input.threadId);
      if (rejectFirst) {
        rejectFirst = false;
        throw new Error('temporary read failure');
      }
      return { status: 'returned', value: null };
    },
  };
  const change = { threadId: 'lab', userId: 'owner' };
  await observe({ ...change, messageId: 'first' });
  await observe({ ...change, messageId: 'second' });
  await observe({ userId: 'other', threadId: 'foreign' });
  await observe({ ...change, threadId: 'also-owned' });
  assert.deepEqual(calls, []);
  await provider.admit({ instance, packageRecord }, actions);
  let replay;
  provider.onPluginReady(() => {
    replay = observe.replay();
  });
  provider.markReady(instance.pluginInstanceId);
  await assert.rejects(replay, /1 timeline changes still pending/);
  assert.deepEqual(calls, ['lab', 'also-owned']);
  await observe.replay();
  await observe.replay();
  assert.deepEqual(calls, ['lab', 'also-owned', 'lab']);
  provider.beginStop(instance.pluginInstanceId);
  await provider.finishStop(instance.pluginInstanceId);
  await observe(change);
  await observe.replay();
  assert.equal(calls.length, 3);
  await provider.admit({ instance, packageRecord }, actions);
  provider.markReady(instance.pluginInstanceId);
  await replay;
  assert.deepEqual(calls, ['lab', 'also-owned', 'lab', 'lab']);
});

test('a stopped reader never sees the message and the Host retains only the owned thread coordinate', async () => {
  const provider = new MemoryPluginHost();
  const marked = [];
  const observer = createThreadIndexObserver(provider, 'alice', {
    async mark(...args) {
      marked.push(args);
      return 'revision';
    },
  });
  await observer({ userId: 'alice', threadId: 'thread', messageId: 'private-id' });
  await observer({ userId: 'bob', threadId: 'foreign', messageId: 'ignore' });
  assert.deepEqual(marked, [['thread']]);
});

test('a late acknowledgement cannot discard a subsequent edit or withdrawal', async () => {
  const changes = createTimelineChanges('owner');
  const first = await changes.mark('edited');
  const latest = await changes.mark('edited');
  await changes.acknowledge('edited', first);
  assert.deepEqual(await Array.fromAsync(changes.pending()), [['edited', latest]]);
  await changes.acknowledge('edited', latest);
  assert.deepEqual(await Array.fromAsync(changes.pending()), []);
});

test('stopping during delivery retains an obligation for the next activation', async () => {
  const provider = new MemoryPluginHost();
  const changes = createTimelineChanges('owner');
  const observe = createThreadIndexObserver(provider, 'owner', changes);
  const instance = { pluginInstanceId: 'cycle' };
  const packageRecord = {
    pluginId: 'official.memory',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  };
  const entered = Promise.withResolvers();
  const calls = [];
  const start = async () => {
    await provider.admit(
      { instance, packageRecord },
      {
        exposes: async () => true,
        async attempt(id, method, request) {
          if (method === 'memory.describe') {
            return {
              status: 'returned',
              value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, INDEX_THREADS_OBSERVE] },
            };
          }
          const caller = currentPluginCallContext(id);
          calls.push(request.input);
          if (calls.length === 1) {
            entered.resolve();
            await new Promise((done) => caller.signal.addEventListener('abort', done, { once: true }));
          }
          return { status: 'returned', value: null };
        },
      },
    );
    provider.markReady(instance.pluginInstanceId);
  };
  await start();
  const pending = assert.rejects(observe({ userId: 'owner', threadId: 'edit', messageId: 'soon-withdrawn' }));
  await entered.promise;
  provider.beginStop(instance.pluginInstanceId);
  await pending;
  await provider.finishStop(instance.pluginInstanceId);
  assert.equal((await Array.fromAsync(changes.pending())).length, 1);
  await start();
  await observe.replay();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { threadId: 'edit', immediate: true });
  assert.deepEqual(await Array.fromAsync(changes.pending()), []);
});

async function activateReader(provider, operation, calls, onDispatch) {
  const instance = { pluginInstanceId: 'capability-reader' };
  const packageRecord = {
    pluginId: 'official.memory',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  };
  await provider.admit(
    { instance, packageRecord },
    {
      exposes: async () => true,
      async attempt(_id, method, request) {
        if (method === 'memory.describe') {
          return {
            status: 'returned',
            value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, operation] },
          };
        }
        calls.push(request);
        await onDispatch?.();
        return { status: 'returned', value: null };
      },
    },
  );
  provider.markReady(instance.pluginInstanceId);
}

test('a writer without observe skips new marks and replay until a compatible activation', async () => {
  const provider = new MemoryPluginHost();
  const changes = createTimelineChanges('owner');
  const calls = [];
  let scans = 0;
  const observe = createThreadIndexObserver(provider, 'owner', {
    ...changes,
    pending() {
      scans++;
      return changes.pending();
    },
  });
  await observe({ userId: 'owner', threadId: 'offline', messageId: 'old' });
  const before = await Array.fromAsync(changes.pending());
  assert.equal(before.length, 1);
  await activateReader(provider, INDEX_THREADS_WRITE, calls);
  await observe({ userId: 'owner', threadId: 'new', messageId: 'ignored' });
  await observe({ userId: 'owner', threadId: 'offline', immediate: true });
  await observe.replay();
  assert.deepEqual(calls, []);
  assert.equal(scans, 0);
  assert.deepEqual(await Array.fromAsync(changes.pending()), before);

  await activateReader(provider, INDEX_THREADS_OBSERVE, calls);
  await observe.replay();
  assert.deepEqual(calls, [{ operation: INDEX_THREADS_OBSERVE, input: { threadId: 'offline', immediate: true } }]);
  assert.deepEqual(await Array.fromAsync(changes.pending()), []);
});

test('the dispatch boundary rejects undeclared observe even when thread writes are available', async () => {
  const provider = new MemoryPluginHost();
  const calls = [];
  await activateReader(provider, INDEX_THREADS_WRITE, calls);
  const result = await provider.attempt(
    { operation: INDEX_THREADS_OBSERVE, input: { threadId: 'owned' } },
    { userId: 'owner', catId: 'user', threadId: 'owned', ownerAuthProvenance: 'strict', assertCurrent: async () => {} },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.effect, 'not_started');
  assert.deepEqual(calls, []);
});

test('a reader replaced while marking or yielding cannot deliver to the new activation', async () => {
  const provider = new MemoryPluginHost();
  const changes = createTimelineChanges('owner');
  const calls = [];
  const observe = createThreadIndexObserver(provider, 'owner', {
    ...changes,
    async mark(threadId) {
      const revision = await changes.mark(threadId);
      await activateReader(provider, INDEX_THREADS_WRITE, calls);
      return revision;
    },
  });
  await activateReader(provider, INDEX_THREADS_OBSERVE, calls);
  await observe({ userId: 'owner', threadId: 'edited', messageId: 'old' });
  await activateReader(provider, INDEX_THREADS_OBSERVE, calls);
  const replay = observe.replay();
  await activateReader(provider, INDEX_THREADS_OBSERVE, calls);
  await replay;
  assert.deepEqual(calls, []);
  assert.equal((await Array.fromAsync(changes.pending())).length, 1);
  await observe.replay();
  assert.deepEqual(calls, [{ operation: INDEX_THREADS_OBSERVE, input: { threadId: 'edited', immediate: true } }]);
});

test('replay refreshes under the owner with a separate deadline and only acknowledges after completion', async (t) => {
  const provider = new MemoryPluginHost();
  const changes = createTimelineChanges('owner');
  const observe = createThreadIndexObserver(provider, 'owner', changes);
  await observe({ userId: 'owner', threadId: 'large', messageId: 'stale', immediate: true });
  const calls = [];
  const entered = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  await activateReader(provider, INDEX_THREADS_OBSERVE, calls, () => {
    entered.resolve();
    return accepted.promise;
  });
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const replay = observe.replay();
  await entered.promise;
  try {
    assert.equal((await Array.fromAsync(changes.pending())).length, 1);
  } finally {
    accepted.resolve();
  }
  await replay;
  assert.deepEqual(calls, [{ operation: INDEX_THREADS_OBSERVE, input: { threadId: 'large', immediate: true } }]);
  assert.deepEqual(await Array.fromAsync(changes.pending()), []);
  await observe({ userId: 'owner', threadId: 'live', messageId: 'current' });
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments[0]),
    [120_000, 5_000],
  );
});
