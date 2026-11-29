import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createApiServer } from '../dist/infrastructure/api-server.js';

describe('Sidebar first-screen pagination, narrow DTO, and lightweight projects endpoint', () => {
  let app;
  let threadStore;

  beforeEach(async () => {
    const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
    threadStore = new ThreadStore({ maxThreads: 500 });
  });

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
  });

  async function boot(opts = {}) {
    const { threadsRoutes } = await import('../dist/routes/threads.js');
    app = createApiServer();
    await app.register(threadsRoutes, { threadStore, ...opts });
    await app.ready();
  }

  it('GET /api/threads/projects returns deduplicated non-default project paths ordered by recency', async () => {
    const older = threadStore.create('alice', 'Old project thread', '/projects/older');
    const newer = threadStore.create('alice', 'New project thread', '/projects/newer');
    const duplicate = threadStore.create('alice', 'Duplicate project thread', '/projects/older');
    const defaultThread = threadStore.create('alice', 'Default thread', 'default');
    const deleted = threadStore.create('alice', 'Deleted project thread', '/projects/deleted');
    older.lastActiveAt = 1_000;
    newer.lastActiveAt = 5_000;
    duplicate.lastActiveAt = 2_000;
    defaultThread.lastActiveAt = 9_000;
    deleted.lastActiveAt = 10_000;
    threadStore.softDelete(deleted.id);

    await boot();

    const res = await app.inject({
      method: 'GET',
      url: '/api/threads/projects',
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), {
      projectPaths: ['/projects/newer', '/projects/older'],
    });
  });

  it('hydrates only visible requested sidebar IDs without listing all threads', async (t) => {
    const requested = threadStore.create('alice', 'Requested', '/projects/alpha');
    const deleted = threadStore.create('alice', 'Deleted', '/projects/alpha');
    const hidden = threadStore.create('bob', 'Not visible', '/projects/alpha');
    threadStore.create('alice', 'Unrequested', '/projects/alpha');
    threadStore.softDelete(deleted.id);
    const ids = [hidden.id, requested.id, deleted.id, 'missing'];
    const fullList = t.mock.method(threadStore, 'list');
    const candidates = t.mock.method(threadStore, 'listCandidates');

    await boot();
    const response = await app.inject({
      url: `/api/threads?view=sidebar&ids=${encodeURIComponent(ids.join(','))}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(
      response.json().threads.map((rows) => rows.id),
      [requested.id],
    );
    assert.equal(fullList.mock.callCount(), 0);
    assert.deepEqual(
      candidates.mock.calls.map((call) => call.arguments),
      [['alice', ids]],
    );
  });

  it('keeps the requested groups inside the canonical validator and pagination window', async () => {
    const older = threadStore.create('alice', 'Old group member', '/projects/alpha');
    const recent = threadStore.create('alice', 'Recent', '/projects/alpha');
    const queued = threadStore.create('alice', 'Second page', '/projects/alpha');
    const foreign = threadStore.create('bob', 'Private', '/projects/alpha');
    older.lastActiveAt = 1;
    queued.lastActiveAt = 10;
    recent.lastActiveAt = 20;
    await boot();

    const url = `/api/threads?view=sidebar&limit=1&includeThreadIds=${older.id},${foreign.id}`;
    const headers = { 'x-cat-cafe-user': 'alice' };
    const first = await app.inject({ url, headers });
    assert.ok(first.json().threads.some(({ id }) => id === older.id));
    assert.ok(!first.json().threads.some(({ id }) => id === foreign.id));
    const page = await app.inject({ url: url + '&offset=1', headers });
    assert.deepEqual(
      page.json().threads.map(({ id }) => id),
      [queued.id],
    );

    const tagged = { ...headers, 'if-none-match': first.headers.etag };
    assert.equal((await app.inject({ url, headers: tagged })).statusCode, 304);
    threadStore.updateTitle(older.id, 'Changed group member');
    const changed = await app.inject({ url, headers: tagged });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json().threads.find(({ id }) => id === older.id).title, 'Changed group member');
  });

  it('GET /api/threads?view=sidebar returns first-screen window with priority rows, narrow DTO, accurate sidebarMeta, and paginated tail', async () => {
    await threadStore.get('default');
    const baseTime = 1_795_600_000_000;
    const pinnedIds = [];
    for (let i = 0; i < 4; i++) {
      const t = threadStore.create('alice', `Pinned ${i}`, '/projects/pinned');
      t.pinned = true;
      t.pinnedAt = baseTime - 500_000 - i;
      t.lastActiveAt = baseTime - 500_000 - i;
      t.createdFromProposalId = `proposal_${i}`;
      t.parentThreadId = 'parent_1';
      t.sourceThreadId = 'source_1';
      pinnedIds.push(t.id);
    }

    const unreadThread = threadStore.create('alice', 'Old unread thread', '/projects/unread');
    unreadThread.lastActiveAt = baseTime - 900_000;

    const workingThread = threadStore.create('alice', 'Old working thread', '/projects/working');
    workingThread.lastActiveAt = baseTime - 950_000;

    const systemThread = threadStore.create('alice', 'System hub', 'default');
    systemThread.systemKind = 'eval_domain';
    systemThread.lastActiveAt = baseTime - 960_000;

    const favoriteThread = threadStore.create('alice', 'Old favorite', '/projects/fav');
    favoriteThread.favorited = true;
    favoriteThread.favoritedAt = baseTime - 970_000;
    favoriteThread.lastActiveAt = baseTime - 970_000;

    const activeOldThread = threadStore.create('alice', 'Very old currently open thread', '/projects/deep');
    activeOldThread.lastActiveAt = baseTime - 999_999;

    const regularThreads = [];
    for (let i = 0; i < 120; i++) {
      const t = threadStore.create('alice', `Regular ${i}`, i % 2 === 0 ? '/projects/alpha' : '/projects/beta');
      t.lastActiveAt = baseTime - i * 1_000;
      if (i === 115) t.title = 'Ancient F311 discussion';
      if (i === 116) t.title = 'Ancient F3110 discussion';
      regularThreads.push(t);
    }

    const readStateStore = {
      async getUnreadSummaries() {
        return [{ threadId: unreadThread.id, unreadCount: 3, hasUserMention: true }];
      },
    };
    const presenceSource = {
      async getPresence() {
        return new Map([[workingThread.id, { status: 'working', cats: ['gemini-neon'], activeSince: baseTime }]]);
      },
    };

    await boot({ readStateStore, messageStore: {}, presenceSource });

    const firstRes = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&includeThreadId=${encodeURIComponent(activeOldThread.id)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });

    assert.equal(firstRes.statusCode, 200);
    assert.match(String(firstRes.headers.etag ?? ''), /^"[^"]+"$/);
    const firstBody = JSON.parse(firstRes.body);
    const firstIds = new Set(firstBody.threads.map((t) => t.id));

    // Must include all priority threads + currently open thread + top 80 regular recent threads
    for (const id of pinnedIds) assert.ok(firstIds.has(id), `missing pinned ${id}`);
    assert.ok(firstIds.has(unreadThread.id), 'missing unread thread');
    assert.ok(firstIds.has(workingThread.id), 'missing working thread');
    assert.ok(firstIds.has(systemThread.id), 'missing system thread');
    assert.ok(firstIds.has(favoriteThread.id), 'missing favorited thread');
    assert.ok(firstIds.has(activeOldThread.id), 'missing active includeThreadId');
    assert.ok(firstIds.has(regularThreads[0].id), 'missing newest regular thread');
    assert.ok(firstIds.has(regularThreads[79].id), 'missing 80th regular thread');
    assert.equal(firstIds.has(regularThreads[80].id), false, '81st regular thread must be deferred to next page');
    assert.equal(firstIds.has(regularThreads[119].id), false, 'oldest regular thread must be deferred');

    // Narrow DTO strips audit/lineage/timestamp bloat not used by sidebar
    const samplePinned = firstBody.threads.find((t) => t.id === pinnedIds[0]);
    for (const stripped of [
      'threadMemory',
      'createdBy',
      'createdAt',
      'titleSource',
      'pinnedAt',
      'favoritedAt',
      'createdFromProposalId',
      'parentThreadId',
      'sourceThreadId',
      'sourceInvocationId',
      'sourceMessageId',
      'approvedBy',
      'approvedAt',
      'declaredWorkMode',
      'connectorHubState',
    ]) {
      assert.equal(Object.hasOwn(samplePinned, stripped), false, `narrow sidebar DTO should omit ${stripped}`);
    }

    // Accurate sidebarMeta across the full dataset
    assert.ok(firstBody.sidebarMeta, 'expected sidebarMeta');
    assert.equal(firstBody.sidebarMeta.hasMore, true);
    assert.equal(firstBody.sidebarMeta.nextOffset, 80);
    assert.equal(firstBody.sidebarMeta.tabCounts.pinned, 4);
    assert.equal(firstBody.sidebarMeta.tabCounts.favorites, 1);
    assert.equal(firstBody.sidebarMeta.tabCounts.system, 2); // default + eval_domain
    assert.equal(firstBody.sidebarMeta.totalCount, 130); // default + 4 pinned + unread + working + system + fav + activeOld + 120 regular
    assert.ok(firstBody.sidebarMeta.projectPaths.includes('/projects/deep'));

    // Conditional 304 still works on first-screen snapshot
    const unchangedRes = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&includeThreadId=${encodeURIComponent(activeOldThread.id)}`,
      headers: { 'x-cat-cafe-user': 'alice', 'if-none-match': firstRes.headers.etag },
    });
    assert.equal(unchangedRes.statusCode, 304);

    // Page 2 via offset + limit returns the remaining 40 regular threads with zero overlap
    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&offset=80&limit=50&includeThreadId=${encodeURIComponent(activeOldThread.id)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(page2Res.statusCode, 200);
    const page2Body = JSON.parse(page2Res.body);
    assert.equal(page2Body.threads.length, 40);
    assert.equal(page2Body.sidebarMeta.hasMore, false);
    for (const row of page2Body.threads) {
      assert.equal(firstIds.has(row.id), false, `page 2 must not duplicate ${row.id}`);
    }
    assert.ok(page2Body.threads.some((t) => t.id === regularThreads[80].id));
    assert.ok(page2Body.threads.some((t) => t.id === regularThreads[119].id));

    // scope=all returns all 129 threads
    const allRes = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar&scope=all',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(allRes.statusCode, 200);
    const allBody = JSON.parse(allRes.body);
    assert.equal(allBody.threads.length, 130);
    assert.equal(allBody.sidebarMeta.hasMore, false);

    // ids hydration fetches specific deferred threads
    const idsRes = await app.inject({
      method: 'GET',
      url: `/api/threads?view=sidebar&ids=${encodeURIComponent(`${regularThreads[115].id},${regularThreads[119].id}`)}`,
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(idsRes.statusCode, 200);
    const idsBody = JSON.parse(idsRes.body);
    assert.deepEqual(idsBody.threads.map((t) => t.id).sort(), [regularThreads[115].id, regularThreads[119].id].sort());

    // Server search finds deferred old thread and respects ^f\d+$ word boundary
    const searchRes = await app.inject({
      method: 'GET',
      url: '/api/threads?view=sidebar&q=F311',
      headers: { 'x-cat-cafe-user': 'alice' },
    });
    assert.equal(searchRes.statusCode, 200);
    const searchBody = JSON.parse(searchRes.body);
    assert.deepEqual(
      searchBody.threads.map((t) => t.id),
      [regularThreads[115].id],
    );
  });
});
