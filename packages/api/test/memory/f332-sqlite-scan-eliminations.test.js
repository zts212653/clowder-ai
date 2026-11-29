import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as yieldToIo } from 'node:timers/promises';
import * as sqliteVec from 'sqlite-vec';
import { IndexBuilder } from '../../dist/domains/memory/IndexBuilder.js';
import { PassageVectorStore, passageVectorKey } from '../../dist/domains/memory/PassageVectorStore.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import {
  applyMigrations,
  CURRENT_SCHEMA_VERSION,
  ensurePassageVectorTable,
  ensureVectorTable,
} from '../../dist/domains/memory/schema.js';
import { VectorStore } from '../../dist/domains/memory/VectorStore.js';
import { reconcileGenerationInvalidations } from '../../dist/domains/memory/vector-generation-invalidation.js';
import { vectorGenerationTables } from '../../dist/domains/memory/vector-generation-tables.js';
import { createVectorInvalidator } from '../../dist/domains/memory/vector-invalidation.js';
import { HOLD_WAIT_CANDIDATE_FILTER } from '../../dist/infrastructure/scheduler/hold-wait-candidate-schema.js';
import { MANAGED_COMMAND_CANDIDATE_FILTER } from '../../dist/infrastructure/scheduler/managed-command-candidate-schema.js';

function explainDetails(db, sql, ...params) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows.map((row) => row.detail);
}

async function runWarmup(builder) {
  builder.startPassageEmbeddingWarmup();
  await yieldToIo();
  while (builder.isPassageWarmupActive()) await yieldToIo();
}

test('F332 V87 adds idx_evidence_docs_anchor_nocase for all 3 COLLATE NOCASE lookups and logs migration time', async () => {
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  try {
    const db = store.getDb();
    assert.ok(CURRENT_SCHEMA_VERSION >= 87, `expected schema >= 87, got ${CURRENT_SCHEMA_VERSION}`);

    await store.upsert([
      {
        anchor: 'F186',
        kind: 'feature',
        status: 'active',
        title: 'Mixed-case anchor fixture',
        sourceHash: 'hash-f186',
        updatedAt: '2026-11-23T00:00:00Z',
      },
    ]);

    const foundLower = await store.getByAnchor('f186');
    assert.equal(foundLower?.anchor, 'F186');
    const revLower = await store.getIndexedSourceRevision('f186');
    assert.equal(revLower?.sourceHash, 'hash-f186');

    const getByAnchorPlan = explainDetails(db, 'SELECT * FROM evidence_docs WHERE anchor = ? COLLATE NOCASE', 'f186');
    const searchBypassPlan = explainDetails(
      db,
      "SELECT * FROM evidence_docs WHERE anchor = ? COLLATE NOCASE AND kind != 'session' AND kind != 'thread'",
      'f186',
    );
    const sourceRevPlan = explainDetails(
      db,
      `SELECT d.source_hash AS sourceHash, v.source_hash AS vectorSourceHash
       FROM evidence_docs d LEFT JOIN ${vectorGenerationTables().documentSources} v ON v.anchor=d.anchor
       WHERE d.anchor=? COLLATE NOCASE`,
      'f186',
    );

    for (const [label, plan] of [
      ['getByAnchor', getByAnchorPlan],
      ['searchBypass', searchBypassPlan],
      ['getIndexedSourceRevision', sourceRevPlan],
    ]) {
      assert.ok(
        plan.some((d) => d.includes('idx_evidence_docs_anchor_nocase')),
        `${label} must use idx_evidence_docs_anchor_nocase, got: ${plan.join(' | ')}`,
      );
      assert.ok(
        !plan.some((d) => /^SCAN (?:evidence_docs|d)\b/.test(d)),
        `${label} must not full-scan evidence_docs, got: ${plan.join(' | ')}`,
      );
    }

    db.exec(`
      DROP INDEX IF EXISTS idx_evidence_docs_anchor_nocase;
      DROP INDEX IF EXISTS idx_dynamic_task_defs_template_created;
      DROP INDEX IF EXISTS idx_dynamic_hold_wait_candidates;
      DROP INDEX IF EXISTS idx_recall_events_nonempty_consumed;
      DELETE FROM schema_version WHERE version >= 87;
    `);
    const migrationLogs = [];
    applyMigrations(db, {
      info: (fields, msg) => migrationLogs.push({ fields, msg }),
    });
    assert.equal(migrationLogs.length, 1);
    assert.equal(migrationLogs[0]?.msg, '[F332] Applied schema V87 scan-elimination indexes');
    assert.equal(migrationLogs[0]?.fields.version, 87);
    assert.equal(typeof migrationLogs[0]?.fields.elapsedMs, 'number');
  } finally {
    await store.close();
  }
});

