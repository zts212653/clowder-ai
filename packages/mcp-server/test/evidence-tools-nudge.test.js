/**
 * search_evidence Payload Nudge Tests — F188 Phase F (AC-F3 + KD-7)
 *
 * Verifies deterministic nudge emission on no_match and low_hit, NO nudge
 * when high/mid doc anchors are present.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

describe('search_evidence nudge (AC-F3 + KD-7)', () => {
  let originalEnv;
  let originalFetch;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.CAT_CAFE_API_URL = 'http://127.0.0.1:3004';
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    globalThis.fetch = originalFetch;
  });

  test('no_match (zero results) emits navigation nudge with an exact-anchor and recent-browse next step', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ degraded: false, results: [] }),
    });
    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'nonsense gibberish' });
    const text = result.content[0].text;
    assert.ok(text.includes('No results found for: nonsense gibberish'));
    assert.ok(text.includes('Memory navigation'));
    assert.ok(text.includes('exact anchor'), 'nudge offers an exact anchor (graph relations)');
    assert.ok(text.includes('browse recent'), 'nudge offers recent browsing without a query');
    assert.doesNotMatch(text, /cat_cafe_graph_resolve|cat_cafe_list_recent/); // mcp-cutover-negative-reference: absence
    // F256 Phase A AC-A3: nudge should link to search best practices skill
    assert.ok(text.includes('memory-search-best-practices'), 'no_match nudge links to search skill');
  });

  test('low_hit (no high/mid doc anchors) emits nudge despite having results', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          // Only low match-rank and non-doc sourceType — should trigger nudge
          { title: 'Random msg', anchor: 'thread-x:1', snippet: 'unrelated', matchRank: 'low', sourceType: 'thread' },
        ],
      }),
    });
    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'F186' });
    const text = result.content[0].text;
    assert.ok(text.includes('Memory navigation'), 'low-hit must emit nudge');
    assert.ok(text.includes('exact anchor'));
    // F256 Phase A AC-A3: nudge should link to search best practices skill
    assert.ok(text.includes('memory-search-best-practices'), 'low_hit nudge links to search skill');
  });

  test('exact anchor evidence present at high rank → NO nudge (would be noise)', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'F102: Memory System',
            anchor: 'F102',
            snippet: 'core',
            relevance: { state: 'exact_anchor' },
            matchRank: 'high',
            sourceType: 'feature',
          },
        ],
      }),
    });
    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'F102' });
    const text = result.content[0].text;
    assert.ok(!text.includes('Memory navigation —'), 'high match-rank hit must NOT emit nudge');
    // But the existing "有文本匹配依据的候选" Read-reminder hook should still appear
    assert.ok(text.includes('有文本匹配依据的候选'));
  });

  test('exact architecture title evidence present → NO nudge and still emits Read reminder', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'Memory System Overview',
            anchor: 'doc:architecture/memory-system-overview',
            snippet: 'architecture map',
            relevance: { state: 'exact_title' },
            matchRank: 'high',
            sourceType: 'architecture',
          },
        ],
      }),
    });
    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'Memory System Overview' });
    const text = result.content[0].text;
    assert.ok(!text.includes('Memory navigation —'), 'architecture docs are document hits, not low-hit noise');
    assert.ok(text.includes('有文本匹配依据的候选'), 'architecture docs should trigger the Read reminder');
    assert.ok(text.includes('doc:architecture/memory-system-overview'));
  });

  test('coverage intent emits coverage nudge even with high match-rank doc hits', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'AUDHD operating manual',
            anchor: 'docs/stories/audhd-self-observation/operator-audhd-operating-manual.md',
            snippet: 'canonical doc',
            matchRank: 'high',
            sourceType: 'lesson',
          },
        ],
      }),
    });

    const result = await handleSearchEvidence({ resultUnit: 'document', query: '哪些 thread 和 md 提过 AUDHD' });
    const text = result.content[0].text;

    assert.ok(text.includes('Coverage task'), 'coverage intent should emit a coverage-specific nudge');
    assert.ok(text.includes('memory-search-best-practices'), 'nudge should point cats to the search skill');
    assert.ok(text.includes('top-k'), 'nudge should warn that single top-k is not exhaustive');
  });

  test('standalone English which does not emit coverage nudge for single-answer lookup', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'ADR-019 Memory Routing',
            anchor: 'ADR-019',
            snippet: 'defines memory routing',
            matchRank: 'high',
            sourceType: 'decision',
          },
        ],
      }),
    });

    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'which ADR defines memory routing' });
    const text = result.content[0].text;

    assert.ok(!text.includes('Coverage task'), 'single-answer English which query should not emit coverage nudge');
  });

  test('English which with source-type target still emits coverage nudge', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'AUDHD thread digest',
            anchor: 'thread_mp70b8oyhx0xlif6',
            snippet: 'ADHD and ASD discussion',
            matchRank: 'high',
            sourceType: 'thread',
          },
        ],
      }),
    });

    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'which threads mention AUDHD' });
    const text = result.content[0].text;

    assert.ok(text.includes('Coverage task'), 'which + threads should emit coverage nudge');
  });

  test('English mention keyword emits coverage nudge for source-map lookups', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'AUDHD operating manual',
            anchor: 'docs/stories/audhd-self-observation/operator-audhd-operating-manual.md',
            snippet: 'canonical doc',
            matchRank: 'high',
            sourceType: 'lesson',
          },
        ],
      }),
    });

    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'mention AUDHD in docs' });
    const text = result.content[0].text;

    assert.ok(text.includes('Coverage task'), 'mention should emit coverage nudge');
  });

  test('exact title at mid rank → NO nudge (still relevant doc match)', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          {
            title: 'ADR-019',
            relevance: { state: 'exact_title' },
            anchor: 'docs/decisions/019',
            snippet: 'related',
            matchRank: 'mid',
            sourceType: 'decision',
          },
        ],
      }),
    });
    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'ADR-019' });
    const text = result.content[0].text;
    assert.ok(!text.includes('Memory navigation —'), 'mid match-rank doc hit must NOT emit nudge');
  });

  test('mixed low match-rank non-doc results → emit nudge (low-hit)', async () => {
    const { handleSearchEvidence } = await import('../../../../integrations/test/mcp-server/tools/evidence-tools.mjs');
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        degraded: false,
        results: [
          { title: 'thread msg', anchor: 'tx:1', snippet: '...', matchRank: 'low', sourceType: 'thread' },
          { title: 'session', anchor: 'sx:1', snippet: '...', matchRank: 'mid', sourceType: 'discussion' },
        ],
      }),
    });
    const result = await handleSearchEvidence({ resultUnit: 'document', query: 'whatever' });
    const text = result.content[0].text;
    assert.ok(text.includes('Memory navigation'), 'no DOC sourceType in high/mid → nudge fires');
  });
});
