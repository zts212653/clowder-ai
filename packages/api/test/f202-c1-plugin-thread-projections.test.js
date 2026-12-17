import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createThreadDeepLinkUrl } from '../dist/config/frontend-origin.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { createPluginThreadHost } from '../dist/domains/plugin/host-surface/plugin-thread-host.js';
import { MemoryConnectorThreadBindingStore } from '../dist/infrastructure/connectors/ConnectorThreadBindingStore.js';

function fixture(threadStore = new ThreadStore()) {
  const messageStore = new MessageStore();
  const bindingStore = new MemoryConnectorThreadBindingStore();
  const cats = {
    getAllCatIds: () => ['a', 'b', 'offline'],
    getCatDisplayName: (id) => `Cat ${id}`,
    getCatAliases: (id) => [`@${id}`],
    isCatAvailable: (id) => id !== 'offline',
    getRegisteredServices: () =>
      new Map([
        ['a', {}],
        ['b', {}],
      ]),
  };
  const backlogReads = [];
  const host = createPluginThreadHost({
    pluginId: 'dev.fixture',
    pluginInstanceId: 'i-1',
    ownerUserId: 'owner',
    projectPath: '/isolated',
    systemThreadTitle: 'Fixture',
    threadDeepLinkUrl: (id) => `https://cafe.example.test/thread/${encodeURIComponent(id)}`,
    threadStore,
    messageStore,
    bindingStore,
    cats,
    backlogStore: {
      get: async (id, owner) => {
        backlogReads.push([id, owner]);
        return { tags: ['private-tag', 'feature:f202', 'feature:F202', 'feature:F142'], privateBody: 'secret' };
      },
    },
  });
  return { host, threadStore, messageStore, bindingStore, backlogReads };
}

test('every thread summary carries the Host navigation link, never request-supplied URLs', async () => {
  const f = fixture();
  const created = await f.host.create({ title: 'Linked' });
  await assert.rejects(() => f.host.create({ title: 'Spoofed', deepLinkUrl: 'https://evil.test' }), /only/);
  const summaries = [
    created,
    await f.host.get(created.id),
    ...(await f.host.list()),
    await f.host.update(created.id, { title: 'Renamed' }),
  ];
  for (const summary of summaries) {
    assert.equal(summary.deepLinkUrl, `https://cafe.example.test/thread/${encodeURIComponent(summary.id)}`);
    assert.equal(summary.createdBy, 'owner', 'mailbox binding must use the actual thread owner');
  }
  const foreign = await f.threadStore.create('foreign', 'Secret');
  assert.equal((await f.host.get(foreign.id)).id, foreign.id);
  assert.equal(
    (await f.host.get(foreign.id)).createdBy,
    'foreign',
    'readable does not mean owned by this plugin owner',
  );
  const stored = await f.threadStore.get(created.id);
  stored.deletedAt = 1;
  assert.equal(await f.host.get(created.id), null);
  assert.ok((await f.host.list()).every((t) => t.id !== created.id));
  await assert.rejects(() => f.host.update(created.id, { title: 'Deleted' }), /does not exist/);
});

test('navigation URLs use only the canonical HTTP(S) origin and encode the thread path segment', () => {
  const build = createThreadDeepLinkUrl('https://user:secret@CAFE.example.test:443/base?q=private#fragment');
  assert.equal(build('群 /?#%'), 'https://cafe.example.test/thread/%E7%BE%A4%20%2F%3F%23%25');
  assert.equal(createThreadDeepLinkUrl('http://localhost:5142/')('thread-1'), 'http://localhost:5142/thread/thread-1');
  for (const invalid of ['javascript:alert(1)', 'file:///tmp/secret', '/relative', 'not a URL']) {
    assert.throws(() => createThreadDeepLinkUrl(invalid));
  }
});

