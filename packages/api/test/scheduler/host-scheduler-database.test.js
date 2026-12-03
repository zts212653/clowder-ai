import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { captureVectorSource } from '@clowder-ai/plugin-memory-contract/vector-source';
import Database from 'better-sqlite3';
import { inspectCohortRecovery } from '../../dist/domains/memory/embedding-cohort-recovery.js';
import {
  initializeVectorBackend,
  prepareLifecycleBindings,
} from '../../dist/domains/memory/embedding-lifecycle-backend.js';
import { runMemoryProfileReadRecording } from '../../dist/domains/memory/MemoryProcess.js';
import { MatterMemoryStore } from '../../dist/domains/memory/matters/MatterMemoryStore.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { CURRENT_SCHEMA_VERSION, FTS_TRIGGER_STATEMENTS, SCHEMA_V1 } from '../../dist/domains/memory/schema.js';
import { MemoryPluginHost } from '../../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { createVectorIndexWriter } from '../../dist/domains/plugin/host-surface/memory/project-index-lifecycle-provider.js';
import {
  openHostSchedulerDatabase,
  prepareLegacyEvidenceDatabase,
  restoreLegacySchedulerDatabase,
} from '../../dist/infrastructure/scheduler/host-scheduler-database.js';
import { RunLedger } from '../../dist/infrastructure/scheduler/RunLedger.js';

function recordRun(ledger, subject) {
  ledger.record({
    task_id: 'ordinary-task',
    subject_key: subject,
    outcome: 'RUN_DELIVERED',
    signal_summary: null,
    duration_ms: 1,
    started_at: '2026-11-18T00:00:00.000Z',
    assigned_cat_id: null,
  });
}

test('a held evidence write lock does not delay scheduler recording or the API timer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-lock-'));
  const evidencePath = join(dir, 'evidence.sqlite');
  const scheduler = await openHostSchedulerDatabase(evidencePath);
  const store = new SqliteEvidenceStore(evidencePath);
  await store.initialize();
  t.after(async () => {
    store.close();
    scheduler.close();
    await rm(dir, { recursive: true, force: true });
  });
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const Database = require(workerData.binding);
     const db = new Database(workerData.evidencePath);
     db.exec('BEGIN IMMEDIATE');
     parentPort.postMessage('locked');
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
     db.exec('ROLLBACK');
     db.close();`,
    { eval: true, workerData: { evidencePath, binding: fileURLToPath(import.meta.resolve('better-sqlite3')) } },
  );
  const exit = once(worker, 'exit');
  await once(worker, 'message');
  const start = performance.now();
  const timer = new Promise((resolve) => setTimeout(() => resolve(performance.now() - start), 25));
  recordRun(new RunLedger(scheduler), 'during-evidence-rebuild');
  const recordMs = performance.now() - start;
  const approved = store.publishEntityApproval({
    operation: 'entities',
    context: { source: 'system' },
    entities: [
      {
        entityId: 'concept:isolated-approval',
        type: 'concept',
        canonicalName: 'Isolated approval',
        aliases: ['isolated approval'],
        provenance: [],
        stance: 'endorsed',
        visibilityScope: 'workspace',
        status: 'active',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  const receipt = {
    kind: 'record-profile-read',
    dbPath: evidencePath,
    input: {
      principal: { kind: 'invocation', userId: 'owner', catId: 'cat', threadId: 'thread', invocationId: 'invocation' },
      requestId: 'same-observation',
      memoryId: 'capsule',
      revision: 'first',
    },
  };
  const recorded = runMemoryProfileReadRecording(receipt);
  const elapsed = await timer;
  assert.equal(await recorded, 'recorded');
  assert.equal(await runMemoryProfileReadRecording(receipt), 'recorded');
  assert.equal(
    await runMemoryProfileReadRecording({ ...receipt, input: { ...receipt.input, revision: 'other' } }),
    'conflict',
  );
  assert.equal(store.getDb().prepare('SELECT COUNT(*) FROM profile_read_events').pluck().get(), 1);
  await approved;
  assert.equal((await store.getEntity('concept:isolated-approval'))?.canonicalName, 'Isolated approval');
  await exit;
  t.diagnostic(`scheduler record ${recordMs.toFixed(1)} ms, API timer ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed < 800, `evidence lock delayed API timer by ${elapsed.toFixed(1)} ms`);
  assert.equal(new RunLedger(scheduler).stats('ordinary-task').total, 1);
});

