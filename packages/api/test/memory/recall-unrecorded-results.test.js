/**
 * A search whose result the ledger never recorded (`result_unmerged`,
 * `parser_miss`) tells us nothing about whether the cat read it. Counting it as
 * "ignored / abandoned" blamed the cats for a bookkeeping gap: every Claude
 * search was stored that way until Claude results reached the ledger, and Codex
 * `resultUnit=message` searches still are.
 *
 * These rows stay out of every "didn't read" numerator and out of every
 * "read after" denominator; they are reported on their own instead.
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

const NOW = Date.now();

function event(overrides) {
  return {
    invocationId: 'inv',
    sessionId: 'sess',
    threadId: 'thread-1',
    catId: 'opus',
    toolName: 'search_evidence',
    timestamp: NOW - 60_000,
    turnIndex: 0,
    status: 'success',
    summary: {},
    ...overrides,
  };
}

const F200 = { anchor: 'F200', rank: 0, sourcePath: 'docs/features/F200-memory-recall-eval.md', docKind: 'feature' };
const F192 = { anchor: 'F192', rank: 0, sourcePath: 'docs/features/F192-harness.md', docKind: 'feature' };

// Five searches in five invocations so no window or bundle links them.
const EVENTS = [
  // A: result recorded, then read → used
  event({
    invocationId: 'inv-a',
    summary: { query: 'qa', resultStatus: 'counted', resultCount: 1, _resultMerged: true, _f200Candidates: [F200] },
  }),
  event({
    invocationId: 'inv-a',
    toolName: 'Read',
    timestamp: NOW - 50_000,
    summary: { file_path: '/repo/docs/features/F200-memory-recall-eval.md' },
  }),
  // B: result recorded, never read → genuinely ignored
  event({
    invocationId: 'inv-b',
    summary: { query: 'qb', resultStatus: 'counted', resultCount: 1, _resultMerged: true, _f200Candidates: [F192] },
  }),
  // C: nothing came back to the ledger (what Claude searches used to look like)
  event({ invocationId: 'inv-c', summary: { query: 'qc' } }),
  // D: the result arrived but carried no recall-meta (Codex resultUnit=message)
  event({ invocationId: 'inv-d', summary: { query: 'qd', _resultMerged: true } }),
  // E: a real zero-hit search
  event({
    invocationId: 'inv-e',
    summary: { query: 'qe', resultStatus: 'no_results', resultCount: 0, _resultMerged: true },
  }),
];

describe('unrecorded results stay out of the read / abandon metrics', () => {
  let db;

  beforeEach(async () => {
    const { default: Database } = await import('better-sqlite3');
    const { SCHEMA_V1, applyMigrations } = await import('../../dist/domains/memory/schema.js');
    const { RecallEventCorrelator } = await import('../../dist/domains/memory/RecallEventCorrelator.js');
    db = new Database(':memory:');
    db.exec(SCHEMA_V1);
    db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (1, ?)').run(new Date().toISOString());
    applyMigrations(db);
    const correlator = new RecallEventCorrelator(db);
    // The hook stamps the thread after correlating; do the same so thread-scoped readers see the rows.
    const batch = correlator.correlateWindow(EVENTS);
    for (const row of batch) row.threadId = 'thread-1';
    correlator.persistBatch(batch);
  });

  it('the ledger really holds the two unrecorded statuses', () => {
    const statuses = db.prepare('SELECT query, result_status FROM recall_events ORDER BY query').all();
    assert.deepEqual(
      statuses.map((row) => [row.query, row.result_status]),
      [
        ['qa', 'counted'],
        ['qb', 'counted'],
        ['qc', 'result_unmerged'],
        ['qd', 'parser_miss'],
        ['qe', 'no_results'],
      ],
    );
  });

  it('RecallMetricsComputer rates are taken over searches whose result was recorded', async () => {
    const { RecallMetricsComputer } = await import('../../dist/domains/memory/RecallMetricsComputer.js');
    const report = new RecallMetricsComputer(db).computeMetrics({ days: 1, toMs: NOW });

    assert.equal(report.totalEvents, 3, 'population of the rates: A, B, E');
    assert.equal(report.unrecordedResults, 2, 'C and D reported on their own');
    assert.equal(report.core.searchAbandonRate, 2 / 3, 'B and E were not read; C and D are not counted either way');
    assert.equal(report.core.consumedAt3, 1 / 3);
  });

  it('a window holding only unrecorded results reports zero rates, not NaN', async () => {
    db.prepare("DELETE FROM recall_events WHERE query IN ('qa','qb','qe')").run();
    const { RecallMetricsComputer } = await import('../../dist/domains/memory/RecallMetricsComputer.js');
    const report = new RecallMetricsComputer(db).computeMetrics({ days: 1, toMs: NOW });

    assert.equal(report.totalEvents, 0);
    assert.equal(report.unrecordedResults, 2);
    assert.equal(report.core.searchAbandonRate, 0);
    assert.equal(report.core.consumedAt3, 0);
  });

  it('getRecallStats24h does not count them as abandoned', async () => {
    const { getRecallStats24h } = await import('../../dist/domains/memory/recall-stats.js');
    const stats = getRecallStats24h(db);

    assert.equal(stats.total, 3);
    assert.equal(stats.abandoned, 2);
    assert.equal(stats.consumed, 1);
    assert.equal(stats.resultUnrecorded, 2);
  });

  it('the attention-cost axis does not count them as ignored', async () => {
    const { LifecycleTraceStore } = await import('../../dist/domains/memory/LifecycleTraceStore.js');
    const snapshot = new LifecycleTraceStore(db).computeThreeAxis(1);

    assert.equal(snapshot.attentionCost.value, 2, 'B and E; C and D are no evidence of an ignored result');
  });

  it('the memory page ledger reports them beside the search count instead of inside the read rate', async () => {
    const { readMemoryRecallStats } = await import('../../dist/routes/memory-recall-stats.js');
    const store = {
      list: async () => [{ id: 'thread-1' }],
      get: async () => ({ id: 'thread-1', title: 't', createdBy: 'system' }),
    };
    const { rows } = await readMemoryRecallStats(db, 'owner', store, 1);
    const search = rows.find((row) => row.source === 'pull' && row.surface === 'search_evidence');

    assert.equal(search.presented, 5, 'all five searches happened');
    assert.equal(search.inspected, 1);
    assert.equal(search.unrecorded, 2, 'two of them cannot say whether they were read');
  });
});