test('lists owner-accessible threads, bounded by recent activity, without private backlog data', async () => {
  const f = fixture();
  const first = await f.threadStore.create('owner', 'older');
  const second = await f.threadStore.create('owner', 'newer');
  first.lastActiveAt = 1;
  second.lastActiveAt = 2;
  second.backlogItemId = 'private-backlog-id';
  await f.threadStore.create('stranger', 'hidden');
  const list = await f.host.list({ limit: 1 });
  assert.deepEqual(
    list.map((t) => t.id),
    [second.id],
  );
  assert.deepEqual(list[0].featureRefs, ['F202', 'F142']);
  assert.deepEqual(list[0].preferredCats, []);
  assert.equal(JSON.stringify(list).includes('private'), false);
  assert.deepEqual(f.backlogReads, [['private-backlog-id', 'owner']]);
  for (const limit of [0, 51, 1.5, NaN]) await assert.rejects(() => f.host.list({ limit }), /limit/);
});

test('candidate thread reads use the owner visibility index without scanning unrelated threads', async () => {
  const f = fixture(new ThreadStore({ maxThreads: 10_000 }));
  const referenced = await f.threadStore.create('owner', 'Referenced');
  for (let i = 0; i < 120; i++) await f.threadStore.create('owner', `Unrelated ${i}`);
  const foreign = await f.threadStore.create('foreign', 'Foreign');
  const indexed = await f.threadStore.ensureThread('indexed-system', 'Indexed system');
  await f.threadStore.indexForUser(indexed.id, 'owner');
  const deleted = await f.threadStore.create('owner', 'Deleted');
  await f.threadStore.softDelete(deleted.id);
  const anchor = await f.threadStore.ensureExternalRuntimeAnchorThread('antigravity-desktop', 'owner');
  await f.threadStore.indexForUser(anchor.id, 'owner');
  await f.threadStore.get('default');
  let fullListCalls = 0;
  const fullList = f.threadStore.list.bind(f.threadStore);
  f.threadStore.list = (...args) => {
    fullListCalls += 1;
    return fullList(...args);
  };

  assert.deepEqual(
    (await f.host.list({ threadIds: [referenced.id, foreign.id, indexed.id, deleted.id, anchor.id, 'default'] }))
      .map((thread) => thread.id)
      .sort(),
    ['default', indexed.id, referenced.id].sort(),
  );
  assert.equal(fullListCalls, 0);
  await assert.rejects(
    () => f.host.list({ threadIds: [referenced.id], limit: 1 }),
    /threadIds.*limit|limit.*threadIds/,
  );
  f.threadStore.listCandidates = undefined;
  await assert.rejects(() => f.host.list({ threadIds: [referenced.id] }), /unavailable/);
});

test('list cursor reaches owner threads beyond 50 and terminates without repeating the boundary', async () => {
  const f = fixture();
  const expected = [];
  for (let i = 0; i < 51; i++) {
    const thread = await f.threadStore.create('owner', i === 50 ? 'Archived-Needle' : `Recent ${i}`);
    thread.lastActiveAt = 100 - i;
    if (i === 50) thread.backlogItemId = 'feature';
    expected.push(thread.id);
  }
  const foreign = await f.threadStore.create('stranger', 'hidden');
  foreign.lastActiveAt = 75;
  const first = await f.host.list();
  assert.equal(first.length, 50);
  const cursor = ({ lastActiveAt, id }) => ({ lastActiveAt, id });
  const second = await f.host.list({ before: cursor(first.at(-1)) });
  assert.deepEqual(
    [...first, ...second].map((t) => t.id),
    expected,
  );
  assert.equal(second[0].title, 'Archived-Needle');
  assert.ok(second[0].featureRefs.includes('F202'));
  assert.deepEqual(await f.host.list({ before: cursor(second[0]) }), []);
});