test('V88 keeps the original author columns and clears the previous role when Host edits the description', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-v88-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const original = await prepareLegacyEvidenceDatabase(dbPath);
  original.close();
  const legacy = new Database(dbPath);
  try {
    legacy.exec(`INSERT INTO schema_version VALUES (88, '2026-12-01T00:00:00.000Z');
      ALTER TABLE memory_matters ADD COLUMN description_author_role TEXT;
      INSERT INTO memory_matters(matter_id, owner_user_id, title, description, revision, status, created_at, updated_at)
        VALUES ('m-v88', 'owner', 'V88 matter', 'Legacy copy', 1, 'active', 1, 1);
      UPDATE memory_matters SET description_author_role = 'watcher' WHERE matter_id = 'm-v88';
      UPDATE memory_matters SET description_author_json = json_object('kind','agent','catId','original-cat','custom','keep-me') WHERE matter_id = 'm-v88';`);
  } finally {
    legacy.close();
  }

  const prepared = await prepareLegacyEvidenceDatabase(dbPath);
  try {
    const read = prepared.prepare(
      "SELECT description_author_json, description_author_role FROM memory_matters WHERE matter_id = 'm-v88'",
    );
    assert.equal(read.get().description_author_role, 'watcher');
    assert.equal(JSON.parse(read.get().description_author_json).custom, 'keep-me');
    new MatterMemoryStore(prepared).write(
      'owner',
      'owner',
      {
        operation: 'edit',
        matterId: 'm-v88',
        expectedRevision: 1,
        title: 'V88 matter',
        description: 'New description',
        requestId: 'author-change',
      },
      [],
      undefined,
      { kind: 'user', userId: 'owner' },
    );
    assert.deepEqual(read.get(), {
      description_author_json: '{"kind":"user","userId":"owner"}',
      description_author_role: null,
    });
    assert.equal(prepared.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 88);
  } finally {
    prepared.close();
  }

  const opened = new SqliteEvidenceStore(dbPath);
  try {
    await opened.initialize();
  } finally {
    opened.close();
  }
});

test('Host scheduler imports existing rows once and writes to a separate SQLite file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const legacy = await prepareLegacyEvidenceDatabase(dbPath);
  recordRun(new RunLedger(legacy), 'legacy');
  legacy.close();

  const schedulerDb = await openHostSchedulerDatabase(dbPath);
  try {
    const scheduler = new RunLedger(schedulerDb);
    recordRun(scheduler, 'before-memory');

    const memory = new SqliteEvidenceStore(dbPath);
    await memory.initialize();
    try {
      assert.notEqual(memory.getDb().name, schedulerDb.name);
      assert.equal(schedulerDb.prepare("SELECT name FROM sqlite_schema WHERE name = 'evidence_docs'").get(), undefined);
      assert.deepEqual(new RunLedger(memory.getDb()).stats('ordinary-task'), {
        total: 1,
        delivered: 1,
        failed: 0,
        skipped: 0,
      });
    } finally {
      memory.close();
    }

    recordRun(scheduler, 'after-memory');
    assert.deepEqual(
      scheduler.query('ordinary-task', 5).map((row) => row.subject_key),
      ['after-memory', 'before-memory', 'legacy'],
    );
  } finally {
    schedulerDb.close();
  }

  const reopened = await openHostSchedulerDatabase(dbPath);
  try {
    assert.equal(new RunLedger(reopened).stats('ordinary-task').total, 3);
  } finally {
    reopened.close();
  }
});

test('stopped Host rollback restores scheduler changes and reupgrade imports new legacy writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-downgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'evidence.sqlite');
  const legacy = await prepareLegacyEvidenceDatabase(path);
  recordRun(new RunLedger(legacy), 'legacy');
  legacy
    .prepare(`INSERT INTO evidence_docs (anchor, kind, status, title, updated_at)
    VALUES ('test:stored', 'lesson', 'active', 'Stored evidence', '2026-12-01T00:00:00.000Z')`)
    .run();
  legacy.close();
  const scheduler = await openHostSchedulerDatabase(path);
  recordRun(new RunLedger(scheduler), 'split');
  scheduler.exec('UPDATE scheduler_global_control SET enabled = 0 WHERE id = 1');
  scheduler.close();

  assert.equal(restoreLegacySchedulerDatabase(path), true);
  const oldHost = await prepareLegacyEvidenceDatabase(path);
  assert.equal(new RunLedger(oldHost).stats('ordinary-task').total, 2);
  assert.equal(oldHost.prepare('SELECT enabled FROM scheduler_global_control').pluck().get(), 0);
  assert.equal(
    oldHost.prepare("SELECT title FROM evidence_docs WHERE anchor = 'test:stored'").pluck().get(),
    'Stored evidence',
  );
  recordRun(new RunLedger(oldHost), 'rollback');
  oldHost.close();
  assert.equal(restoreLegacySchedulerDatabase(path), false);
  const upgraded = await openHostSchedulerDatabase(path);
  try {
    assert.deepEqual(
      new RunLedger(upgraded).query('ordinary-task', 5).map((row) => row.subject_key),
      ['rollback', 'split', 'legacy'],
    );
  } finally {
    upgraded.close();
  }
});

