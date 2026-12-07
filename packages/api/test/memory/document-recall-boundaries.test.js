import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';

const query = '侧栏里的标签刚改好，刷新页面之后标签又变回去了';
const evidence = (anchor, kind = 'feature', title = '标签编辑后刷新页面丢失', authority = 'validated') => ({
  anchor,
  kind,
  title,
  authority,
  status: 'active',
  summary: '',
  updatedAt: '2026-01-01T00:00:00Z',
});
let store;
let savedFlags;

beforeEach(async () => {
  savedFlags = ['F163_AUTHORITY_BOOST', 'F200_CONSUMPTION_RERANK', 'F163_COMPRESSION'].map((key) => [
    key,
    process.env[key],
  ]);
  process.env.F163_AUTHORITY_BOOST = 'off';
  process.env.F200_CONSUMPTION_RERANK = 'off';
  process.env.F163_COMPRESSION = 'off';
  const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
  store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
});

afterEach(() => {
  store?.close();
  for (const [key, value] of savedFlags) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it('keeps a Chinese exact anchor through authority/consumption ranking and lexical top-k', async () => {
  const anchor = 'doc:数据恢复';
  await store.upsert([
    evidence(anchor, 'feature', 'Precise target'),
    ...Array.from({ length: 6 }, (_, i) => evidence(`doc:other-${i}`, 'lesson', '数据 恢复记录', 'constitutional')),
  ]);
  for (const authority of ['on', 'off', 'shadow']) {
    for (const consumption of ['off', 'on', 'shadow']) {
      process.env.F163_AUTHORITY_BOOST = authority;
      process.env.F200_CONSUMPTION_RERANK = consumption;
      for (const limit of [1, 5]) {
        for (const mode of ['lexical', 'hybrid']) {
          const result = await store.searchWithMeta(anchor, { scope: 'docs', mode, limit });
          assert.equal(result.items[0]?.anchor, anchor, `${authority}/${consumption}/${mode}/${limit}`);
          if (mode === 'hybrid') assert.equal(result.meta.effectiveMode, 'lexical');
        }
      }
    }
  }
});

it('expands only documents in kind, all and default queries while retaining literal conversation hits', async () => {
  await store.upsert([
    evidence('doc:labels'),
    evidence('thread-a', 'thread'),
    evidence('session-a', 'session'),
    evidence('thread-literal', 'thread', query),
    evidence('session-literal', 'session', query),
  ]);
  for (const options of [{ kind: 'thread' }, { scope: 'threads' }]) {
    const result = await store.search(query, { ...options, limit: 20 });
    assert.deepEqual(
      result.map((item) => item.anchor),
      ['thread-literal'],
      JSON.stringify(options),
    );
  }
  for (const options of [{ kind: 'session' }, { scope: 'sessions' }]) {
    const result = await store.search(query, { ...options, limit: 20 });
    assert.deepEqual(
      result.map((item) => item.anchor),
      ['session-literal'],
      JSON.stringify(options),
    );
  }
  for (const options of [{ scope: 'all' }, {}]) {
    const result = await store.search(query, { ...options, limit: 20 });
    assert.ok(
      result.some((item) => item.anchor === 'doc:labels'),
      'document expansion remains available',
    );
    assert.deepEqual(
      new Set(result.filter((item) => ['thread', 'session'].includes(item.kind)).map((item) => item.anchor)),
      new Set(['thread-literal', 'session-literal']),
      JSON.stringify(options),
    );
  }
  for (const options of [{ scope: 'docs' }, { scope: 'memory' }, { kind: 'feature' }]) {
    const result = await store.search(query, { ...options, limit: 20 });
    assert.deepEqual(
      result.map((item) => item.anchor),
      ['doc:labels'],
      JSON.stringify(options),
    );
  }
});

it('keeps Chinese document recall on the non-degraded vector-backed hybrid path', async () => {
  const sqliteVec = await import('sqlite-vec');
  const { ensureVectorTable } = await import('../../dist/domains/memory/schema.js');
  const { VectorStore } = await import('../../dist/domains/memory/VectorStore.js');
  const db = store.getDb();
  sqliteVec.load(db);
  ensureVectorTable(db, 3);
  const vectorStore = new VectorStore(db, 3);
  const embedding = {
    isReady: () => true,
    reprobeIfNeeded: async () => {},
    embed: async () => [new Float32Array([1, 0, 0])],
    getModelInfo: () => ({ modelId: 'document-recall-fixture', modelRev: '1', dim: 3 }),
    load: async () => {},
    dispose() {},
  };
  vectorStore.initMeta(embedding.getModelInfo());
  await store.upsert([evidence('doc:labels')]);
  vectorStore.upsert('doc:labels', new Float32Array([1, 0, 0]));
  store.setEmbedDeps({ embedding, vectorStore, mode: 'on' });
  const result = await store.searchWithMeta(query, { scope: 'docs', mode: 'hybrid', limit: 5 });
  assert.equal(result.meta.degraded, false);
  assert.ok(result.items.some((item) => item.anchor === 'doc:labels'));
});
