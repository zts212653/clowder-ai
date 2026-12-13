/**
 * Thread API endpoint tests
 * POST /api/threads, GET /api/threads, GET /api/threads/:id,
 * PATCH /api/threads/:id, DELETE /api/threads/:id
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { canonicalTestMessageInput } from './helpers/message-from-fixtures.js';

describe('Thread API', () => {
  let app;
  let threadStore;
  let conciergeThreadService;
  let tmpRoots = [];
  let originalWorkspaceRoot;
  let originalRuntimeRoot;

  beforeEach(async () => {
    originalWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
    originalRuntimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT;
    tmpRoots = [];

    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { ConciergeThreadService } = await import('../dist/domains/concierge/ConciergeThreadService.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');

    threadStore = new ThreadStore();
    conciergeThreadService = new ConciergeThreadService({ threadStore });
    app = Fastify();
    await app.register(threadsRoutes, { threadStore, conciergeThreadService });
    await app.ready();
  });

  afterEach(async () => {
    if (app) await app.close();
    if (originalWorkspaceRoot === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = originalWorkspaceRoot;
    if (originalRuntimeRoot === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
    else process.env.CAT_CAFE_RUNTIME_ROOT = originalRuntimeRoot;
    await Promise.all(tmpRoots.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function createTempWorkspace() {
    const dir = await mkdtemp(join(process.cwd(), '.tmp-bootcamp-workspace-'));
    tmpRoots.push(dir);
    return realpath(dir);
  }

  it('POST /api/threads creates a thread', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'My Chat' },
    });
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.ok(body.id);
    assert.equal(body.title, 'My Chat');
    assert.equal(body.createdBy, 'alice');
    assert.deepEqual(body.participants, []);
  });

  it('POST /api/threads replays one owner-scoped conversation for the same idempotency key', async () => {
    const request = {
      method: 'POST',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: {
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        projectPath: 'default',
      },
    };

    const first = await app.inject(request);
    const replay = await app.inject(request);
    assert.equal(first.statusCode, 201);
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.json().id, first.json().id);
    assert.equal(replay.json().title, null);

    const listed = await app.inject({
      method: 'GET',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(listed.json().threads.filter((thread) => thread.id === first.json().id).length, 1);
  });

  it('POST /api/threads scopes the same idempotency key to the authenticated owner', async () => {
    const payload = { idempotencyKey: '22222222-2222-4222-8222-222222222222' };
    const alice = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
      payload,
    });
    const bob = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'bob' },
      payload,
    });

    assert.equal(alice.statusCode, 201);
    assert.equal(bob.statusCode, 201);
    assert.notEqual(bob.json().id, alice.json().id);
  });

  it('POST /api/threads atomically persists the preferred cat and pin for a new meeting destination', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'Meeting destination', preferredCats: ['codex-sol'], pinned: true },
    });

    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.preferredCats, ['codex-sol']);
    assert.equal(body.pinned, true);
    const stored = await threadStore.get(body.id);
    assert.deepEqual(stored.preferredCats, ['codex-sol']);
    assert.equal(stored.pinned, true);
  });

  it('POST /api/threads keeps omitted projectPath as default', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'Lobby Chat' },
    });
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.equal(body.projectPath, 'default');
  });

  it('POST /api/threads binds bootcamp threads without projectPath to CAT_CAFE_WORKSPACE_ROOT', async () => {
    const workspaceRoot = await createTempWorkspace();
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;

    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: {
        userId: 'alice',
        title: '猫猫训练营',
        bootcampState: { v: 1, phase: 'phase-1-intro', startedAt: Date.now() },
      },
    });

    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.equal(body.projectPath, workspaceRoot);
  });

  it('POST /api/threads refuses bootcamp threads in runtime mode when workspace root is missing', async () => {
    const runtimeRoot = await createTempWorkspace();
    delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;

    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: {
        userId: 'alice',
        title: '猫猫训练营',
        bootcampState: { v: 1, phase: 'phase-1-intro', startedAt: Date.now() },
      },
    });

    assert.equal(res.statusCode, 500);
    const body = JSON.parse(res.body);
    assert.match(body.error, /Bootcamp workspace root/);
  });

  it('POST /api/threads rejects a new runtime binding without substituting the workspace', async () => {
    const runtimeRoot = await createTempWorkspace();
    const workspaceRoot = await createTempWorkspace();
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    const create = (projectPath) =>
      app.inject({
        method: 'POST',
        url: '/api/threads',
        payload: { userId: 'alice', title: 'New project', projectPath },
      });
    const res = await create(runtimeRoot);
    assert.equal(res.statusCode, 403, res.body);
    assert.match(res.json().error, /runtime.*read.only/i);
    assert.deepEqual(await readdir(runtimeRoot), []);
    assert.deepEqual(await readdir(workspaceRoot), []);
    const list = await app.inject({ url: '/api/threads', headers: { 'x-cat-cafe-user': 'alice' } });
    assert.ok(!list.json().threads.some((thread) => thread.title === 'New project'));

    const ordinary = await create(workspaceRoot);
    assert.equal(ordinary.statusCode, 201, ordinary.body);
    assert.equal(ordinary.json().projectPath, workspaceRoot);
    process.env.CAT_CAFE_WORKSPACE_ROOT = runtimeRoot;
    const sameRoot = await create(runtimeRoot);
    assert.equal(sameRoot.statusCode, 201, sameRoot.body);
    assert.equal(sameRoot.json().projectPath, runtimeRoot);

    process.env.CAT_CAFE_RUNTIME_ROOT = join(runtimeRoot, 'missing');
    const unknown = await create(workspaceRoot);
    assert.equal(unknown.statusCode, 500, unknown.body);
    assert.match(unknown.json().error, /configuration is invalid/i);
  });

  it('POST /api/threads with pinned=true creates a pinned thread', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'Pinned Chat', pinned: true },
    });
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.equal(body.pinned, true);
    assert.ok(body.pinnedAt);
  });

  it('POST /api/threads with backlogItemId links the thread when item exists', async () => {
    // Pre-create the backlog item so validation passes
    const { BacklogStore } = await import('../dist/domains/cats/services/stores/ports/BacklogStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');

    const backlogStore = new BacklogStore();
    const item = backlogStore.create({
      userId: 'alice',
      title: 'F095 Sidebar',
      summary: 'sidebar nav',
      priority: 'medium',
      tags: [],
      createdBy: 'user',
    });

    const localThreadStore = new ThreadStore();
    const localApp = Fastify();
    await localApp.register(threadsRoutes, { threadStore: localThreadStore, backlogStore });
    await localApp.ready();

    const res = await localApp.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'Feat Thread', backlogItemId: item.id },
    });
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.equal(body.backlogItemId, item.id);

    await localApp.close();
  });

  it('POST /api/threads rejects non-existent backlogItemId with 400', async () => {
    const { BacklogStore } = await import('../dist/domains/cats/services/stores/ports/BacklogStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');

    const backlogStore = new BacklogStore();
    // No items created — 'ghost-feat' does not exist

    const localThreadStore = new ThreadStore();
    const localApp = Fastify();
    await localApp.register(threadsRoutes, { threadStore: localThreadStore, backlogStore });
    await localApp.ready();

    const res = await localApp.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'Ghost Thread', backlogItemId: 'ghost-feat' },
    });
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body);
    assert.ok(body.error?.includes('backlog'));

    await localApp.close();
  });

  it('POST /api/threads rejects cross-user backlogItemId with 400', async () => {
    const { BacklogStore } = await import('../dist/domains/cats/services/stores/ports/BacklogStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');

    const backlogStore = new BacklogStore();
    // Create item owned by bob
    const bobItem = backlogStore.create({
      userId: 'bob',
      title: 'Bob Feature',
      summary: 'bob only',
      priority: 'medium',
      tags: [],
      createdBy: 'user',
    });

    const localThreadStore = new ThreadStore();
    const localApp = Fastify();
    await localApp.register(threadsRoutes, { threadStore: localThreadStore, backlogStore });
    await localApp.ready();

    // Alice tries to link bob's item
    const res = await localApp.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { userId: 'alice', title: 'Cross User', backlogItemId: bobItem.id },
    });
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body);
    assert.ok(body.error?.includes('backlog'));

    await localApp.close();
  });

  it('POST /api/threads returns 401 for missing identity', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      payload: { title: 'No User' },
    });
    assert.equal(res.statusCode, 401);
  });

  it('POST /api/threads trusts localhost origin fallback and creates thread as default-user', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads',
      headers: { origin: 'http://localhost:3003' },
      payload: { title: 'Trusted Browser Create' },
    });
    assert.equal(res.statusCode, 201);
    const body = JSON.parse(res.body);
    assert.equal(body.title, 'Trusted Browser Create');
    assert.equal(body.createdBy, 'default-user');
  });

  it('GET /api/threads lists user threads', async () => {
    threadStore.create('alice', 'Thread A');
    threadStore.create('alice', 'Thread B');
    threadStore.create('bob', 'Thread C');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const body = JSON.parse(res.body);
    // alice has 2 custom + default thread
    const titles = body.threads.map((t) => t.title);
    assert.ok(titles.includes('Thread A'));
    assert.ok(titles.includes('Thread B'));
    assert.ok(!titles.includes('Thread C'));
  });

  it('GET /api/threads?view=sidebar omits threadMemory without changing the default thread contract', async () => {
    const thread = threadStore.create('alice', 'Sidebar summary', '/projects/cat-cafe');
    threadStore.updateThreadMemory(thread.id, {
      version: 1,
      updatedAt: Date.now(),
      sessionsIncorporated: 3,
      summary: 'A deliberately large memory payload that belongs in thread detail, not the sidebar list.',
      decisions: ['Keep detailed memory out of list projections.'],
      openQuestions: [],
    });
    threadStore.updatePin(thread.id, true);

    const [defaultRes, sidebarRes] = await Promise.all([
      app.inject({
        method: 'GET',
        url: '/api/threads',
        headers: { 'x-cat-cafe-user': 'alice' },
      }),
      app.inject({
        method: 'GET',
        url: '/api/threads?view=sidebar',
        headers: { 'x-cat-cafe-user': 'alice' },
      }),
    ]);

    assert.equal(defaultRes.statusCode, 200);
    assert.equal(sidebarRes.statusCode, 200);
    const defaultThread = JSON.parse(defaultRes.body).threads.find((candidate) => candidate.id === thread.id);
    const sidebarThread = JSON.parse(sidebarRes.body).threads.find((candidate) => candidate.id === thread.id);
    assert.equal(defaultThread.threadMemory.summary.startsWith('A deliberately large'), true);
    assert.equal('threadMemory' in sidebarThread, false);
    assert.equal(sidebarThread.title, 'Sidebar summary');
    assert.equal(sidebarThread.projectPath, '/projects/cat-cafe');
    assert.equal(sidebarThread.pinned, true);
  });

  it('marks a disconnected historical project only in this sidebar read and detects its return', async () => {
    const path = join(await createTempWorkspace(), 'disconnected');
    const stored = threadStore.create('alice', 'Imported conversation', path);
    const sidebar = async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/threads?view=sidebar&scope=startup&details=deferred',
        headers: { 'x-cat-cafe-user': 'alice' },
      });
      assert.equal(response.statusCode, 200);
      return response.json().threads.find(({ id }) => id === stored.id);
    };
    const missing = await sidebar();
    assert.equal(missing.projectPath, path);
    assert.equal(missing.projectUnavailable, true);
    assert.equal((await threadStore.get(stored.id)).projectUnavailable, undefined);
    await mkdir(path);
    const restored = await sidebar();
    assert.equal(restored.projectPath, path);
    assert.equal(restored.projectUnavailable, undefined);
  });

  it('GET /api/threads migrates legacy runtime paths before exposing project selectors', async () => {
    const runtimeRoot = await createTempWorkspace();
    const workspaceRoot = await createTempWorkspace();
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    const legacyThread = threadStore.create('alice', 'Legacy runtime thread', runtimeRoot);

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const listed = JSON.parse(res.body).threads.find((thread) => thread.id === legacyThread.id);
    assert.equal(listed.projectPath, workspaceRoot);
    assert.equal((await threadStore.get(legacyThread.id)).projectPath, workspaceRoot);
  });

  it('GET /api/threads migrates a legacy runtime thread on the first filtered request', async () => {
    const runtimeRoot = await createTempWorkspace();
    const workspaceRoot = await createTempWorkspace();
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    const legacyThread = threadStore.create('alice', 'Filtered legacy runtime thread', runtimeRoot);

    const filteredRes = await app.inject({
      method: 'GET',
      url: `/api/threads?projectPath=${encodeURIComponent(runtimeRoot)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(filteredRes.statusCode, 200);
    const filteredIds = JSON.parse(filteredRes.body).threads.map((thread) => thread.id);
    assert.ok(filteredIds.includes(legacyThread.id));
    assert.equal((await threadStore.get(legacyThread.id)).projectPath, workspaceRoot);
  });

  it('GET /api/threads resets a stale runtime descendant to the safe default project', async () => {
    const runtimeRoot = await createTempWorkspace();
    const workspaceRoot = await createTempWorkspace();
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    const staleRuntimePath = join(runtimeRoot, 'deleted-project');
    const legacyThread = threadStore.create('alice', 'Stale runtime thread', staleRuntimePath);

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const listed = JSON.parse(res.body).threads.find((thread) => thread.id === legacyThread.id);
    assert.equal(listed.projectPath, 'default');
    assert.equal((await threadStore.get(legacyThread.id)).projectPath, 'default');
  });

  it('GET /api/threads trusts localhost origin fallback and lists default-user threads', async () => {
    threadStore.create('default-user', 'Browser Thread');
    threadStore.create('bob', 'Bob Thread');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads',
      headers: { origin: 'http://localhost:3003' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const titles = body.threads.map((t) => t.title);
    assert.ok(titles.includes('Browser Thread'));
    assert.ok(!titles.includes('Bob Thread'));
  });

  // [F155 Phase B] guideState removed from Thread — redaction test no longer applicable

  it('GET /api/threads supports case-insensitive title search via q', async () => {
    threadStore.create('alice', 'Frontend polish');
    threadStore.create('alice', 'Backend Thread Search');
    threadStore.create('alice', 'Random chat');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?q=thread',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const titles = body.threads.map((t) => t.title);
    assert.deepEqual(titles, ['Backend Thread Search']);
  });

  it('GET /api/threads matches exact threadId via q', async () => {
    const t = threadStore.create('alice', 'Some thread');
    threadStore.create('alice', 'Another thread');

    const res = await app.inject({
      method: 'GET',
      url: `/api/threads?q=${t.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.threads.length, 1);
    assert.equal(body.threads[0].id, t.id);
  });

  it('GET /api/threads filters by backlogItemIds without leaking other user threads', async () => {
    const aliceThread = threadStore.create('alice', 'Alice Linked');
    const bobThread = threadStore.create('bob', 'Bob Linked');
    const aliceOther = threadStore.create('alice', 'Alice Unlinked');

    threadStore.linkBacklogItem(aliceThread.id, 'b-alice-1');
    threadStore.linkBacklogItem(bobThread.id, 'b-bob-1');
    threadStore.linkBacklogItem(aliceOther.id, 'b-alice-2');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?backlogItemIds=b-alice-1,b-bob-1',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const threadIds = body.threads.map((thread) => thread.id);
    const titles = body.threads.map((thread) => thread.title);

    assert.ok(threadIds.includes(aliceThread.id));
    assert.ok(!threadIds.includes(bobThread.id));
    assert.ok(!threadIds.includes(aliceOther.id));
    assert.ok(!titles.includes('Bob Linked'));
  });

  it('GET /api/threads rejects backlogItemIds with more than 50 IDs', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `id-${i}`).join(',');
    const res = await app.inject({
      method: 'GET',
      url: `/api/threads?backlogItemIds=${encodeURIComponent(ids)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body);
    assert.ok(body.error?.includes('50'));
  });

  it('GET /api/threads accepts backlogItemIds with exactly 50 IDs', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `id-${i}`).join(',');
    const res = await app.inject({
      method: 'GET',
      url: `/api/threads?backlogItemIds=${encodeURIComponent(ids)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 200);
  });

  it('GET /api/threads supports hasBacklogItemId=true without leaking other user threads', async () => {
    const aliceLinked = threadStore.create('alice', 'Alice Linked');
    const aliceUnlinked = threadStore.create('alice', 'Alice Unlinked');
    const bobLinked = threadStore.create('bob', 'Bob Linked');

    threadStore.linkBacklogItem(aliceLinked.id, 'b-alice-linked');
    threadStore.linkBacklogItem(bobLinked.id, 'b-bob-linked');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?hasBacklogItemId=true',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const threadIds = body.threads.map((thread) => thread.id);
    const titles = body.threads.map((thread) => thread.title);

    assert.ok(threadIds.includes(aliceLinked.id));
    assert.ok(!threadIds.includes(aliceUnlinked.id));
    assert.ok(!threadIds.includes(bobLinked.id));
    assert.ok(!titles.includes('Bob Linked'));
  });

  it('GET /api/threads treats hasBacklogItemId=false as no filter', async () => {
    const aliceLinked = threadStore.create('alice', 'Alice Linked');
    const aliceUnlinked = threadStore.create('alice', 'Alice Unlinked');
    const bobLinked = threadStore.create('bob', 'Bob Linked');

    threadStore.linkBacklogItem(aliceLinked.id, 'b-alice-linked');
    threadStore.linkBacklogItem(bobLinked.id, 'b-bob-linked');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?hasBacklogItemId=false',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const threadIds = body.threads.map((thread) => thread.id);
    const titles = body.threads.map((thread) => thread.title);

    assert.ok(threadIds.includes(aliceLinked.id));
    assert.ok(threadIds.includes(aliceUnlinked.id));
    assert.ok(!threadIds.includes(bobLinked.id));
    assert.ok(!titles.includes('Bob Linked'));
  });

  it('GET /api/threads with featureIds returns threadsByFeature grouped by title match', async () => {
    threadStore.create('alice', 'f058 phase A 实现');
    threadStore.create('alice', 'f058 phase B review');
    threadStore.create('alice', 'f042 prompt audit');
    threadStore.create('alice', 'unrelated thread');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?featureIds=f058,f042',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(body.threadsByFeature);
    assert.equal(body.threadsByFeature.F058?.length, 2);
    assert.equal(body.threadsByFeature.F042?.length, 1);
    assert.equal(body.threadsByFeature.F042[0].title, 'f042 prompt audit');
  });

  it('GET /api/threads with featureIds matches titles without leading zeros (f063 → f63)', async () => {
    threadStore.create('alice', 'f63 文件概览的冷启动守护');
    threadStore.create('alice', 'f63 文件预览');
    threadStore.create('alice', 'f063 padded title');

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?featureIds=F063',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(body.threadsByFeature);
    // Should match both "f63" (no leading zero) and "f063" (padded) variants
    assert.equal(body.threadsByFeature.F063?.length, 3);
  });

  it('GET /api/threads with featureIds rejects more than 50 IDs', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `f${String(i).padStart(3, '0')}`).join(',');
    const res = await app.inject({
      method: 'GET',
      url: `/api/threads?featureIds=${encodeURIComponent(ids)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 400);
    const body = JSON.parse(res.body);
    assert.ok(body.error?.includes('50'));
  });

  it('GET /api/threads/:id returns thread details', async () => {
    const thread = threadStore.create('alice', 'Details Test');

    const res = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.id, thread.id);
    assert.equal(body.title, 'Details Test');
  });

  it('the owner can find the one canonical concierge carrier by title or ID and open its exact detail', async () => {
    const threadId = await conciergeThreadService.getOrCreate('alice');
    await threadStore.updateTitle(threadId, '砚砚喵Live F317 - 猫猫球线程');
    const orphan = threadStore.create('alice', 'old concierge orphan');
    threadStore.updateThreadKind(orphan.id, 'concierge');

    for (const url of ['/api/threads?view=sidebar', '/api/threads?q=砚砚喵Live', `/api/threads?q=${threadId}`]) {
      const res = await app.inject({ method: 'GET', url, headers: { 'x-cat-cafe-user': 'alice' } });
      assert.equal(res.statusCode, 200);
      const ids = JSON.parse(res.body).threads.map((thread) => thread.id);
      assert.ok(ids.includes(threadId), `canonical carrier missing from ${url}`);
      assert.ok(!ids.includes(orphan.id), `orphan must not become another entry in ${url}`);
    }

    const detail = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(detail.statusCode, 200);
    assert.equal(JSON.parse(detail.body).title, '砚砚喵Live F317 - 猫猫球线程');
    assert.equal(JSON.parse(detail.body).threadKind, 'concierge');
  });

  it('another owner cannot discover or rename the canonical concierge carrier', async () => {
    const threadId = await conciergeThreadService.getOrCreate('alice');
    for (const url of ['/api/threads?view=sidebar', `/api/threads?q=${threadId}`]) {
      const res = await app.inject({ method: 'GET', url, headers: { 'x-cat-cafe-user': 'bob' } });
      assert.ok(!JSON.parse(res.body).threads.some((thread) => thread.id === threadId));
    }
    const detail = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { 'x-cat-cafe-user': 'bob' },
    });
    assert.equal(detail.statusCode, 404);
    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${threadId}`,
      headers: { 'x-cat-cafe-user': 'bob' },
      payload: { title: 'stolen title' },
    });
    assert.equal(rename.statusCode, 404);
  });

  it('shows the stored legacy concierge carrier to its key owner without exposing it to others', async () => {
    const threadId = await conciergeThreadService.getOrCreate('alice');
    const thread = await threadStore.get(threadId);
    thread.createdBy = 'concierge-system';
    thread.title = null;
    const ownerList = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const canonical = JSON.parse(ownerList.body).threads.find((entry) => entry.id === threadId);
    assert.equal(canonical?.title, '猫猫球 · 伴随对话');
    const ownerDetail = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(ownerDetail.statusCode, 200);
    const foreignDetail = await app.inject({
      method: 'GET',
      url: `/api/threads/${threadId}`,
      headers: { 'x-cat-cafe-user': 'bob' },
    });
    assert.equal(foreignDetail.statusCode, 404);
  });

  it('GET /api/threads/:id migrates and persists a legacy runtime projectPath', async () => {
    const runtimeRoot = await createTempWorkspace();
    const workspaceRoot = await createTempWorkspace();
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    const legacyThread = threadStore.create('alice', 'Legacy runtime details', runtimeRoot);

    const res = await app.inject({ method: 'GET', url: `/api/threads/${legacyThread.id}` });

    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).projectPath, workspaceRoot);
    assert.equal((await threadStore.get(legacyThread.id)).projectPath, workspaceRoot);
  });

  // [F155 Phase B] guideState removed from Thread — redaction test no longer applicable

  it('GET /api/threads/:id returns 404 for nonexistent', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/threads/nonexistent-id',
    });
    assert.equal(res.statusCode, 404);
  });

  it('PATCH /api/threads/:id updates title', async () => {
    const thread = threadStore.create('alice', 'Old Title');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { title: 'New Title' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.title, 'New Title');
  });

  it('PATCH /api/threads/:id persists the explicitly selected cat for retry delivery', async () => {
    const thread = threadStore.create('default-user', 'Meeting destination without a cat');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredCats: ['codex-sol'] },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.preferredCats, ['codex-sol']);
    assert.deepEqual((await threadStore.get(thread.id)).preferredCats, ['codex-sol']);
  });

  it('PATCH /api/threads/:id queues an exact owner title observation without requiring immediate indexing', async () => {
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const calls = [];
    const observeThreadIndex = async (input) => {
      calls.push(input);
    };
    const isolated = Fastify();
    await isolated.register(threadsRoutes, { threadStore, observeThreadIndex });
    await isolated.ready();

    const thread = threadStore.create('alice', 'Old Indexed Title');
    const res = await isolated.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: { title: 'New Indexed Title' },
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().title, 'New Indexed Title');
    assert.deepEqual(calls, [{ threadId: thread.id, userId: 'alice' }]);

    await isolated.close();
  });

  it('PATCH /api/threads/:id persists bubble display overrides via detail and list reads', async () => {
    const thread = threadStore.create('default-user', 'Bubble Override Test');

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { bubbleThinking: 'collapsed', bubbleCli: 'expanded' },
    });
    assert.equal(patchRes.statusCode, 200);
    const patched = JSON.parse(patchRes.body);
    assert.equal(patched.bubbleThinking, 'collapsed');
    assert.equal(patched.bubbleCli, 'expanded');

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
    });
    assert.equal(detailRes.statusCode, 200);
    const detail = JSON.parse(detailRes.body);
    assert.equal(detail.bubbleThinking, 'collapsed');
    assert.equal(detail.bubbleCli, 'expanded');

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/threads',
    });
    assert.equal(listRes.statusCode, 200);
    const listBody = JSON.parse(listRes.body);
    const listed = listBody.threads.find((item) => item.id === thread.id);
    assert.ok(listed, 'thread should be present in list');
    assert.equal(listed.bubbleThinking, 'collapsed');
    assert.equal(listed.bubbleCli, 'expanded');
  });

  it('PATCH /api/threads/:id clears bubble display overrides when set back to global', async () => {
    const thread = threadStore.create('default-user', 'Bubble Clear Test');
    threadStore.updateBubbleDisplay(thread.id, 'bubbleThinking', 'collapsed');
    threadStore.updateBubbleDisplay(thread.id, 'bubbleCli', 'expanded');

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { bubbleThinking: 'global', bubbleCli: 'global' },
    });
    assert.equal(patchRes.statusCode, 200);
    const patched = JSON.parse(patchRes.body);
    assert.equal(patched.bubbleThinking, undefined);
    assert.equal(patched.bubbleCli, undefined);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/threads/${thread.id}`,
    });
    assert.equal(detailRes.statusCode, 200);
    const detail = JSON.parse(detailRes.body);
    assert.equal(detail.bubbleThinking, undefined);
    assert.equal(detail.bubbleCli, undefined);
  });

  it('PATCH /api/threads/:id persists via threadStore.updateTitle (regression: Redis)', async () => {
    const persisted = {
      id: 'thread-1',
      projectPath: 'default',
      title: 'Original Title',
      createdBy: 'alice',
      participants: [],
      lastActiveAt: Date.now(),
      createdAt: Date.now(),
    };

    const fakeStore = {
      create: () => persisted,
      get: (threadId) => {
        if (threadId !== persisted.id) return null;
        // Simulate Redis hydration: return a fresh object on every read
        return {
          ...persisted,
          participants: [...persisted.participants],
        };
      },
      list: () => [persisted],
      listByProject: () => [persisted],
      addParticipants: () => {},
      getParticipants: () => [],
      updateTitle: (threadId, title) => {
        if (threadId === persisted.id) persisted.title = title;
      },
      updateLastActive: () => {},
      delete: () => true,
    };

    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const isolated = Fastify();
    await isolated.register(threadsRoutes, { threadStore: fakeStore });
    await isolated.ready();

    const res = await isolated.inject({
      method: 'PATCH',
      url: `/api/threads/${persisted.id}`,
      payload: { title: 'Renamed Title' },
    });

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.title, 'Renamed Title');
    assert.equal(persisted.title, 'Renamed Title');

    await isolated.close();
  });

  it('PATCH /api/threads/:id returns 404 for nonexistent', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/threads/nonexistent-id',
      payload: { title: 'New Title' },
    });
    assert.equal(res.statusCode, 404);
  });

  it('PATCH /api/threads/:id returns 400 for blank title', async () => {
    const thread = threadStore.create('alice', 'Title Before');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { title: '   ' },
    });

    assert.equal(res.statusCode, 400);
  });

  it('PATCH /api/threads/:id sets pinned=true', async () => {
    const thread = threadStore.create('alice', 'Pin Test');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { pinned: true },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.pinned, true);
    assert.ok(body.pinnedAt > 0);
  });

  it('PATCH /api/threads/:id sets pinned=false', async () => {
    const thread = threadStore.create('alice', 'Unpin Test');
    threadStore.updatePin(thread.id, true);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { pinned: false },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.pinned, false);
    assert.equal(body.pinnedAt, null);
  });

  it('PATCH /api/threads/:id links and clears an owner-validated backlog item after creation', async () => {
    const { BacklogStore } = await import('../dist/domains/cats/services/stores/ports/BacklogStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const backlogStore = new BacklogStore();
    const localThreadStore = new ThreadStore();
    const item = backlogStore.create({
      userId: 'alice',
      title: 'F322 post-create metadata',
      summary: 'Move feature choice out of first-message admission',
      priority: 'medium',
      tags: ['F322'],
      createdBy: 'user',
    });
    const thread = localThreadStore.create('alice', 'Real conversation');
    const localApp = Fastify();
    await localApp.register(threadsRoutes, { threadStore: localThreadStore, backlogStore });
    await localApp.ready();

    const linked = await localApp.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: { backlogItemId: item.id },
    });
    assert.equal(linked.statusCode, 200, linked.body);
    assert.equal(linked.json().backlogItemId, item.id);

    const cleared = await localApp.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: { backlogItemId: null },
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().backlogItemId, undefined);
    await localApp.close();
  });

  it('PATCH /api/threads/:id refuses foreign backlog items and foreign threads without mutating either', async () => {
    const { BacklogStore } = await import('../dist/domains/cats/services/stores/ports/BacklogStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const backlogStore = new BacklogStore();
    const localThreadStore = new ThreadStore();
    const aliceItem = backlogStore.create({
      userId: 'alice',
      title: 'Alice Feature',
      summary: 'Alice only',
      priority: 'medium',
      tags: [],
      createdBy: 'user',
    });
    const bobItem = backlogStore.create({
      userId: 'bob',
      title: 'Bob Feature',
      summary: 'Bob only',
      priority: 'medium',
      tags: [],
      createdBy: 'user',
    });
    const aliceThread = localThreadStore.create('alice', 'Alice Thread');
    const bobThread = localThreadStore.create('bob', 'Bob Thread');
    const localApp = Fastify();
    await localApp.register(threadsRoutes, { threadStore: localThreadStore, backlogStore });
    await localApp.ready();

    const foreignItem = await localApp.inject({
      method: 'PATCH',
      url: `/api/threads/${aliceThread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: { backlogItemId: bobItem.id },
    });
    assert.equal(foreignItem.statusCode, 400);
    assert.equal((await localThreadStore.get(aliceThread.id)).backlogItemId, undefined);

    const foreignThread = await localApp.inject({
      method: 'PATCH',
      url: `/api/threads/${bobThread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: { backlogItemId: aliceItem.id },
    });
    assert.equal(foreignThread.statusCode, 404);
    assert.equal((await localThreadStore.get(bobThread.id)).backlogItemId, undefined);
    await localApp.close();
  });

  it('PATCH /api/threads/:id sets favorited=true', async () => {
    const thread = threadStore.create('alice', 'Fav Test');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { favorited: true },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.favorited, true);
    assert.ok(body.favoritedAt > 0);
  });

  it('PATCH /api/threads/:id sets favorited=false', async () => {
    const thread = threadStore.create('alice', 'Unfav Test');
    threadStore.updateFavorite(thread.id, true);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { favorited: false },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.favorited, false);
    assert.equal(body.favoritedAt, null);
  });

  it('PATCH /api/threads/:id can update pin and title together', async () => {
    const thread = threadStore.create('alice', 'Multi Update');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { title: 'New Title', pinned: true },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.title, 'New Title');
    assert.equal(body.pinned, true);
  });

  it('PATCH /api/threads/:id rejects mentionActionabilityMode-only payload (field removed)', async () => {
    const thread = threadStore.create('alice', 'Mention Mode Removed');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { mentionActionabilityMode: 'relaxed' },
    });
    assert.equal(res.statusCode, 400, 'mentionActionabilityMode is no longer a valid field');
  });

  it('PATCH /api/threads/:id returns 400 for empty body', async () => {
    const thread = threadStore.create('alice', 'Empty Body');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: {},
    });
    assert.equal(res.statusCode, 400);
  });

  it('PATCH /api/threads/:id rejects multiline routingPolicy reason', async () => {
    const thread = threadStore.create('alice', 'Routing Policy Validation');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: {
        routingPolicy: {
          v: 1,
          scopes: {
            review: {
              avoidCats: ['opus'],
              reason: 'budget\ninject',
            },
          },
        },
      },
    });

    assert.equal(res.statusCode, 400);
  });

  it('DELETE /api/threads/:id soft-deletes thread (Phase D)', async () => {
    const thread = threadStore.create('alice', 'To Delete');

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 204);

    // Thread still exists but has deletedAt set (soft delete)
    const check = threadStore.get(thread.id);
    assert.ok(check, 'thread should still exist after soft delete');
    assert.ok(check.deletedAt, 'deletedAt should be set');
  });

  it('DELETE /api/threads/:id keeps the thread when identity is missing or belongs to another account', async () => {
    const thread = threadStore.create('alice', 'Protected from other accounts');
    const url = `/api/threads/${thread.id}`;
    const anonymous = await app.inject({ method: 'DELETE', url });
    assert.equal(anonymous.statusCode, 401);
    const foreign = await app.inject({ method: 'DELETE', url, headers: { 'x-cat-cafe-user': 'bob' } });
    assert.equal(foreign.statusCode, 403);
    const stored = threadStore.get(thread.id);
    assert.ok(stored);
    assert.ok(!stored.deletedAt);
  });

  it('DELETE /api/threads/:id cannot delete default thread', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/threads/default',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 400);
  });

  it('PATCH /api/threads/:id updates preferredWorkspaceMode', async () => {
    const thread = threadStore.create('alice', 'Community Thread');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredWorkspaceMode: 'community' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.preferredWorkspaceMode, 'community');

    const fetched = await app.inject({ method: 'GET', url: `/api/threads/${thread.id}` });
    assert.equal(JSON.parse(fetched.body).preferredWorkspaceMode, 'community');
  });

  it('PATCH /api/threads/:id persists the distinct F310 product Schedule destination', async () => {
    const thread = threadStore.create('alice', 'Entrusted work Schedule');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredWorkspaceMode: 'product-schedule' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).preferredWorkspaceMode, 'product-schedule');

    const fetched = await app.inject({ method: 'GET', url: `/api/threads/${thread.id}` });
    assert.equal(JSON.parse(fetched.body).preferredWorkspaceMode, 'product-schedule');
  });

  it('PATCH /api/threads/:id rejects invalid preferredWorkspaceMode', async () => {
    const thread = threadStore.create('alice', 'Bad Mode Thread');

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredWorkspaceMode: 'nonexistent' },
    });
    assert.equal(res.statusCode, 400);
  });

  // 砚砚 re-review P2 regression: F233 Phase C C3 trajectory mode end-to-end through
  // PATCH route + ThreadStore. Without trajectory in route schema / Thread union /
  // RedisThreadStore validModes, thread-driven auto-open to trajectory panel blocked.
  it('PATCH /api/threads/:id accepts preferredWorkspaceMode: trajectory (F233 C3)', async () => {
    const thread = threadStore.create('alice', 'F188 提包球 Thread');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredWorkspaceMode: 'trajectory' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.preferredWorkspaceMode, 'trajectory');
    const fetched = await app.inject({ method: 'GET', url: `/api/threads/${thread.id}` });
    assert.equal(JSON.parse(fetched.body).preferredWorkspaceMode, 'trajectory');
  });

  // F246 approval-hub regression (was also missing from route schema before this fix)
  it('PATCH /api/threads/:id accepts preferredWorkspaceMode: approval (F246)', async () => {
    const thread = threadStore.create('alice', 'F246 Approval Thread');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredWorkspaceMode: 'approval' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).preferredWorkspaceMode, 'approval');
  });

  it('PATCH /api/threads/:id accepts preferredWorkspaceMode: eval (F248 Phase D)', async () => {
    const thread = threadStore.create('alice', 'F248 Eval Thread');
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { preferredWorkspaceMode: 'eval' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).preferredWorkspaceMode, 'eval');

    const fetched = await app.inject({ method: 'GET', url: `/api/threads/${thread.id}` });
    assert.equal(JSON.parse(fetched.body).preferredWorkspaceMode, 'eval');
  });
});

describe('Thread soft-delete preserves data (Phase D)', () => {
  let app;
  let threadStore;
  let messageStore;
  let taskStore;
  let memoryStore;

  beforeEach(async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { TaskStore } = await import('../dist/domains/cats/services/stores/ports/TaskStore.js');
    const { createThreadMemoryFixture } = await import('./helpers/thread-memory-fixture.js');
    const { memoryRoutes } = await import('../dist/routes/memory.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');

    threadStore = new ThreadStore();
    messageStore = new MessageStore();
    taskStore = new TaskStore();
    memoryStore = createThreadMemoryFixture();

    app = Fastify();
    await app.register(threadsRoutes, {
      threadStore,
      messageStore,
      taskStore,
    });
    await app.register(memoryRoutes, { memoryStore: () => memoryStore, threadStore });
    await app.ready();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it('DELETE /api/threads/:id soft-deletes but preserves messages, tasks, and memory', async () => {
    const thread = threadStore.create('alice', 'Cascade Test');
    const threadId = thread.id;

    // Add some messages
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'alice',
        catId: null,
        content: 'test message 1',
        mentions: [],
        timestamp: Date.now(),
        threadId,
      }),
    );
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'alice',
        catId: null,
        content: 'test message 2',
        mentions: [],
        timestamp: Date.now() + 1,
        threadId,
      }),
    );

    // Add a task
    taskStore.create({
      threadId,
      title: 'Test task',
      why: 'testing',
      createdBy: 'user',
    });

    // Add memory
    const written = await app.inject({
      method: 'POST',
      url: '/api/memory',
      headers: { 'x-cat-cafe-user': 'alice' },
      payload: { threadId, key: 'test-key', value: 'test-value', updatedBy: 'user' },
    });
    assert.equal(written.statusCode, 201);

    // Verify data exists
    assert.equal(messageStore.getByThread(threadId).length, 2);
    assert.equal(taskStore.listByThread(threadId).length, 1);
    assert.equal((await memoryStore.list(threadId)).length, 1);

    // Soft-delete thread
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${threadId}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 204);

    // Thread still exists with deletedAt (soft delete)
    const after = threadStore.get(threadId);
    assert.ok(after, 'thread should still exist');
    assert.ok(after.deletedAt, 'deletedAt should be set');

    // Data preserved for potential restore
    assert.equal(messageStore.getByThread(threadId).length, 2);
    assert.equal(taskStore.listByThread(threadId).length, 1);
    assert.equal((await memoryStore.list(threadId)).length, 1);
  });
});

describe('Thread delete invocation protection (#35)', () => {
  it('DELETE returns 409 when thread has active invocation', async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');

    const threadStore = new ThreadStore();
    const thread = threadStore.create('alice', 'Active Thread');

    // guardDelete returns acquired:false when thread has active invocation
    const mockTracker = {
      guardDelete: (id) =>
        id === thread.id ? { acquired: false, release: () => {} } : { acquired: true, release: () => {} },
    };

    const app = Fastify();
    await app.register(threadsRoutes, { threadStore, invocationTracker: mockTracker });
    await app.ready();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 409);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'ACTIVE_INVOCATION');

    // Thread should still exist
    assert.ok(threadStore.get(thread.id));

    await app.close();
  });

  it('DELETE succeeds when no active invocation', async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');

    const threadStore = new ThreadStore();
    const thread = threadStore.create('alice', 'Idle Thread');

    let released = false;
    const mockTracker = {
      guardDelete: () => ({
        acquired: true,
        release: () => {
          released = true;
        },
      }),
    };

    const app = Fastify();
    await app.register(threadsRoutes, { threadStore, invocationTracker: mockTracker });
    await app.ready();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 204);
    // Guard must be released after delete
    assert.ok(released, 'delete guard should be released');

    await app.close();
  });

  it('guardDelete blocks start() during async delete window', async () => {
    const { InvocationTracker } = await import('../dist/domains/cats/services/agents/invocation/InvocationTracker.js');

    const tracker = new InvocationTracker();
    const threadId = 'race-test-thread';

    // 1. No active invocation — guard should succeed
    const guard = tracker.guardDelete(threadId);
    assert.ok(guard.acquired, 'guard should be acquired when no active invocation');

    // 2. While guard is held, start() should return pre-aborted controller
    const controller = tracker.start(threadId, 'user1');
    assert.ok(controller.signal.aborted, 'controller should be pre-aborted during delete guard');

    // 3. has() should return false (start didn't register the invocation)
    assert.ok(!tracker.has(threadId), 'thread should not have active invocation during delete guard');

    // 4. Release guard
    guard.release();

    // 5. After release, start() should work normally
    const controller2 = tracker.start(threadId, 'user2');
    assert.ok(!controller2.signal.aborted, 'controller should not be aborted after guard released');
    assert.ok(tracker.has(threadId), 'thread should have active invocation after normal start');

    // Cleanup
    tracker.complete(threadId);
  });
});

describe('Thread delete audit failure resilience (P1 fix)', () => {
  it('DELETE succeeds even when audit log append rejects', async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    const { getEventAuditLog } = await import('../dist/domains/cats/services/orchestration/EventAuditLog.js');

    const threadStore = new ThreadStore();
    const thread = threadStore.create('alice', 'Audit Fail Thread');

    const app = Fastify();
    await app.register(threadsRoutes, { threadStore });
    await app.ready();

    // Mock append to reject (simulates unwritable audit dir)
    const auditLog = getEventAuditLog();
    const originalAppend = auditLog.append.bind(auditLog);
    auditLog.append = () => Promise.reject(new Error('ENOTDIR: simulated audit failure'));

    // Track unhandled rejections
    let unhandled = false;
    const handler = () => {
      unhandled = true;
    };
    process.on('unhandledRejection', handler);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 204);

    // Give event loop a tick for any unhandled rejection to fire
    await new Promise((r) => setTimeout(r, 50));
    process.removeListener('unhandledRejection', handler);

    assert.equal(unhandled, false, 'audit failure must not cause unhandled rejection');
    // Phase D: soft delete — thread exists but has deletedAt
    const after = threadStore.get(thread.id);
    assert.ok(after, 'thread should still exist (soft delete)');
    assert.ok(after.deletedAt, 'deletedAt should be set');

    // Restore
    auditLog.append = originalAppend;
    await app.close();
  });
});

describe('F095 Phase D: Soft delete + trash bin', () => {
  let app;
  let threadStore;

  beforeEach(async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { threadsRoutes } = await import('../dist/routes/threads.js');

    threadStore = new ThreadStore();
    app = Fastify();
    await app.register(threadsRoutes, { threadStore });
    await app.ready();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it('DELETE /api/threads/:id soft-deletes instead of hard-deleting', async () => {
    const thread = threadStore.create('alice', 'Soft Delete Me');

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 204);

    // Thread still exists but has deletedAt set
    const after = threadStore.get(thread.id);
    assert.ok(after, 'thread should still exist after soft delete');
    assert.ok(after.deletedAt, 'deletedAt should be set');
  });

  it('soft-deleted threads are excluded from GET /api/threads list', async () => {
    const t1 = threadStore.create('alice', 'Active Thread');
    const t2 = threadStore.create('alice', 'Deleted Thread');
    threadStore.softDelete(t2.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const body = JSON.parse(res.body);
    const ids = body.threads.map((t) => t.id);
    assert.ok(ids.includes(t1.id), 'active thread should be listed');
    assert.ok(!ids.includes(t2.id), 'soft-deleted thread should not be listed');
  });

  it('POST /api/threads/:id/restore restores a soft-deleted thread', async () => {
    const thread = threadStore.create('alice', 'Restore Me');
    threadStore.softDelete(thread.id);
    assert.ok(threadStore.get(thread.id).deletedAt, 'precondition: should be soft-deleted');

    const res = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/restore`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 200);

    const restored = threadStore.get(thread.id);
    assert.ok(!restored.deletedAt, 'deletedAt should be cleared after restore');
  });

  it('POST /api/threads/:id/restore requires the account that owns a legacy trash item', async () => {
    const thread = threadStore.create('alice', 'Legacy trash');
    threadStore.softDelete(thread.id);
    const url = `/api/threads/${thread.id}/restore`;
    const unauthenticated = await app.inject({ method: 'POST', url });
    assert.equal(unauthenticated.statusCode, 401);
    const foreign = await app.inject({ method: 'POST', url, headers: { 'x-cat-cafe-user': 'bob' } });
    assert.equal(foreign.statusCode, 403);
    assert.ok(threadStore.get(thread.id).deletedAt);
  });

  it('POST /api/threads/:id/restore rejects concierge threads (R17 failure-mode audit)', async () => {
    // Concierge carrier threads are canonicalized by /api/concierge/thread.
    // Generic trash restore must not revive a stale concierge carrier and create a
    // second live concierge thread for the same user.
    const concierge = threadStore.create('alice', 'Concierge Restore Blocked');
    threadStore.updateThreadKind(concierge.id, 'concierge');
    threadStore.softDelete(concierge.id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/threads/${concierge.id}/restore`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 400);

    const after = threadStore.get(concierge.id);
    assert.ok(after.deletedAt, 'concierge thread should remain soft-deleted after rejected restore');
  });

  it('POST /api/threads/:id/restore returns 400 for non-deleted thread', async () => {
    const thread = threadStore.create('alice', 'Not Deleted');

    const res = await app.inject({
      method: 'POST',
      url: `/api/threads/${thread.id}/restore`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 400);
  });

  it('POST /api/threads/:id/restore returns 404 for nonexistent thread', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/threads/nonexistent-id/restore',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 404);
  });

  it('GET /api/threads?deleted=true lists only soft-deleted threads', async () => {
    threadStore.create('alice', 'Active');
    const t2 = threadStore.create('alice', 'Trashed 1');
    const t3 = threadStore.create('alice', 'Trashed 2');
    threadStore.softDelete(t2.id);
    threadStore.softDelete(t3.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?deleted=true',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.threads.length, 2);
    const titles = body.threads.map((t) => t.title);
    assert.ok(titles.includes('Trashed 1'));
    assert.ok(titles.includes('Trashed 2'));
  });

  it('GET /api/threads?deleted=true migrates and persists legacy runtime projectPaths', async () => {
    const runtimeDir = await mkdtemp(join(process.cwd(), '.tmp-deleted-runtime-'));
    const workspaceDir = await mkdtemp(join(process.cwd(), '.tmp-deleted-workspace-'));
    const runtimeRoot = await realpath(runtimeDir);
    const workspaceRoot = await realpath(workspaceDir);
    const savedRuntimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT;
    const savedWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    try {
      const legacyThread = threadStore.create('alice', 'Legacy runtime trash', runtimeRoot);
      threadStore.softDelete(legacyThread.id);

      const res = await app.inject({
        method: 'GET',
        url: '/api/threads?deleted=true',
        headers: { 'x-cat-cafe-user': 'alice' },
      });

      assert.equal(res.statusCode, 200);
      const listed = JSON.parse(res.body).threads.find((thread) => thread.id === legacyThread.id);
      assert.equal(listed.projectPath, workspaceRoot);
      assert.equal((await threadStore.get(legacyThread.id)).projectPath, workspaceRoot);
    } finally {
      if (savedRuntimeRoot === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = savedRuntimeRoot;
      if (savedWorkspaceRoot === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = savedWorkspaceRoot;
      await rm(runtimeRoot, { recursive: true, force: true });
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('GET /api/threads?deleted=true excludes soft-deleted concierge thread by default (R17 P2)', async () => {
    // Regression: the deleted branch returned before the concierge filter, so a soft-deleted
    // concierge thread appeared in the trash view. After restore + getOrCreate creates a
    // replacement, two live concierge threads could exist for the same user.
    const normal = threadStore.create('alice', 'Normal Trashed');
    const concierge = threadStore.create('alice', 'Concierge Thread');
    threadStore.updateThreadKind(concierge.id, 'concierge');
    threadStore.softDelete(normal.id);
    threadStore.softDelete(concierge.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?deleted=true',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const ids = body.threads.map((t) => t.id);
    assert.ok(ids.includes(normal.id), 'normal trashed thread should be visible');
    assert.ok(!ids.includes(concierge.id), 'concierge thread must NOT appear in trash by default');
  });

  it('GET /api/threads?deleted=true&includeConcierge=true surfaces soft-deleted concierge thread (R17 P2)', async () => {
    const concierge = threadStore.create('alice', 'Concierge Trashed');
    threadStore.updateThreadKind(concierge.id, 'concierge');
    threadStore.softDelete(concierge.id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads?deleted=true&includeConcierge=true',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    const ids = body.threads.map((t) => t.id);
    assert.ok(ids.includes(concierge.id), 'concierge thread must be visible with includeConcierge=true');
  });

  it('PATCH /api/threads/:id returns 404 for soft-deleted thread (P1 fix)', async () => {
    const thread = threadStore.create('alice', 'Deleted Thread');
    threadStore.softDelete(thread.id);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${thread.id}`,
      payload: { title: 'Should Not Work' },
    });
    assert.equal(res.statusCode, 404, 'PATCH on soft-deleted thread should return 404');
    // Title should NOT have changed
    const after = threadStore.get(thread.id);
    assert.equal(after.title, 'Deleted Thread', 'title should not be modified');
  });

  it('soft-deleted thread cannot be double-deleted', async () => {
    const thread = threadStore.create('alice', 'Already Deleted');
    threadStore.softDelete(thread.id);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/threads/${thread.id}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(res.statusCode, 400, 'double soft-delete should fail');
  });
});

describe('GET /api/messages with threadId', () => {
  let app;
  let messageStore;

  beforeEach(async () => {
    const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { InvocationRegistry } = await import(
      '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { messagesRoutes } = await import('../dist/routes/messages.js');

    messageStore = new MessageStore();
    app = Fastify();
    await app.register(messagesRoutes, {
      registry: new InvocationRegistry(),
      messageStore,
      socketManager: { broadcastAgentMessage: () => {} },
      threadStore: new ThreadStore(),
    });
    await app.ready();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  it('returns only messages for the specified thread', async () => {
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'default-user',
        catId: null,
        content: 'thread-a msg',
        mentions: [],
        timestamp: 1000,
        threadId: 'thread-a',
      }),
    );
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'default-user',
        catId: null,
        content: 'thread-b msg',
        mentions: [],
        timestamp: 2000,
        threadId: 'thread-b',
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/messages?threadId=thread-a',
    });
    const body = JSON.parse(res.body);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].content, 'thread-a msg');
  });

  it('thread query filters by userId (regression: cross-user leak)', async () => {
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'alice',
        catId: null,
        content: 'alice in thread',
        mentions: [],
        timestamp: 1000,
        threadId: 'shared-thread',
      }),
    );
    messageStore.append(
      canonicalTestMessageInput({
        userId: 'bob',
        catId: null,
        content: 'bob in thread',
        mentions: [],
        timestamp: 2000,
        threadId: 'shared-thread',
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/messages?threadId=shared-thread',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    const body = JSON.parse(res.body);
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].content, 'alice in thread');
  });

  it('thread-scoped pagination with before cursor', async () => {
    for (let i = 0; i < 5; i++) {
      messageStore.append(
        canonicalTestMessageInput({
          userId: 'default-user',
          catId: null,
          content: `t-msg ${i}`,
          mentions: [],
          timestamp: 1000 + i * 100,
          threadId: 'paginated-thread',
        }),
      );
    }

    const res = await app.inject({
      method: 'GET',
      url: '/api/messages?threadId=paginated-thread&before=1300&limit=10',
    });
    const body = JSON.parse(res.body);
    assert.equal(body.messages.length, 3);
    assert.equal(body.messages[0].content, 't-msg 0');
    assert.equal(body.messages[2].content, 't-msg 2');
  });
});
