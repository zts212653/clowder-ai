import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';

let store;
let flags;
const row = (anchor, kind, title) => ({
  anchor,
  kind,
  title,
  status: 'active',
  authority: 'validated',
  summary: '',
  updatedAt: '2026-01-01T00:00:00Z',
});

beforeEach(async () => {
  flags = ['F163_AUTHORITY_BOOST', 'F200_CONSUMPTION_RERANK', 'F163_COMPRESSION'].map((key) => [key, process.env[key]]);
  for (const [key] of flags) process.env[key] = 'off';
  const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
  store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
});

afterEach(() => {
  store?.close();
  for (const [key, value] of flags) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it('retains legacy substring document candidates while preferring whole-word clues', async () => {
  await store.upsert([row('doc:substring', 'feature', 'PostgreSQL configuration guide')]);
  for (const options of [{ scope: 'docs' }, { scope: 'memory' }, { scope: 'all' }, {}]) {
    const result = await store.search('postgres 迁移', { ...options, limit: 5 });
    assert.deepEqual(
      result.map((item) => item.anchor),
      ['doc:substring'],
      JSON.stringify(options),
    );
  }
  await store.upsert([row('doc:word', 'feature', 'Postgres migration guide')]);
  const result = await store.search('postgres 迁移', { scope: 'docs', limit: 5 });
  assert.deepEqual(
    result.map((item) => item.anchor),
    ['doc:word', 'doc:substring'],
  );
});

it('keeps strong literal conversation hits in finite mixed-scope result windows', async () => {
  await store.upsert([
    row('thread-literal', 'thread', 'sqlite migration failure'),
    ...Array.from({ length: 10 }, (_, i) => row(`doc:${i}`, 'feature', `标签记录 ${i}`)),
  ]);
  for (const scope of ['all', undefined]) {
    for (const limit of [5, 20]) {
      const result = await store.search('sqlite migration 侧栏里的标签刚改好', { scope, limit });
      assert.equal(result[0]?.anchor, 'thread-literal', `${scope}/${limit}`);
      assert.ok(
        result.some((item) => item.kind === 'feature'),
        'new document clues remain available',
      );
    }
  }
});

it('allows stronger document clues to precede a weak literal conversation match', async () => {
  await store.upsert([
    row('thread-weak', 'thread', 'sqlite connection status'),
    row('doc:strong', 'feature', 'sqlite migration 侧栏 标签'),
  ]);
  const result = await store.search('sqlite migration 侧栏里的标签刚改好', { scope: 'all', limit: 5 });
  assert.equal(result[0]?.anchor, 'doc:strong');
  assert.ok(
    result.some((item) => item.anchor === 'thread-weak'),
    'retain the original literal candidate',
  );
});

it('does not let a rare weak document block stronger documents behind its lane head', async () => {
  await store.upsert([
    ...Array.from({ length: 10 }, (_, i) => row(`doc:strong-${i}`, 'feature', 'beta gamma 标签')),
    ...Array.from({ length: 10 }, (_, i) => row(`thread-${i}`, 'thread', 'beta gamma')),
    row('doc:weak', 'feature', 'alpha'),
  ]);
  const query = 'alpha beta gamma 标签';
  for (const scope of ['all', undefined]) {
    const all = await store.search(query, { scope, limit: 30 });
    const page = await store.search(query, { scope, limit: 5 });
    assert.ok(page.every((item) => item.anchor.startsWith('doc:strong-')));
    assert.deepEqual(
      page.map((item) => item.anchor),
      all.slice(0, 5).map((item) => item.anchor),
    );
  }
});

it('does not let a keyword-only weak conversation block a stronger conversation behind it', async () => {
  await store.upsert([
    ...Array.from({ length: 10 }, (_, i) => row(`doc-${i}`, 'feature', 'beta gamma')),
    row('thread-strong', 'thread', 'beta gamma 标签'),
    { ...row('thread-weak', 'thread', 'other content'), keywords: ['alpha'] },
  ]);
  const query = 'alpha beta gamma 标签';
  for (const scope of ['all', undefined]) {
    const all = await store.search(query, { scope, limit: 30 });
    const page = await store.search(query, { scope, limit: 5 });
    assert.equal(page[0]?.anchor, 'thread-strong');
    assert.deepEqual(
      page.map((item) => item.anchor),
      all.slice(0, 5).map((item) => item.anchor),
    );
  }
});
