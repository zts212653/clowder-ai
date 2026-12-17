import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { ConciergeThreadService } from '../dist/domains/concierge/ConciergeThreadService.js';
import { threadsRoutes } from '../dist/routes/threads.js';

test('startup sidebar reads all pins and the linked thread, then reads older rows only on demand', async (t) => {
  const store = new ThreadStore();
  const userId = 'alice';
  const now = Date.now();
  const pins = Array.from({ length: 43 }, (_, i) => {
    const thread = store.create(userId, 'Older pin ' + i);
    store.updatePin(thread.id, true);
    thread.lastActiveAt = now - 1000 - i;
    return thread;
  });
  const unpinned = Array.from({ length: 40 }, (_, i) => {
    const thread = store.create(userId, 'Conversation ' + i);
    thread.lastActiveAt = now - i;
    return thread;
  });
  const linked = unpinned.at(-1);
  const favorite = unpinned[37];
  store.updateFavorite(favorite.id, true);
  const archived = store.create(userId, 'Archived conversation');
  archived.lastActiveAt = now + 1;
  await store.atomicMergeThreadMetadata(archived.id, {
    storageArchive: { at: now, operationId: 'test-archive' },
  });
  let archiveAvailable = true;
  const hidden = store.create('bob', 'Other owner');
  const unreadReads = [];
  const app = Fastify();
  t.after(() => app.close());
  await app.register(threadsRoutes, {
    threadStore: store,
    messageStore: {},
    archiveAvailable: async () => archiveAvailable,
    readStateStore: {
      async getUnreadSummaries(_owner, ids) {
        unreadReads.push(ids);
        return [];
      },
    },
  });
  const headers = { 'x-cat-cafe-user': userId };
  const directory = await app.inject({
    url: '/api/threads?view=sidebar&scope=startup&details=deferred&activeThreadId=' + encodeURIComponent(linked.id),
    headers,
  });
  assert.equal(directory.statusCode, 200);
  assert.equal(directory.json().detailsDeferred, true);
  assert.deepEqual(unreadReads, []);
  assert(directory.json().threads.every((row) => !('unreadCount' in row) && !('presence' in row)));
  const first = await app.inject({
    url: '/api/threads?view=sidebar&scope=startup&activeThreadId=' + encodeURIComponent(linked.id),
    headers,
  });
  assert.equal(first.statusCode, 200);
  const initial = first.json();
  assert.deepEqual(
    directory.json().threads.map((row) => row.id),
    initial.threads.map((row) => row.id),
  );
  assert.equal(directory.json().hasOlderThreads, initial.hasOlderThreads);
  assert.equal(initial.hasOlderThreads, true);
  assert.deepEqual(
    initial.threads.filter((row) => row.pinned).map((row) => row.id),
    pins.map((row) => row.id),
  );
  const ids = new Set(initial.threads.map((row) => row.id));
  assert.deepEqual(
    initial.threads
      .filter((row) => row.id !== linked.id && row.id !== favorite.id && unpinned.includes(store.get(row.id)))
      .map((row) => row.id),
    unpinned.slice(0, 32).map((row) => row.id),
  );
  assert.equal(ids.has(linked.id), true);
  assert.equal(ids.has(favorite.id), true);
  assert.equal(ids.has(hidden.id), false);
  assert.equal(ids.has(archived.id), false);
  assert.equal(ids.has(unpinned[38].id), false);
  assert.deepEqual(
    unreadReads[0],
    initial.threads.map((row) => row.id),
  );
  const detail = await app.inject({ url: '/api/threads/' + linked.id, headers });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().id, linked.id);
  const full = await app.inject({
    url: '/api/threads?view=sidebar',
    headers: { ...headers, 'if-none-match': first.headers.etag },
  });
  assert.equal(full.statusCode, 200);
  assert(full.json().threads.some((row) => row.id === unpinned[38].id));
  assert(unreadReads[1].includes(unpinned[38].id));
  assert(!full.json().threads.some((row) => row.id === archived.id));

  archiveAvailable = false;
  const fallback = await app.inject({ url: '/api/threads?view=sidebar&scope=startup', headers });
  assert.equal(fallback.statusCode, 200);
  assert(fallback.json().threads.some((row) => row.id === archived.id));
  const otherOwnersLink = await app.inject({
    url: '/api/threads?view=sidebar&scope=startup&activeThreadId=' + hidden.id,
    headers,
  });
  assert.equal(otherOwnersLink.statusCode, 200);
  assert(!otherOwnersLink.json().threads.some((row) => row.id === hidden.id));
});

test('startup directory discovers the existing companion without re-reading its valid title', async (t) => {
  const threadStore = new ThreadStore();
  const conciergeThreadService = new ConciergeThreadService({ threadStore });
  const companionId = await conciergeThreadService.getOrCreate('alice');
  const linked = threadStore.create('alice', 'Linked conversation');
  const orphan = threadStore.create('alice', 'Old companion');
  threadStore.updateThreadKind(orphan.id, 'concierge');

  const get = t.mock.method(threadStore, 'get');
  const app = Fastify();
  t.after(() => app.close());
  await app.register(threadsRoutes, { threadStore, conciergeThreadService });
  const response = await app.inject({
    url: `/api/threads?view=sidebar&scope=startup&details=deferred&activeThreadId=${linked.id}`,
    headers: { 'x-cat-cafe-user': 'alice' },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.json().detailsDeferred, true);
  const rows = response.json().threads;
  assert.ok(rows.some((row) => row.id === linked.id));
  assert.deepEqual(
    rows.filter((row) => row.threadKind === 'concierge').map((row) => row.id),
    [companionId],
  );
  assert.equal(get.mock.calls.filter((call) => call.arguments[0] === companionId).length, 1);
});

test('a disconnected companion lookup does not read the carrier after Redis replies', async (t) => {
  const threadStore = new ThreadStore();
  const companion = threadStore.create('alice', 'Companion');
  threadStore.updateThreadKind(companion.id, 'concierge');
  const get = t.mock.method(threadStore, 'get');
  const storedId = Promise.withResolvers();
  const conciergeThreadService = new ConciergeThreadService({ threadStore, redis: { get: () => storedId.promise } });
  const controller = new AbortController();
  const lookup = conciergeThreadService.findThreadId('alice', { signal: controller.signal });

  controller.abort();
  storedId.resolve(companion.id);

  await assert.rejects(lookup, { name: 'AbortError' });
  assert.equal(get.mock.callCount(), 0);
});
