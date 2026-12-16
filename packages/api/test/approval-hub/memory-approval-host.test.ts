import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import type { PluginInvocationOutcome } from '../../src/domains/plugin/carrier/host-invocation.js';
import type { PluginCallContext } from '../../src/domains/plugin/carrier/plugin-call-context.js';
import type { PluginRuntimeAdmission } from '../../src/domains/plugin/carrier/runtime-carrier.js';
import type { DeclaredActionSurface } from '../../src/domains/plugin/declared/declared-cloud-conversation-hosts.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../../src/domains/plugin/host-surface/memory/memory-plugin-host.js';

const instanceId = 'memory-instance';
const admission = {
  instance: { pluginInstanceId: instanceId },
  packageRecord: {
    pluginId: 'official.memory',
    version: '0.1.0-candidate.65',
    packageDigest: 'digest',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  },
} as unknown as PluginRuntimeAdmission;
const caller: PluginCallContext = {
  catId: 'user',
  userId: 'owner-a',
  threadId: 'approval-hub',
  invocationId: 'invocation-1',
  async assertCurrent() {},
};
const read = {
  operation: 'approvals.read' as const,
  input: { kind: 'pending' as const, featureId: 'F260' as const },
};

function actions(
  descriptor: ReturnType<typeof memoryDescriptor>,
  dispatch: () => Promise<PluginInvocationOutcome>,
): DeclaredActionSurface {
  return {
    exposes: async () => true,
    async attempt(_instanceId: string, method: string): Promise<PluginInvocationOutcome> {
      if (method === 'memory.describe') return { status: 'returned', value: descriptor };
      if (method === 'memory.dispatch') return dispatch();
      return { status: 'failed', effect: 'not_started', error: new Error('unexpected method') };
    },
  };
}

test('an admitted package without approvals.read fails the projection before package code runs', async () => {
  const provider = new MemoryPluginHost();
  let dispatched = 0;
  await provider.admit(
    admission,
    actions({ ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS] }, async () => {
      dispatched += 1;
      return { status: 'returned', value: { records: [] } };
    }),
  );
  provider.markReady(instanceId);

  assert.equal(provider.isReady(), true);
  assert.equal(provider.canReadApprovals(), false);
  const outcome = await provider.attempt(read, caller);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.status === 'failed' ? outcome.effect : undefined, 'not_started');
  assert.equal(dispatched, 0, 'a capability the descriptor never advertised is never dialed');
});

test('an advertised approval projection keeps its dispatcher failure as unknown', async () => {
  const provider = new MemoryPluginHost();
  await provider.admit(
    admission,
    actions(
      { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS, 'approvals.read'] },
      async () => ({ status: 'failed', effect: 'unknown', error: new Error('package refused the projection') }),
    ),
  );
  provider.markReady(instanceId);

  assert.equal(provider.canReadApprovals(), true);
  const outcome = await provider.attempt(read, caller);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.status === 'failed' ? outcome.effect : undefined, 'unknown');
});

test('a replaced activation cannot leave a ready-looking binding serving the old owner read', async () => {
  const provider = new MemoryPluginHost();
  const supported = { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS] };
  await provider.admit(
    admission,
    actions(supported, async () => ({ status: 'returned', value: {} })),
  );
  provider.markReady(instanceId);
  assert.equal(provider.isReady(), true);

  await provider.admit(
    { ...admission, instance: { pluginInstanceId: 'replacement-instance' } } as unknown as PluginRuntimeAdmission,
    actions(supported, async () => ({ status: 'returned', value: {} })),
  );
  assert.equal(provider.isReady(), false);
  const outcome = await provider.attempt(read, caller);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.status === 'failed' ? outcome.effect : undefined, 'not_started');
});
