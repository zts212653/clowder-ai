import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import { INDEX_THREADS_OBSERVE } from '@clowder-ai/plugin-memory-contract/maintenance';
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
  provider.markReady(instance.pluginInstanceId);
  await assert.rejects(() => observe.replay());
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
  await observe.replay();
  assert.deepEqual(calls, ['lab', 'also-owned', 'lab', 'lab']);
});
