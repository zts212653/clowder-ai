import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.ts';
import { createThreadStorageLifecycle } from '../src/domains/cats/services/stores/thread-storage-lifecycle.ts';

test('archive plans are owner-scoped, preserve legacy trash, and replay their receipt', async () => {
  const threads = new ThreadStore();
  const thread = await threads.create('a', 'fixture project');
  const entries = new Map();
  const service = createThreadStorageLifecycle(threads, {
    async get(namespace, key) {
      return entries.get(namespace + key);
    },
    async compareAndSet(namespace, key, revision, value) {
      const current = entries.get(namespace + key);
      if ((current?.revision ?? null) !== revision) return { applied: false };
      entries.set(namespace + key, { revision: (revision ?? 0) + 1, value });
      return { applied: true };
    },
  });
  const owner = { owner: 'a', instanceId: 'test', assertCurrent: async () => {} };
  const planAction = { action: 'plan', threadId: thread.id, intent: 'archive' };
  assert.deepEqual(await service(planAction, { ...owner, owner: 'b' }), { reason: 'thread-unavailable' });
  const plan = await service(planAction, owner);
  const apply = { action: 'apply', planId: plan.planId, operationId: randomUUID(), selectedIds: [] };
  assert.deepEqual(await service(apply, { ...owner, instanceId: 'other' }), { reason: 'plan-unavailable' });
  const result = await service(apply, owner);
  assert.equal(result.state, 'applied');
  assert.deepEqual(await service(apply, owner), result);
  assert.equal((await threads.get(thread.id)).threadMetadata.storageArchive.at, result.archivedAt);
  assert.equal((await service({ action: 'list-archived' }, owner)).archived.length, 1);
  assert.equal(await threads.softDelete(thread.id), true);
  assert.equal((await service({ action: 'list-archived' }, owner)).archived.length, 0);
  assert.equal(await threads.restore(thread.id), true);
  assert.equal((await service({ action: 'list-archived' }, owner)).archived.length, 1);
  const unarchive = await service({ ...planAction, intent: 'unarchive' }, owner);
  assert.equal((await service({ ...apply, planId: unarchive.planId }, owner)).reason, 'operation-conflict');
  assert.equal(
    (await service({ ...apply, planId: unarchive.planId, operationId: randomUUID() }, owner)).archivedAt,
    null,
  );
  assert.equal((await service({ action: 'list-archived' }, owner)).archived.length, 0);
});
