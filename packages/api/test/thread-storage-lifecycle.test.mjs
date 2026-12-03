import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { createManagedTranscriptTrash } from '../src/domains/cats/services/stores/managed-transcript-trash.ts';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.ts';
import { createThreadStorageLifecycle } from '../src/domains/cats/services/stores/thread-storage-lifecycle.ts';
import { sessionAuthPlugin, sessionRoute } from '../src/infrastructure/session-auth.ts';
import { threadsRoutes } from '../src/routes/threads.ts';

test('archived threads stay reachable through the Host sidebar if the plugin is unavailable', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const threads = new ThreadStore();
  const archived = await threads.create('a', 'archived');
  const normal = await threads.create('a', 'normal');
  await threads.atomicMergeThreadMetadata(archived.id, {
    storageArchive: { at: Date.now(), operationId: randomUUID() },
  });
  let enabled = true;
  app.decorateRequest('sessionUserId', 'a');
  await app.register(threadsRoutes, {
    threadStore: threads,
    presenceSource: {
      async getPresence() {
        return new Map();
      },
    },
    archiveAvailable: async (userId) => userId === 'a' && enabled,
  });
  const list = async () => {
    const response = await app.inject('/api/threads?view=sidebar');
    assert.equal(response.statusCode, 200, response.body);
    return response.json().threads.map(({ id }) => id);
  };
  assert.ok((await list()).includes(normal.id));
  assert.ok(!(await list()).includes(archived.id));
  enabled = false;
  assert.ok((await list()).includes(archived.id));
});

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

test('protects normalized and legacy connector Hub threads on both Host versions', async () => {
  const rows = [
    { id: 'modern-hub', createdBy: 'a', systemKind: 'connector_hub' },
    { id: 'legacy-hub', createdBy: 'a', connectorHubState: { v: 1 } },
    { id: 'regular-thread', createdBy: 'a' },
  ];
  const service = createThreadStorageLifecycle(
    { get: async (id) => rows.find((row) => row.id === id), listDeleted: async () => rows },
    { get: async () => assert.fail('system-thread checks must run before reading the operation journal') },
  );
  const scope = { owner: 'a', instanceId: 'test', assertCurrent: async () => {} };
  for (const threadId of ['modern-hub', 'legacy-hub']) {
    assert.deepEqual(await service({ action: 'plan', intent: 'archive', threadId }, scope), {
      reason: 'thread-unavailable',
    });
  }
  assert.deepEqual(
    (await service({ action: 'list-trash' }, scope)).trash.map((row) => row.threadId),
    ['regular-thread'],
  );
});

test('archive filters apply to all owned rows before paging', async () => {
  const archive = { storageArchive: { at: 1, operationId: randomUUID() } };
  const rows = [
    ...Array.from({ length: 50 }, (_, i) => ({
      id: 'recent-' + i,
      createdBy: 'a',
      title: 'Search target',
      projectPath: 'fixture/recent',
      threadMetadata: archive,
    })),
    { id: 'older', createdBy: 'a', title: 'Search target', projectPath: 'fixture/older', threadMetadata: archive },
    { id: 'foreign', createdBy: 'b', title: 'Search target', projectPath: 'fixture/older', threadMetadata: archive },
    { id: 'active', createdBy: 'a', title: 'Search target', projectPath: 'fixture/older' },
  ];
  const service = createThreadStorageLifecycle(
    { list: async () => rows },
    {
      async get() {
        assert.fail('archive read touched the operation journal');
      },
    },
  );
  const owner = { owner: 'a', instanceId: 'test', assertCurrent: async () => {} };
  const list = (fields = {}) => service({ action: 'list-archived', ...fields }, owner);
  const first = await list();
  assert.equal(first.archived.length, 50);
  assert.equal(first.nextOffset, 50);
  assert.deepEqual(
    (await list({ offset: 50 })).archived.map(({ threadId }) => threadId),
    ['older'],
  );
  const filtered = await list({ query: '  TARGET ', project: 'OLDER' });
  assert.deepEqual(
    filtered.archived.map(({ threadId }) => threadId),
    ['older'],
  );
  assert.equal(filtered.nextOffset, null);
});

