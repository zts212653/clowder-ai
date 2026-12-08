import assert from 'node:assert/strict';
import test from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import '../../helpers/setup-cat-registry.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryRecallPageSource } from '../../../dist/domains/plugin/host-surface/memory/cue/memory-recall-page-source.js';

const instance = 'recall-native-fixture';
const owner = 'page-owner';
const tenant = 'events-owner';
const catId = 'opus';

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE memory_cue_events (
      owner_user_id TEXT, thread_id TEXT, invocation_id TEXT, cue_id TEXT,
      resolver_family TEXT, source_anchor TEXT, source_revision TEXT, consumer_cat_id TEXT
    )
  `);
  const threads = new Map([
    ['owner-thread', { id: 'owner-thread', title: 'Owner source', createdBy: owner }],
    ['events-thread', { id: 'events-thread', title: 'Historical tenant', createdBy: tenant }],
    ['indexed-system', { id: 'indexed-system', title: 'System index', createdBy: 'system' }],
    ['hidden-system', { id: 'hidden-system', title: 'Hidden system', createdBy: 'system' }],
  ]);
  const visibleSystem = new Set([tenant]);
  const messages = new Map();
  const proposals = new Map();
  const reads = [];
  const port = createMemoryRecallPageSource({
    pluginInstanceId: instance,
    ownerUserId: owner,
    assertActivation() {},
    evidenceDb: db,
    readers: {
      threadStore: {
        get: (id) => threads.get(id) ?? null,
        list: (userId) =>
          [...threads.values()].filter(
            (thread) => thread.createdBy === userId || (thread.id === 'indexed-system' && visibleSystem.has(userId)),
          ),
      },
      messageStore: { getByThread: () => [], getById: (id) => messages.get(id) ?? null },
      tasteSources: { sourceReaders: { proposalStore: { get: (id) => proposals.get(id) ?? null } } },
      invocationRecordStore: {
        async get() {
          return null;
        },
      },
      turnExecutionStore: {
        async get() {
          return null;
        },
      },
      cueSourceReader: {
        async read(input) {
          reads.push(input);
          return {
            status: 'ok',
            payload:
              input.family === 'matter'
                ? { matter: { title: 'Historical matter', matterId: 'matter-id' } }
                : { threadId: input.scope.threadId, title: 'Historical overview' },
          };
        },
      },
    },
  });
  function run(userId, work, scope) {
    return withPluginCallContext(
      instance,
      {
        userId,
        catId: 'user',
        threadId: scope?.memoryRecallThreadEvents?.threadId ?? 'owner-thread',
        invocationId: 'request-id',
        async assertCurrent() {},
        ...scope,
      },
      work,
    );
  }
  function message(id, from, props = {}) {
    messages.set(id, {
      id,
      from,
      threadId: 'owner-thread',
      userId: owner,
      timestamp: 1,
      content: 'Private fixture body',
      mentions: [],
      ...props,
    });
  }
  function cue(coordinate, userId = tenant) {
    const { threadId, invocationId, cueId, resolverFamily, sourceAnchor, sourceRevision, consumerCatId } = coordinate;
    db.prepare('INSERT INTO memory_cue_events VALUES (?,?,?,?,?,?,?,?)').run(
      userId,
      threadId,
      invocationId,
      cueId,
      resolverFamily,
      sourceAnchor,
      sourceRevision,
      consumerCatId,
    );
  }
  return { port, run, message, proposals, cue, reads, visibleSystem };
}

test('Native recall message proof preserves Owner thread visibility and Person authorship', async (t) => {
  const f = fixture(t);
  f.message('owner-post', { kind: 'user', userId: owner });
  f.message('model-post', { kind: 'agent', catId });
  f.message('foreign-post', { kind: 'user', userId: tenant }, { userId: tenant });
  f.message('deleted-post', { kind: 'user', userId: owner }, { deletedAt: 2 });
  const read = (messageId, props = {}) => f.port.readRecallMessage({ threadId: 'owner-thread', messageId, ...props });
  await assert.rejects(
    f.run(owner, () => read('owner-post')),
    /memory_recall_page_access_denied/,
  );
  await f.run(
    owner,
    async () => {
      assert.equal(await read('owner-post', { requireOwnerAuthorship: true }), true);
      assert.equal(await read('model-post'), true);
      assert.equal(await read('model-post', { requireOwnerAuthorship: true }), false);
      assert.equal(await read('foreign-post'), false);
      assert.equal(await read('deleted-post'), false);
      assert.equal(await read('owner-post', { threadId: 'events-thread' }), false);
    },
    { memoryRecallPage: {} },
  );
});

test('Native recall projects exact owned Taste origin and registered Profile names', async (t) => {
  const f = fixture(t);
  const origin = { kind: 'message', threadId: 'owner-thread', messageId: 'source-message' };
  const base = { userId: owner, status: 'approved', threadId: 'owner-thread', vignettePath: 'vignette.md' };
  f.proposals.set('inherited', { ...base, quote: 'Private proposal quote', approvalOriginRef: origin });
  f.proposals.set('explicit', { ...base, sourceMessageId: 'stored-id', approvalOriginRef: origin });
  f.proposals.set('moved', { ...base, approvalOriginRef: { ...origin, threadId: 'events-thread' } });
  f.proposals.set('foreign', { ...base, userId: tenant, sourceMessageId: 'foreign-id' });
  await f.run(
    owner,
    async () => {
      const read = (proposalId) => f.port.readRecallTasteProposal({ proposalId });
      assert.deepEqual(await read('inherited'), {
        status: 'approved',
        threadId: 'owner-thread',
        messageId: 'source-message',
        vignettePath: 'vignette.md',
      });
      assert.equal((await read('explicit')).messageId, 'stored-id');
      assert.equal((await read('moved')).messageId, undefined);
      assert.equal(await read('foreign'), null);
      const cats = Object.values(catRegistry.getAllConfigs());
      const { relationshipKey } = cats.find((cat) => cat.relationshipKey);
      assert.deepEqual(
        await f.port.readRecallProfileNames({ relationshipKey }),
        cats.filter((cat) => cat.relationshipKey === relationshipKey).map((cat) => cat.nickname || cat.displayName),
      );
    },
    { memoryRecallPage: {} },
  );
});

test('historical thread events prove exact persisted cue without volatile identity and honor Matter grant', async (t) => {
  const f = fixture(t);
  const overview = {
    threadId: 'events-thread',
    invocationId: 'expired-invocation',
    cueId: 'overview-cue',
    resolverFamily: 'thread_overview',
    sourceAnchor: 'thread-overview:events-thread',
    sourceRevision: 'r1',
    consumerCatId: catId,
  };
  const matter = { ...overview, cueId: 'matter-cue', resolverFamily: 'matter', sourceAnchor: 'matter:historical' };
  f.cue(overview);
  f.cue(matter);
  assert.equal(await f.port.admitRecallThreadEvents({ threadId: overview.threadId }), null);
  await f.run(
    owner,
    async () => {
      assert.equal(await f.port.admitRecallThreadEvents({ threadId: overview.threadId }), null);
    },
    { memoryRecallPage: {} },
  );
  const threadScope = (includeMatter, threadId = 'events-thread') => ({
    memoryRecallThreadEvents: { threadId, includeMatter },
  });
  await f.run(
    tenant,
    async () => {
      assert.deepEqual(await f.port.admitRecallThreadEvents({ threadId: overview.threadId }), { includeMatter: false });
      assert.equal(await f.port.admitRecallThreadEvents({ threadId: 'owner-thread' }), null);
      assert.deepEqual(await f.port.readRecallCueMetadata(overview), {
        title: 'Historical overview',
        kind: 'thread_overview',
        href: '/thread/events-thread',
      });
      for (const alteration of [
        { invocationId: 'other' },
        { cueId: 'other' },
        { sourceAnchor: 'other' },
        { sourceRevision: 'other' },
        { consumerCatId: 'other' },
        { resolverFamily: 'event' },
      ])
        assert.equal(await f.port.readRecallCueMetadata({ ...overview, ...alteration }), null);
      assert.equal(await f.port.readRecallCueMetadata(matter), null);
      assert.equal(f.reads.length, 1);
    },
    threadScope(false),
  );
  await f.run(
    tenant,
    async () => {
      assert.deepEqual(await f.port.readRecallCueMetadata(matter), {
        title: 'Historical matter',
        kind: 'matter',
        href: '/memory?matter=matter-id',
      });
    },
    threadScope(true),
  );
  await f.run(
    owner,
    async () => {
      assert.equal(await f.port.admitRecallThreadEvents({ threadId: overview.threadId }), null);
      assert.equal(await f.port.readRecallCueMetadata(overview), null);
    },
    threadScope(true),
  );
  await f.run(
    tenant,
    async () => {
      assert.deepEqual(await f.port.admitRecallThreadEvents({ threadId: 'indexed-system' }), { includeMatter: false });
      f.visibleSystem.clear();
      assert.equal(await f.port.admitRecallThreadEvents({ threadId: 'indexed-system' }), null);
    },
    threadScope(false, 'indexed-system'),
  );
});