test('list cursor uses exclusive time-descending/id-ascending order even when the boundary was removed', async () => {
  const f = fixture();
  const rows = ['z', 'A', 'a', '10', '2'].map((id) => ({
    id,
    title: id,
    createdBy: 'owner',
    createdAt: 0,
    lastActiveAt: 100,
  }));
  rows.push({ id: 'older', title: 'older', createdBy: 'owner', createdAt: 0, lastActiveAt: 99 });
  rows.push({ id: 'deleted', createdBy: 'owner', lastActiveAt: 100, deletedAt: 1 });
  f.threadStore.list = () => rows;
  const ids = [];
  let before;
  for (let page = 0; page < 4; page++) {
    const result = await f.host.list({ limit: 2, ...(before ? { before } : {}) });
    ids.push(...result.map((t) => t.id));
    if (!result.length) break;
    const last = result.at(-1);
    before = { lastActiveAt: last.lastActiveAt, id: last.id };
    rows.splice(
      rows.findIndex((t) => t.id === last.id),
      1,
    );
  }
  assert.deepEqual(ids, ['10', '2', 'A', 'a', 'z', 'older']);
});

test('list rejects malformed cursors and unknown options before consulting the store', async () => {
  const f = fixture();
  f.threadStore.list = () => assert.fail('invalid request must not read threads');
  for (const before of [
    null,
    1,
    [],
    {},
    { lastActiveAt: 1 },
    { lastActiveAt: -1, id: 'a' },
    { lastActiveAt: NaN, id: 'a' },
    { lastActiveAt: 1.5, id: 'a' },
    { lastActiveAt: 1, id: '' },
    { lastActiveAt: 1, id: ' a' },
    { lastActiveAt: 1, id: 'a'.repeat(501) },
    { lastActiveAt: 1, id: 'a', ownerUserId: 'other' },
  ]) {
    await assert.rejects(() => f.host.list({ before }), /before/);
  }
  await assert.rejects(() => f.host.list({ ownerUserId: 'other' }), {
    name: 'TypeError',
    message: 'Unsupported thread list option',
  });
});

test('history uses owner visibility, chronological order and a strict bounded safe projection', async () => {
  const f = fixture();
  const thread = await f.host.create({ title: 'history' });
  const append = (content, extra = {}) =>
    f.messageStore.append({
      from: { kind: 'user', userId: 'owner' },
      threadId: thread.id,
      userId: 'owner',
      content,
      timestamp: 10,
      ...extra,
    });
  append('owner');
  append('cat', { from: { kind: 'agent', catId: 'a' }, timestamp: 20, metadata: { secret: 'never-project' } });
  append('foreign', { from: { kind: 'user', userId: 'other' }, userId: 'other', timestamp: 25 });
  append('system', { from: { kind: 'system', service: 'test' }, userId: 'system', timestamp: 30 });
  const hidden = append('deleted', { timestamp: 40 });
  await f.messageStore.softDelete(hidden.id, 'owner');
  append('queued', { deliveryStatus: 'queued', timestamp: 50 });
  const rows = await f.host.readMessages(thread.id, { limit: 500 });
  assert.deepEqual(
    rows.map((r) => [r.content, r.sender]),
    [
      ['owner', { kind: 'owner' }],
      ['cat', { kind: 'cat', catId: 'a' }],
      ['system', { kind: 'system' }],
    ],
  );
  assert.deepEqual(Object.keys(rows[0]).sort(), ['content', 'id', 'sender', 'timestamp']);
  assert.deepEqual(
    (await f.host.readMessages(thread.id, { before: { timestamp: rows[2].timestamp, id: rows[2].id }, limit: 1 })).map(
      (r) => r.content,
    ),
    ['cat'],
  );
  for (const limit of [0, 501, 1.1]) await assert.rejects(() => f.host.readMessages(thread.id, { limit }), /limit/);
  await assert.rejects(() => f.host.readMessages(thread.id, { before: NaN, limit: 1 }), /before/);
  const foreign = await f.threadStore.create('foreign', 'no access');
  assert.deepEqual(await f.host.readMessages(foreign.id, { limit: 1 }), []);
});

