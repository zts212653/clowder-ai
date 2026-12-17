import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import { INDEX_PROJECT_DOCUMENTS } from '@clowder-ai/plugin-memory-contract/maintenance';
import Fastify from 'fastify';
import { currentPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { createProjectIndexLifecycleProvider } from '../dist/domains/plugin/host-surface/memory/project-index-lifecycle-provider.js';

test('plugin index startup never blocks HTTP and drains on stop without starting a Host fallback', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.get('/health', () => ({ ok: true }));
  app.get('/api/non-memory', () => ({ value: 'visible' }));
  const provider = new MemoryPluginHost();
  const projectIndex = createProjectIndexLifecycleProvider(provider, 'owner');
  const pluginInstanceId = 'project-index-candidate';
  const admission = {
    instance: { pluginInstanceId },
    packageRecord: {
      pluginId: 'official.memory',
      provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
    },
  };
  let started;
  let scans = 0;
  const entered = Promise.withResolvers();
  const drained = Promise.withResolvers();
  const actions = {
    exposes: async () => true,
    async attempt(_instanceId, method, request) {
      if (method === 'memory.describe') {
        return {
          status: 'returned',
          value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, INDEX_PROJECT_DOCUMENTS] },
        };
      }
      assert.deepEqual(request, { operation: INDEX_PROJECT_DOCUMENTS, input: { kind: 'start' } });
      const caller = currentPluginCallContext(pluginInstanceId);
      assert.equal(caller.userId, 'owner');
      assert.equal(caller.ownerAuthProvenance, 'strict');
      scans++;
      if (scans === 1) {
        entered.resolve();
        await new Promise((resolve) => caller.signal.addEventListener('abort', resolve, { once: true }));
        await assert.rejects(caller.assertCurrent(), /memory_activation_changed/);
        drained.resolve();
      }
      return { status: 'returned', value: null };
    },
  };

  provider.onProjectIndexReady(() => {
    started = projectIndex({ kind: 'start' });
    void started.catch(() => undefined);
  });
  await assert.rejects(projectIndex({ kind: 'start' }), { effect: 'not_started' });
  assert.equal(scans, 0);
  await provider.admit(admission, actions);
  provider.markReady(pluginInstanceId);
  await entered.promise;
  const health = await app.inject('/health');
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { ok: true });
  assert.deepEqual((await app.inject('/api/non-memory')).json(), { value: 'visible' });

  provider.beginStop(pluginInstanceId);
  await provider.finishStop(pluginInstanceId);
  await drained.promise;
  await assert.rejects(started, { effect: 'unknown' });
  await assert.rejects(projectIndex({ kind: 'start' }), { effect: 'not_started' });
  assert.equal(scans, 1);

  await provider.admit(admission, actions);
  provider.markReady(pluginInstanceId);
  await started;
  assert.equal(scans, 2);
});
