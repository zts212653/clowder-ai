import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const date = '2026-01-01T00:00:00Z';
const labelNote = {
  anchor: 'doc:label-recovery',
  kind: 'lesson',
  status: 'active',
  authority: 'validated',
  title: '标签编辑后刷新页面丢失',
  summary: '保存标签后必须持久化，重新打开页面要能恢复更改。',
  updatedAt: date,
};
const naturalQuery = '侧栏里的标签刚改好，刷新页面之后标签又变回去了';

describe('document clues through the actual evidence store', () => {
  let store;
  let flags;

  beforeEach(async () => {
    flags = ['F163_AUTHORITY_BOOST', 'F200_CONSUMPTION_RERANK'].map((key) => [key, process.env[key]]);
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    store = new SqliteEvidenceStore(':memory:');
    await store.initialize();
  });

  afterEach(async () => {
    await store?.close();
    for (const [key, value] of flags) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('recalls document clues inside a natural Chinese sentence', async () => {
    await store.upsert([
      labelNote,
      {
        anchor: 'doc:login',
        kind: 'feature',
        status: 'active',
        title: '登录设置',
        summary: '刷新页面可以重新登录。',
        updatedAt: date,
      },
    ]);
    for (const boost of ['off', 'on']) {
      process.env.F163_AUTHORITY_BOOST = boost;
      process.env.F200_CONSUMPTION_RERANK = boost;
      for (const mode of ['lexical', 'hybrid']) {
        const result = await store.search(naturalQuery, { scope: 'docs', mode, limit: 3 });
        assert.ok(
          result.some((row) => row.anchor === labelNote.anchor),
          `${boost}/${mode}: relevant note absent`,
        );
      }
    }
  });

  it('keeps relevant mixed-language title clues ahead of incidental substring matches', async () => {
    await store.upsert([
      {
        ...labelNote,
        anchor: 'doc:mixed-title',
        kind: 'feature',
        title: 'café 工具栏编辑与保存',
        summary: '编辑工具栏后保存更改。',
      },
      {
        ...labelNote,
        anchor: 'doc:incidental',
        kind: 'feature',
        title: 'xcaféy 连接状态',
        summary: '工具栏连接状态。',
      },
    ]);
    const result = await store.search('编辑 café 工具栏 保存', { scope: 'docs', limit: 2 });
    assert.equal(result[0]?.anchor, 'doc:mixed-title');
  });

  it('preserves exact-anchor lookup and document scope', async () => {
    await store.upsert([labelNote]);
    assert.equal((await store.search(labelNote.anchor, { limit: 1 }))[0]?.anchor, labelNote.anchor);
    assert.equal((await store.search(naturalQuery, { scope: 'threads' })).length, 0);
    assert.equal((await store.search(naturalQuery, { scope: 'sessions' })).length, 0);
  });

  it('applies existing visibility and provenance filters to expanded document candidates', async () => {
    const row = {
      ...labelNote,
      worldId: 'world-a',
      sceneId: 'scene-a',
      provenance: { tier: 'authoritative', source: 'synthetic-fixture' },
    };
    await store.upsert([
      row,
      { ...row, anchor: 'doc:other-world', worldId: 'world-b' },
      { ...row, anchor: 'doc:other-scene', sceneId: 'scene-b' },
      { ...row, anchor: 'doc:archived', status: 'archived' },
      { ...row, anchor: 'doc:newer', updatedAt: '2026-03-01T00:00:00Z' },
      { ...row, anchor: 'doc:untrusted', provenance: { tier: 'soft_clue', source: 'synthetic-fixture' } },
      { ...row, anchor: 'thread:other-kind', kind: 'thread' },
    ]);
    const result = await store.search(naturalQuery, {
      scope: 'docs',
      status: 'active',
      dateFrom: '2025-12-01',
      dateTo: '2026-02-01',
      worldId: 'world-a',
      sceneId: 'scene-a',
      provenanceTier: 'authoritative',
      limit: 20,
    });
    assert.deepEqual(
      result.map((item) => item.anchor),
      [labelNote.anchor],
    );
  });
});
