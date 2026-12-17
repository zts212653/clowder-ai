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

test('recall during index-worker retirement rejects a late receipt and leaves subsequent calls unavailable', async () => {
  const provider = new MemoryPluginHost();
  const pluginInstanceId = 'owner-index';
  const observed = Promise.withResolvers();
  await provider.admit(
    {
      instance: { pluginInstanceId },
      packageRecord: {
        pluginId: 'official.memory',
        provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
      },
    },
    {
      async exposes() {
        return true;
      },
      async attempt(_instanceId, method) {
        if (method === 'memory.describe') {
          return {
            status: 'returned',
            value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, INDEX_THREADS_RECALL] },
          };
        }
        const caller = currentPluginCallContext(pluginInstanceId);
        observed.resolve();
        await new Promise((resolve) => caller.signal.addEventListener('abort', resolve, { once: true }));
        return { status: 'returned', value: true };
      },
    },
  );
  provider.markReady(pluginInstanceId);
  const writer = createThreadRecallWriter(provider, 'owner');
  const lease = { threadId: 'thread', messageId: 'message', leaseId: 'lease' };
  const prepared = writer({ kind: 'prepare', ...lease });
  await observed.promise;
  provider.beginStop(pluginInstanceId);
  await assert.rejects(prepared, { effect: 'unknown' });
  await provider.finishStop(pluginInstanceId);
  await assert.rejects(writer({ kind: 'finalize', ...lease }), { effect: 'not_started' });
});