test('F332 V87 eliminates scans on dynamic_task_defs template/hold-wait lookups and recall_events consumed metrics', async () => {
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  try {
    const db = store.getDb();

    const templatePlan = explainDetails(
      db,
      "SELECT * FROM dynamic_task_defs WHERE (template_id || '') = ? ORDER BY created_at DESC",
      'present-loop',
    );
    assert.ok(
      templatePlan.some((d) => d.includes('idx_dynamic_task_defs_template_created')),
      `getByTemplateId must use idx_dynamic_task_defs_template_created, got: ${templatePlan.join(' | ')}`,
    );
    assert.ok(
      !templatePlan.some((d) => d.includes('TEMP B-TREE')),
      `getByTemplateId must not sort via TEMP B-TREE, got: ${templatePlan.join(' | ')}`,
    );

    const managedPlan = explainDetails(
      db,
      `SELECT * FROM dynamic_task_defs WHERE ${MANAGED_COMMAND_CANDIDATE_FILTER} ORDER BY created_at DESC`,
    );
    assert.ok(
      managedPlan.some((d) => d.includes('idx_dynamic_managed_candidates')),
      `listManagedCommandCandidates must keep using idx_dynamic_managed_candidates, got: ${managedPlan.join(' | ')}`,
    );

    const holdWaitPlan = explainDetails(
      db,
      `SELECT * FROM dynamic_task_defs WHERE ${HOLD_WAIT_CANDIDATE_FILTER} ORDER BY created_at DESC`,
    );
    assert.ok(
      holdWaitPlan.some((d) => d.includes('idx_dynamic_hold_wait_candidates')),
      `listHoldWaitCandidates must use dedicated partial index idx_dynamic_hold_wait_candidates, got: ${holdWaitPlan.join(' | ')}`,
    );

    const recallPlan = explainDetails(
      db,
      "SELECT consumed_json, timestamp FROM recall_events WHERE consumed_json != '[]'",
    );
    assert.ok(
      recallPlan.some((d) => d.includes('idx_recall_events_nonempty_consumed')),
      `refreshAnchorMetrics must use idx_recall_events_nonempty_consumed, got: ${recallPlan.join(' | ')}`,
    );
  } finally {
    await store.close();
  }
});

test('F332 idle passage warmup skips count(*) scans while all direct vector writers still invalidate completion', async () => {
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  try {
    const db = store.getDb();
    sqliteVec.load(db);
    ensureVectorTable(db, 4);
    ensurePassageVectorTable(db, 4);

    await store.upsert([
      { anchor: 'parent', kind: 'thread', status: 'active', title: 'Fixture', updatedAt: '2026-11-23' },
    ]);
    for (let i = 0; i < 6; i++) {
      db.prepare('INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES(?,?,?,?)').run(
        'parent',
        `p-${i}`,
        `Passage content ${i}`,
        '2026-11-23T00:00:00Z',
      );
    }

    const model = { modelId: 'warmup-scan-check', modelRev: '1', dim: 4 };
    const embedding = {
      load: async () => {},
      dispose: () => {},
      isReady: () => true,
      reprobeIfNeeded: async () => {},
      getModelInfo: () => model,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
    };
    const passages = new PassageVectorStore(db, 4);
    const builder = new IndexBuilder(store, '/unused-f332-warmup-fixture', {
      embedding,
      vectorStore: new VectorStore(db, 4),
      passageVectorStore: passages,
    });

    await runWarmup(builder);
    assert.equal(passages.count(), 6);

    let countQueries = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/SELECT\s+count\(\*\)/i.test(sql) && /(?:evidence_passages|_rowids\b)/.test(sql)) {
        countQueries++;
      }
      return origPrepare(sql);
    };

    await runWarmup(builder);
    assert.equal(countQueries, 0, 'idle 30s warmup tick must issue 0 count(*) scans');

    origPrepare(
      `INSERT INTO dynamic_task_defs(id,template_id,trigger_json,params_json,display_json,enabled,created_by,created_at)
       VALUES('t1','reminder','{}','{}','{}',1,'cat:codex61-sol','2026-11-23T00:00:00Z')`,
    ).run();
    await runWarmup(builder);
    assert.equal(countQueries, 0, 'unrelated table writes on same connection must not trigger count(*) scans');

    db.prepare = origPrepare;

    passages.delete(passageVectorKey('parent', 'p-2'));
    assert.equal(passages.count(), 5);
    await runWarmup(builder);
    assert.equal(passages.count(), 6, 'PassageVectorStore.delete must invalidate warmup certificate');

    const invalidatePassage = createVectorInvalidator(db, 'passage_vectors');
    invalidatePassage(passageVectorKey('parent', 'p-3'));
    assert.equal(passages.count(), 5);
    await runWarmup(builder);
    assert.equal(passages.count(), 6, 'createVectorInvalidator must invalidate warmup certificate');

    passages.clearAll();
    assert.equal(passages.count(), 0);
    await runWarmup(builder);
    assert.equal(passages.count(), 6, 'PassageVectorStore.clearAll must invalidate warmup certificate');

    db.prepare(
      `INSERT INTO ${passages.tables.passageSources}(passage_key,revision_hash) VALUES(?,'invalidated')
       ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'`,
    ).run(passageVectorKey('parent', 'p-4'));
    reconcileGenerationInvalidations(db, passages.tables);
    assert.equal(passages.count(), 5);
    await runWarmup(builder);
    assert.equal(passages.count(), 6, 'reconcileGenerationInvalidations must invalidate warmup certificate');
  } finally {
    await store.close();
  }
});