test('paginates only the current account trash and restores the older record', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const root = await mkdtemp(join(tmpdir(), 'storage-trash-page-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const threads = new ThreadStore();
  const older = await threads.create('a', 'recover row 51');
  assert.equal(await threads.softDelete(older.id), true);
  t.mock.timers.tick(1000);
  for (let index = 0; index < 50; index++) {
    const recent = await threads.create('a', `recent ${index}`);
    assert.equal(await threads.softDelete(recent.id), true);
  }
  const foreign = await threads.create('b', 'foreign recycle record');
  assert.equal(await threads.softDelete(foreign.id), true);
  const system = await threads.create('a', 'system recycle record');
  await threads.updateSystemKind(system.id, 'connector_hub');
  assert.equal(await threads.softDelete(system.id), true);

  const entries = new Map();
  const service = createThreadStorageLifecycle(
    threads,
    {
      async get(namespace, key) {
        return entries.get(namespace + key);
      },
      async compareAndSet(namespace, key, revision, value) {
        const entry = entries.get(namespace + key);
        if ((entry?.revision ?? null) !== revision) return { applied: false };
        const next = (revision ?? 0) + 1;
        entries.set(namespace + key, { revision: next, value });
        return { applied: true, revision: next };
      },
    },
    {
      transcripts: createManagedTranscriptTrash(root, 'a'),
      async guard() {
        return () => {};
      },
    },
  );
  const owner = { owner: 'a', instanceId: 'fixture', assertCurrent: async () => {} };
  const list = (fields = {}) => service({ action: 'list-trash', ...fields }, owner);
  const first = await list();
  assert.equal(first.trash.length, 50);
  assert.ok(!first.trash.some(({ threadId }) => [older.id, foreign.id, system.id].includes(threadId)));
  assert.equal(first.nextOffset, 50);
  const last = await list({ offset: first.nextOffset });
  assert.deepEqual(
    last.trash.map(({ threadId }) => threadId),
    [older.id],
  );
  assert.equal(last.nextOffset, null);
  assert.deepEqual(await list({ offset: -1 }), { reason: 'invalid-request' });

  assert.deepEqual(await service({ action: 'plan', threadId: foreign.id, intent: 'restore' }, owner), {
    reason: 'thread-unavailable',
  });
  const plan = await service({ action: 'plan', threadId: last.trash[0].threadId, intent: 'restore' }, owner);
  const restored = await service(
    { action: 'apply', planId: plan.planId, operationId: plan.planId, selectedIds: [] },
    owner,
  );
  assert.equal(restored.state, 'applied');
  assert.equal((await threads.get(older.id)).deletedAt ?? null, null);
  assert.ok((await threads.get(foreign.id)).deletedAt);
  assert.ok((await threads.get(system.id)).deletedAt);
  assert.equal((await list()).nextOffset, null);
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
  assert.equal(await threads.restore(thread.id), true);

  let revoked = false;
  const dropping = {
    ...scope,
    lease: randomUUID(),
    assertCurrent: async () => {
      if (revoked && !existsSync(original)) throw new Error('fixture-revoked-after-rename');
    },
  };
  const beforeRestart = await service({ action: 'plan', threadId: thread.id, intent: 'trash' }, dropping);
  const interrupted = { ...apply, planId: beforeRestart.planId, operationId: beforeRestart.planId };
  revoked = true;
  await assert.rejects(service(interrupted, dropping), /fixture-revoked-after-rename/);
  assert.equal((await threads.get(thread.id)).deletedAt ?? null, null);
  assert.equal(await service.retainedTranscriptPath('b', thread.id), undefined);
  assert.equal(
    await service.retainedTranscriptPath('a', thread.id),
    join(transcripts.quarantineRoot, interrupted.operationId),
  );
  const replacement = { ...scope, instanceId: 'fresh-install', lease: randomUUID() };
  const resumed = await service({ action: 'plan', threadId: thread.id, intent: 'trash' }, replacement);
  assert.notEqual(resumed.planId, interrupted.planId);
  assert.equal(resumed.operationId, interrupted.operationId);
  const retry = { ...interrupted, planId: resumed.planId };
  const replies = await Promise.all([service(retry, replacement), service(retry, replacement)]);
  assert.equal(replies.filter((reply) => reply.state === 'applied').length, 1);
  assert.equal(replies.filter((reply) => reply.reason === 'operation-running').length, 1);
  assert.deepEqual(await service.restoreLinked(thread.id, 'a', 'a'), {});
  assert.equal(await readFile(join(original, 'events.ndjson'), 'utf8'), 'original');

  revoked = false;
  const pending = await service({ action: 'plan', threadId: thread.id, intent: 'trash' }, dropping);
  revoked = true;
  await assert.rejects(
    service({ ...apply, planId: pending.planId, operationId: pending.planId }, dropping),
    /fixture-revoked-after-rename/,
  );
  assert.deepEqual(await service.restoreLinked(thread.id, 'a', 'a'), {});
  assert.equal(await readFile(join(original, 'events.ndjson'), 'utf8'), 'original');

  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'a' });
  let enabled = true;
  await app.register(threadsRoutes, {
    threadStore: threads,
    archiveAvailable: () => enabled,
    threadStorageLifecycle: service,
    threadStorageLifecycleOwner: 'a',
  });
  async function session(userId, remoteAddress) {
    const response = await app.inject({ url: '/api/session', remoteAddress });
    assert.equal(response.json().userId, userId);
    return { cookie: response.headers['set-cookie'].split(';')[0] };
  }
  const ownerHeaders = await session('a');
  const anotherOwnerSession = await session('a');
  const accountHeaders = await session('default-user', '192.0.2.7');
  const host = (payload, headers = ownerHeaders) =>
    app.inject({ method: 'POST', url: '/api/threads/storage-lifecycle', headers, payload });
  const sidebarIntent = { action: 'plan', threadId: thread.id, intent: 'trash' };
  assert.equal((await host(sidebarIntent, { 'x-cat-cafe-user': 'a' })).statusCode, 401);
  assert.equal((await host(sidebarIntent, accountHeaders)).statusCode, 404);
  assert.equal(
    (await app.inject({ method: 'DELETE', url: `/api/threads/${thread.id}`, headers: accountHeaders })).statusCode,
    403,
  );
  for (const pluginEnabled of [true, false]) {
    enabled = pluginEnabled;
    const own = await threads.create('default-user', `sidebar fixture ${enabled}`);
    const url = `/api/threads/${own.id}`;
    assert.equal((await host({ ...sidebarIntent, threadId: own.id }, accountHeaders)).statusCode, 404);
    assert.equal((await threads.get(own.id)).deletedAt, undefined, 'cancelling after preflight retains the thread');
    const deleted = await app.inject({ method: 'DELETE', url, headers: accountHeaders });
    assert.equal(deleted.statusCode, 204, deleted.body);
    assert.ok((await threads.get(own.id)).deletedAt);
    assert.equal((await app.inject({ method: 'POST', url: url + '/restore', headers: ownerHeaders })).statusCode, 403);
    const restored = await app.inject({ method: 'POST', url: url + '/restore', headers: accountHeaders });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal((await threads.get(own.id)).deletedAt ?? null, null);
  }
  const preview = await host(sidebarIntent);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().transcript, true);
  assert.ok(existsSync(original));
  const planId = preview.json().planId;
  const sidebarApply = { action: 'apply', planId, operationId: planId, selectedIds: [] };
  assert.deepEqual(await service(sidebarApply, scope), { reason: 'plan-unavailable' });
  const rejected = await host(sidebarApply, anotherOwnerSession);
  assert.equal(rejected.statusCode, 409, rejected.body);
  assert.equal(rejected.json().code, 'plan-unavailable');
  assert.ok(existsSync(original));
  const sidebarReceipt = await host(sidebarApply);
  assert.equal(sidebarReceipt.statusCode, 200, sidebarReceipt.body);
  assert.equal(sidebarReceipt.json().state, 'applied');
  assert.equal((await host(sidebarApply)).body, sidebarReceipt.body);
  assert.ok(!existsSync(original));
  const sidebarRestore = await app.inject({
    method: 'POST',
    url: `/api/threads/${thread.id}/restore`,
    headers: ownerHeaders,
  });
  assert.equal(sidebarRestore.statusCode, 200, sidebarRestore.body);
  assert.equal(await readFile(join(original, 'events.ndjson'), 'utf8'), 'original');
});
