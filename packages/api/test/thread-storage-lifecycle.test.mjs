import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createManagedTranscriptTrash } from '../src/domains/cats/services/stores/managed-transcript-trash.ts';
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

test('moves the owned transcript with the thread, preserves a restore conflict, and resumes through the legacy route', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'storage-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threads = new ThreadStore();
  const thread = await threads.create('a', 'managed transcript');
  const original = join(root, 'threads', thread.id);
  await mkdir(original, { recursive: true });
  await writeFile(join(original, 'events.ndjson'), 'original');
  const entries = new Map();
  let running = false;
  const transcripts = createManagedTranscriptTrash(root, 'a');
  const service = createThreadStorageLifecycle(
    threads,
    {
      async get(namespace, key) {
        return entries.get(namespace + key);
      },
      async compareAndSet(namespace, key, revision, value) {
        const current = entries.get(namespace + key);
        if ((current?.revision ?? null) !== revision) return { applied: false };
        const next = (revision ?? 0) + 1;
        entries.set(namespace + key, { revision: next, value });
        return { applied: true, revision: next };
      },
    },
    {
      transcripts,
      async guard() {
        return running ? undefined : () => {};
      },
    },
  );
  const scope = { owner: 'a', instanceId: 'fixture', assertCurrent: async () => {} };
  const plan = await service({ action: 'plan', threadId: thread.id, intent: 'trash' }, scope);
  assert.equal(plan.transcript, true);
  const apply = { action: 'apply', planId: plan.planId, operationId: randomUUID(), selectedIds: [] };
  running = true;
  assert.deepEqual(await service(apply, scope), { reason: 'thread-working' });
  running = false;
  const moved = await service(apply, scope);
  assert.equal(moved.state, 'applied');
  assert.deepEqual(await service(apply, scope), moved);
  const quarantine = join(transcripts.quarantineRoot, apply.operationId, 'events.ndjson');
  assert.equal(await readFile(quarantine, 'utf8'), 'original');
  await assert.rejects(readFile(join(original, 'events.ndjson')), { code: 'ENOENT' });
  assert.equal((await service({ action: 'list-trash' }, scope)).trash[0].threadId, thread.id);
  assert.deepEqual(await service.restoreLinked(thread.id, 'a', 'b'), { reason: 'thread-unavailable' });

  await mkdir(original);
  await writeFile(join(original, 'new.txt'), 'new');
  assert.deepEqual(await service.restoreLinked(thread.id, 'a', 'a'), { reason: 'restore-path-occupied' });
  assert.equal(await readFile(join(original, 'new.txt'), 'utf8'), 'new');
  assert.equal(await readFile(quarantine, 'utf8'), 'original');
  await rm(join(original, 'new.txt'));
  await rm(original, { recursive: true });
  assert.deepEqual(await service.restoreLinked(thread.id, 'a', 'a'), {});
  assert.equal(await readFile(join(original, 'events.ndjson'), 'utf8'), 'original');
  assert.equal((await service({ action: 'list-trash' }, scope)).trash.length, 0);

  assert.equal(await threads.softDelete(thread.id), true);
  assert.equal(await service.restoreLinked(thread.id, 'a', 'a'), null);
});
