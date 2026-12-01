import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../src/domains/plugin/carrier/plugin-owner-request-context.ts';
import {
  createWorktreePolicyStore,
  createWorktreeRetentionFactory,
  runOwnerWorktreeRetention,
} from '../src/infrastructure/worktrees/plugin-worktree-retention.ts';

test('returns the worker receipt even when the process exits during owner revalidation', async () => {
  const preview = () =>
    runOwnerWorktreeRetention({
      scriptRoot: fileURLToPath(new URL('../../../', import.meta.url)),
      repos: [],
      userId: 'owner',
      action: { action: 'preview', retain: 15 },
      readOwnerState: async () => null,
      assertCurrent: () => delay(50),
    });
  assert.deepEqual(await preview(), { retain: 15, manual: [], projects: [] });
});

test('automatic isolation settings default off and require the current owner preview and revision', async () => {
  const entries = new Map();
  const policy = createWorktreePolicyStore({
    async get(namespace, key) {
      return entries.get(namespace + key);
    },
    async compareAndSet(namespace, key, expected, value) {
      const current = entries.get(namespace + key);
      if ((current?.revision ?? null) !== expected) return { applied: false };
      entries.set(namespace + key, { revision: (expected ?? 0) + 1, value });
      return { applied: true };
    },
  });
  const factory = createWorktreeRetentionFactory({
    scriptRoot: fileURLToPath(new URL('../../../', import.meta.url)),
    repoRoots: async () => [],
    readOwnerState: async () => null,
    policy,
    policyUserId: 'owner',
  });
  const instanceId = 'test-instance';
  const port = factory(instanceId, async () => {});
  const pluginId = 'official.storage-governance';
  async function request(command, userId = 'owner') {
    const raw = JSON.stringify(command);
    const path = command.action === 'preview' ? 'retention' : 'worktree-policy';
    const contributionId = `storage-governance.${path}`;
    return withPluginOwnerRequest(
      {
        pluginId,
        contributionId,
        userId,
        operation: 'write',
        signal: new AbortController().signal,
        requestIdentity: {
          requestId: randomUUID(),
          transportRequestId: 'policy-fixture',
          method: 'POST',
          declaredPath: path,
          path,
          bodyDigest: createHash('sha256').update(raw).digest('hex'),
          queryDigest: createHash('sha256').update('').digest('hex'),
        },
      },
      () =>
        withPluginOwnerWebhook(
          pluginId,
          contributionId,
          instanceId,
          false,
          () => {},
          () => port.request(raw),
        ),
    );
  }
  const initial = { value: { retain: 15, automatic: false, promptManual: true }, revision: null };
  assert.deepEqual(await request({ action: 'policy' }), initial);
  assert.deepEqual(await request({ action: 'policy' }, 'other'), { reason: 'policy-unavailable' });
  const enable = {
    action: 'save-policy',
    expectedRevision: null,
    value: { retain: 0, automatic: true, promptManual: true },
  };
  assert.deepEqual(await request(enable), { reason: 'preview-required' });
  assert.deepEqual(await request({ action: 'preview', retain: 0 }), { retain: 0, projects: [], manual: [] });
  assert.deepEqual(await request(enable), { value: enable.value, revision: 1 });
  const unsafeItem = 'worktree:' + '0'.repeat(64);
  assert.deepEqual(await request({ action: 'isolate', itemId: unsafeItem, confirmItemId: unsafeItem }), {
    reason: 'preview-required',
  });
  assert.deepEqual(await request(enable), { reason: 'policy-changed' });
  assert.deepEqual(
    await request({
      action: 'save-policy',
      expectedRevision: 1,
      value: initial.value,
    }),
    { value: initial.value, revision: 2 },
  );
  assert.deepEqual(await policy.get('other'), initial);
});
