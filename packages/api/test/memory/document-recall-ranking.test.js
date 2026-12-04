import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function rankingRow(anchor, overrides = {}) {
  return {
    anchor,
    kind: 'plan',
    title: '质量 方案',
    summary: null,
    keywords: JSON.stringify(['质量', '方案']),
    updated_at: '2026-11-25T00:00:00Z',
    superseded_by: null,
    source_path: 'plans/current.md',
    provenance_tier: 'authoritative',
    ...overrides,
  };
}

describe('Chinese document ranking retains existing tie breaks', () => {
  it('prefers title matches when keyword coverage and inverse-frequency scores tie', async () => {
    const { rankChineseDocumentRows } = await import('../../dist/domains/memory/document-lexical-recall.js');
    const rows = [rankingRow('keyword-only', { title: '执行记录' }), rankingRow('keyword-and-title')];
    assert.deepEqual(
      rankChineseDocumentRows(rows, ['质量', '方案']).map((row) => row.anchor),
      ['keyword-and-title', 'keyword-only'],
    );
  });

  it('retains supersession, archive, provenance and recency quality ordering on equal hits', async () => {
    const { rankChineseDocumentRows } = await import('../../dist/domains/memory/document-lexical-recall.js');
    const rows = [
      rankingRow('superseded', { superseded_by: 'current' }),
      rankingRow('archived', { source_path: 'archive/plan.md' }),
      rankingRow('unknown-source', { provenance_tier: null }),
      rankingRow('older', { updated_at: '2026-08-01T00:00:00Z' }),
      rankingRow('current'),
    ];
    assert.deepEqual(
      rankChineseDocumentRows(rows, ['质量', '方案']).map((row) => row.anchor),
      ['current', 'older', 'unknown-source', 'archived', 'superseded'],
    );
  });

  it('matches non-ASCII words with Unicode boundaries in mixed Chinese queries', async () => {
    const { rankChineseDocumentRows } = await import('../../dist/domains/memory/document-lexical-recall.js');
    for (const word of ['café', 'カフェ']) {
      const rows = [
        rankingRow('whole-word', { title: `${word} menu`, keywords: null }),
        rankingRow('inside-word', { title: `x${word}y menu`, keywords: null }),
      ];
      assert.deepEqual(
        rankChineseDocumentRows(rows, [word, '咖啡']).map((row) => row.anchor),
        ['whole-word'],
      );
    }
  });
});

it('retains short Chinese clues that ICU may split into single characters', async () => {
  const { chineseDocumentWords } = await import('../../dist/domains/memory/document-lexical-recall.js');
  assert.ok(chineseDocumentWords('做视频 翻车 教训').includes('翻车'));
});