test('cat roster reuses categorization and exposes only public identity and activity', async () => {
  const f = fixture();
  const thread = await f.host.create({ title: 'cats' });
  await f.threadStore.addParticipants(thread.id, ['a']);
  const cats = await f.host.getCats(thread.id);
  assert.deepEqual(cats.routableNow, [{ catId: 'a', displayName: 'Cat a', aliases: ['@a'] }]);
  assert.deepEqual(cats.routableNotJoined, [{ catId: 'b', displayName: 'Cat b', aliases: ['@b'] }]);
  assert.deepEqual(cats.notRoutable, [{ catId: 'offline', displayName: 'Cat offline', aliases: ['@offline'] }]);
  assert.equal(cats.participants[0].catId, 'a');
  const foreign = await f.threadStore.create('foreign', 'no');
  assert.equal((await f.host.getCats(foreign.id)).routableNotJoined.length, 2);
});

test('preferredCats patches reach the owned Host thread, validate before writes, and clear explicitly', async () => {
  const f = fixture();
  const thread = await f.host.create({ title: 'keep' });
  assert.deepEqual((await f.host.update(thread.id, { preferredCats: ['b'] })).preferredCats, ['b']);
  assert.deepEqual((await f.threadStore.get(thread.id)).preferredCats, ['b']);
  assert.equal((await f.host.get(thread.id)).title, 'keep');
  await f.host.update(thread.id, { title: 'renamed' });
  assert.deepEqual((await f.host.get(thread.id)).preferredCats, ['b']);
  for (const patch of [
    {},
    { preferredCats: ['unknown'] },
    { preferredCats: ['offline'] },
    { preferredCats: ['a', 'a'] },
    { preferredCats: null },
    { ownerUserId: 'other' },
  ]) {
    await assert.rejects(() => f.host.update(thread.id, patch));
  }
  await assert.rejects(() => f.host.update(thread.id, { title: 'partial write', preferredCats: ['unknown'] }));
  assert.equal((await f.host.get(thread.id)).title, 'renamed');
  await f.host.update(thread.id, { preferredCats: [] });
  assert.deepEqual((await f.host.get(thread.id)).preferredCats, []);
  const ownerThread = await f.threadStore.create('owner', 'unbound');
  assert.deepEqual((await f.host.update(ownerThread.id, { preferredCats: ['a'] })).preferredCats, ['a']);
});

test('joining a batch skips known-but-unavailable members instead of rejecting the whole batch', async () => {
  const f = fixture();
  const thread = await f.host.create({ title: 'batch', participants: ['a', 'offline'] });
  const createdCats = await f.host.getCats(thread.id);
  assert.deepEqual(
    createdCats.participants.map((cat) => cat.catId),
    ['a'],
  );
  assert.deepEqual(
    createdCats.notRoutable.map((cat) => cat.catId),
    ['offline'],
  );

  await f.host.addParticipants({ threadId: thread.id, catIds: ['b', 'offline'] });
  const joinedCats = await f.host.getCats(thread.id);
  assert.deepEqual(joinedCats.participants.map((cat) => cat.catId).sort(), ['a', 'b']);
  assert.deepEqual(
    joinedCats.notRoutable.map((cat) => cat.catId),
    ['offline'],
  );
  await assert.rejects(
    () => f.host.addParticipants({ threadId: thread.id, catIds: ['unknown'] }),
    /catIds contains an unknown cat/,
  );
  await assert.rejects(
    () => f.host.addParticipants({ threadId: thread.id, catIds: null }),
    /catIds must be a unique array/,
  );
});

test('an all-unavailable join succeeds as a no-op and stays visible through getCats', async () => {
  const f = fixture();
  const thread = await f.host.create({ title: 'all unavailable', participants: ['a'] });
  const summary = await f.host.addParticipants({ threadId: thread.id, catIds: ['offline'] });
  assert.equal(summary.id, thread.id, 'the call returns the current thread summary');
  const cats = await f.host.getCats(thread.id);
  assert.deepEqual(
    cats.participants.map((cat) => cat.catId),
    ['a'],
    'no unavailable member was added',
  );
  assert.deepEqual(
    cats.notRoutable.map((cat) => cat.catId),
    ['offline'],
    'callers need this projection to surface the skipped member',
  );
});
