import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import { INDEX_THREADS_RECALL } from '@clowder-ai/plugin-memory-contract/maintenance';
import { currentPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { createThreadRecallWriter } from '../dist/domains/plugin/host-surface/memory/project-index-lifecycle-provider.js';

test('F264 sends one exact owner, thread and lease coordinate through the admitted plugin for each settlement phase', async () => {
  const host = new MemoryPluginHost();
  const pluginInstanceId = 'recall-index';
  const instance = { pluginInstanceId };
  const packageRecord = {
    pluginId: 'official.memory',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  };
  const coordinates = { threadId: 'thread', messageId: 'message', leaseId: 'lease' };
  const calls = [];
  await host.admit(
    { instance, packageRecord },
    {
      async exposes() {
        return true;
      },
      async attempt(_instance, method, request) {
        if (method === 'memory.describe') {
          return { status: 'returned', value: memoryDescriptorForRecall() };
        }
        assert.equal(request.operation, INDEX_THREADS_RECALL);
        const caller = currentPluginCallContext(pluginInstanceId);
        assert.equal(caller.userId, 'owner');
        assert.equal(caller.threadId, coordinates.threadId);
        await caller.assertCurrent();
        calls.push(request.input);
        return { status: 'returned', value: request.input.kind !== 'release' };
      },
    },
  );
  host.markReady(pluginInstanceId);
  const writer = createThreadRecallWriter(host, 'owner');
  assert.equal(await writer({ kind: 'prepare', ...coordinates }), true);
  assert.equal(await writer({ kind: 'finalize', ...coordinates }), true);
  assert.equal(await writer({ kind: 'release', ...coordinates }), false);
  assert.deepEqual(calls, [
    { kind: 'prepare', ...coordinates },
    { kind: 'finalize', ...coordinates },
    { kind: 'release', ...coordinates },
  ]);
  host.beginStop(pluginInstanceId);
  await host.finishStop(pluginInstanceId);
  await assert.rejects(writer({ kind: 'prepare', ...coordinates }), { effect: 'not_started' });
  assert.equal(calls.length, 3);
});

function memoryDescriptorForRecall() {
  return { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, INDEX_THREADS_RECALL] };
}
