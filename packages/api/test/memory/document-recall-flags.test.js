import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

describe('document recall under existing ranking flags', () => {
  let store;
  let flags;

  beforeEach(async () => {
    flags = ['F163_AUTHORITY_BOOST', 'F200_CONSUMPTION_RERANK', 'F163_COMPRESSION'].map((key) => [
      key,
      process.env[key],
    ]);
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    store = new SqliteEvidenceStore(':memory:');
    await store.initialize();
    process.env.F163_AUTHORITY_BOOST = 'on';
    process.env.F200_CONSUMPTION_RERANK = 'on';
    process.env.F163_COMPRESSION = 'suggest';
  });

  afterEach(async () => {
    await store?.close();
    for (const [key, value] of flags) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('keeps a precise document title ahead of incidental formal lesson clues', async () => {
    await store.upsert([
      {
        anchor: 'SPEC42',
        kind: 'feature',
        status: 'active',
        updatedAt: '2026-01-01T00:00:00Z',
        title: 'SPEC42 设计 预览',
        summary: '功能文档',
        sourcePath: 'features/synthetic-preview.md',
        authority: 'validated',
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        anchor: `doc:preview-${i}`,
        kind: 'plan',
        status: 'active',
        updatedAt: '2026-01-01T00:00:00Z',
        title: '设计 预览',
        summary: '截图 示例',
        sourcePath: `plans/synthetic-preview-${i}.md`,
        authority: 'candidate',
      })),
      {
        anchor: 'lesson:incidental',
        kind: 'lesson',
        status: 'active',
        updatedAt: '2026-01-01T00:00:00Z',
        title: '截图',
        summary: '另一项工作的结论',
        sourcePath: 'lessons-learned.md',
        authority: 'constitutional',
      },
    ]);
    const result = await store.search('SPEC42 设计 预览 截图', { scope: 'docs', limit: 5 });
    assert.equal(result[0]?.anchor, 'SPEC42');
  });

  it('bounds extra lesson promotion and preserves the prefix of a larger result window', async () => {
    await store.upsert([
      ...Array.from({ length: 10 }, (_, i) => ({
        anchor: `spec:${i}`,
        kind: 'feature',
        status: 'active',
        updatedAt: '2026-01-01T00:00:00Z',
        title: '取消任务 重启恢复',
        summary: '取消任务后恢复重启流程的设计',
        authority: 'validated',
        sourcePath: `features/synthetic-cancel-${i}.md`,
      })),
      ...Array.from({ length: 8 }, (_, i) => ({
        anchor: `lesson:${i}`,
        kind: 'lesson',
        status: 'active',
        updatedAt: '2026-01-01T00:00:00Z',
        title: 'review 验证 结论',
        summary: '另一项工作的评审记录',
        authority: 'constitutional',
        sourcePath: 'lessons-learned.md',
      })),
    ]);
    const query = '取消任务 重启恢复 review';
    const result = await store.search(query, { scope: 'docs', limit: 5 });
    assert.ok(result.filter((row) => row.kind === 'feature').length >= 3);
    const larger = await store.search(query, { scope: 'docs', limit: 10 });
    assert.deepEqual(
      result.map((row) => row.anchor),
      larger.slice(0, 5).map((row) => row.anchor),
    );
  });

  it('keeps relevant lessons discoverable beyond the extra promotion slots', async () => {
    const lessons = Array.from({ length: 6 }, (_, i) => ({
      anchor: `lesson:recovery-${i}`,
      kind: 'lesson',
      status: 'active',
      updatedAt: '2026-01-01T00:00:00Z',
      title: `标签 保存 恢复 ${i}`,
      authority: 'constitutional',
      sourcePath: 'lessons-learned.md',
    }));
    await store.upsert(lessons);
    const result = await store.search('标签 保存 恢复', { scope: 'docs', limit: 6 });
    assert.deepEqual(new Set(result.map((row) => row.anchor)), new Set(lessons.map((row) => row.anchor)));
  });
});