test('a scheduler already split by the first candidate can still restore to a stopped legacy Host', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-marker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'evidence.sqlite');
  const firstCandidate = await openHostSchedulerDatabase(path);
  recordRun(new RunLedger(firstCandidate), 'first-candidate');
  firstCandidate.exec('ALTER TABLE host_scheduler_layout DROP COLUMN transfer_id');
  firstCandidate.close();

  assert.equal(restoreLegacySchedulerDatabase(path), true);
  const legacy = new Database(path, { readonly: true });
  try {
    assert.equal(new RunLedger(legacy).query('ordinary-task', 1)[0].subject_key, 'first-candidate');
  } finally {
    legacy.close();
  }
});

test('Host scheduler refuses a future legacy database without applying migrations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-unknown-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const seed = new Database(dbPath);
  seed.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    INSERT INTO schema_version VALUES (999, '2026-11-18T00:00:00.000Z');
  `);
  seed.close();

  await assert.rejects(openHostSchedulerDatabase(dbPath), /unsupported legacy evidence schema 999/i);
  const snapshot = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(snapshot.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all(), [
      'schema_version',
    ]);
  } finally {
    snapshot.close();
  }
});

test('a current marker does not hide an incomplete shared layout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-incomplete-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const seed = new Database(dbPath);
  seed.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  seed.prepare('INSERT INTO schema_version VALUES (?, ?)').run(CURRENT_SCHEMA_VERSION, '2026-11-18T00:00:00.000Z');
  seed.close();

  await assert.rejects(openHostSchedulerDatabase(dbPath), /no such table: evidence_docs/);
});

test('starts and preserves an additive schema 88 evidence database and its authored matter history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-schema88-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'evidence.sqlite');
  const data = await prepareLegacyEvidenceDatabase(path);
  data.exec(`ALTER TABLE memory_matter_requests ADD COLUMN later_metadata TEXT;
    INSERT INTO schema_version (version, applied_at) VALUES (88, '2026-12-01');
    INSERT INTO memory_matters (matter_id, owner_user_id, title, description, revision, status, created_at, updated_at,
      description_author_json) VALUES ('old', 'owner', 'Synthetic title', 'Synthetic history', 1, 'active', 1, 1,
      '{"type":"cat","catId":"maine-coon"}');`);
  const before = data.prepare('SELECT * FROM memory_matters').all();
  data.close();
  const scheduler = await openHostSchedulerDatabase(path);
  scheduler.close();
  const evidence = new SqliteEvidenceStore(path);
  await evidence.initialize();
  try {
    assert.equal(evidence.getDb().prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 88);
    assert.deepEqual(evidence.getDb().prepare('SELECT * FROM memory_matters').all(), before);
    assert.ok(
      evidence
        .getDb()
        .prepare("SELECT 1 FROM pragma_table_info('memory_matter_requests') WHERE name = 'later_metadata'")
        .get(),
    );
  } finally {
    evidence.close();
  }
});

test('legacy preparation backs up the original schema and records before migrating', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-legacy-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const seed = new Database(dbPath);
  seed.exec(SCHEMA_V1);
  for (const trigger of FTS_TRIGGER_STATEMENTS) seed.exec(trigger);
  seed.exec(`
    INSERT INTO schema_version VALUES (1, '2026-11-18T00:00:00.000Z');
    INSERT INTO evidence_docs (anchor, kind, status, title, updated_at)
    VALUES ('test:legacy', 'lesson', 'active', 'Legacy record', '2026-11-18T00:00:00.000Z');
  `);
  seed.close();

  const db = await prepareLegacyEvidenceDatabase(dbPath);
  try {
    assert.equal(db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), CURRENT_SCHEMA_VERSION);
    assert.equal(
      db.prepare('SELECT title FROM evidence_docs WHERE anchor = ?').pluck().get('test:legacy'),
      'Legacy record',
    );
    recordRun(new RunLedger(db), 'after-legacy-migration');
  } finally {
    db.close();
  }

  const backupDirs = (await readdir(dir)).filter((entry) => entry.startsWith('.legacy-evidence-backup-'));
  assert.equal(backupDirs.length, 1);
  const backup = new Database(join(dir, backupDirs[0], 'evidence.sqlite'), { readonly: true, fileMustExist: true });
  try {
    assert.equal(backup.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 1);
    assert.equal(
      backup.prepare('SELECT title FROM evidence_docs WHERE anchor = ?').pluck().get('test:legacy'),
      'Legacy record',
    );
  } finally {
    backup.close();
  }
});

test('a failed legacy migration can resume without replacing the original backup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-legacy-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'evidence.sqlite');
  const seed = await prepareLegacyEvidenceDatabase(dbPath);
  try {
    recordRun(new RunLedger(seed), 'before-failed-migration');
    seed.exec(`
      INSERT INTO evidence_docs (anchor, kind, status, title, updated_at)
        VALUES ('test:migration-retry', 'lesson', 'active', 'Durable legacy evidence', '2026-11-18T00:00:00.000Z');
      DELETE FROM schema_version WHERE version > 68;
      ALTER TABLE dynamic_task_defs DROP COLUMN tool_execution_policy_json;
      CREATE TRIGGER abort_v70 BEFORE INSERT ON schema_version WHEN NEW.version = 70 BEGIN
        SELECT RAISE(ABORT, 'injected V70 migration failure');
      END;
    `);
  } finally {
    seed.close();
  }

  await assert.rejects(openHostSchedulerDatabase(dbPath), /injected V70 migration failure/);
  const [originalBackup] = await readdir(dir).then((entries) =>
    entries.filter((entry) => entry.startsWith('.legacy-evidence-backup-')),
  );
  assert.ok(originalBackup);
  const interrupted = new Database(dbPath, { fileMustExist: true });
  try {
    assert.equal(interrupted.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 69);
    assert.throws(
      () => interrupted.prepare('SELECT tool_execution_policy_json FROM dynamic_task_defs'),
      /no such column/,
    );
    interrupted.exec('DROP TRIGGER abort_v70');
  } finally {
    interrupted.close();
  }

  const recovered = await prepareLegacyEvidenceDatabase(dbPath);
  const backup = new Database(join(dir, originalBackup, 'evidence.sqlite'), { readonly: true, fileMustExist: true });
  try {
    assert.equal(recovered.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), CURRENT_SCHEMA_VERSION);
    assert.equal(backup.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 68);
    for (const db of [recovered, backup]) {
      assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
      assert.equal(new RunLedger(db).stats('ordinary-task').total, 1);
      assert.equal(
        db.prepare('SELECT title FROM evidence_docs WHERE anchor = ?').pluck().get('test:migration-retry'),
        'Durable legacy evidence',
      );
    }
    recordRun(new RunLedger(recovered), 'after-retry');
    assert.equal(new RunLedger(recovered).stats('ordinary-task').total, 2);
  } finally {
    backup.close();
    recovered.close();
  }
});

test('a deployment without a selected plugin publishes vectors through the embedded writer', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'host-embedded-vectors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jobs = new Set();
  const diagnostics = channel('cat-cafe.memory-process');
  const record = ({ kind }) => jobs.add(kind);
  diagnostics.subscribe(record);
  t.after(() => diagnostics.unsubscribe(record));
  const provider = new MemoryPluginHost();
  const writer = createVectorIndexWriter(provider, 'owner', () => store);
  const store = new SqliteEvidenceStore(join(dir, 'evidence.sqlite'), undefined, { vectorWriter: writer });
  await store.initialize();
  try {
    const model = { modelId: 'test-model', modelRev: 'test-rev', dim: 4, generationId: 'g0' };
    const db = store.getDb();
    assert.equal(await writer.maintain({ kind: 'initialize-active', model }, () => true), true);
    db.exec(`INSERT INTO evidence_docs(anchor, kind, status, title, summary, source_hash, updated_at)
      VALUES ('fixture:vector', 'doc', 'active', 'New local document', 'Text', 'first', '2026-12-01')`);
    const { text: _text, ...stale } = captureVectorSource(db, 'documents', 'fixture:vector');
    db.exec("UPDATE evidence_docs SET summary='Revised', source_hash='second' WHERE anchor='fixture:vector'");
    const { text: _updated, ...current } = captureVectorSource(db, 'documents', 'fixture:vector');
    const write = (stamp) => writer.commit({ model, vectors: [{ ...stamp, vector: [1, 0, 0, 0] }] }, () => true);
    assert.deepEqual(await write(stale), [false]);
    assert.deepEqual(await write(current), [true]);
    assert.equal(db.prepare('SELECT revision_hash FROM document_vector_sources').pluck().get(), current.revisionHash);
    const deadline = new AbortController();
    const timeout = delay(7000, 'deadlocked', { signal: deadline.signal });
    try {
      const recover = inspectCohortRecovery([store], model, false, () => true, false);
      assert.equal(await Promise.race([recover, timeout]), 'ready');
      const bind = prepareLifecycleBindings(
        [store],
        model,
        initializeVectorBackend,
        () => true,
        () => [store],
        false,
      );
      assert.ok((await Promise.race([bind, timeout]))?.has(store));
      assert.ok(jobs.has('vector-generation-reconcile'));
      assert.ok(jobs.has('vector-repack'));
    } finally {
      deadline.abort();
    }
  } finally {
    store.close();
  }
});
