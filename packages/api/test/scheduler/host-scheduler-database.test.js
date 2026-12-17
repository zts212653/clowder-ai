import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { openHostSchedulerDatabase } from '../../dist/infrastructure/scheduler/host-scheduler-database.js';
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

async function prepareCase(t) {
  const dir = await mkdtemp(join(tmpdir(), 'host-scheduler-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'evidence.sqlite');
}

test('adopts an old scheduler once, keeps legacy bytes intact, and preserves its next run ID', async (t) => {
  const evidencePath = await prepareCase(t);
  const legacy = new Database(evidencePath);
  legacy.exec(`
    CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
    INSERT INTO schema_version VALUES (5);
    CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY);
    INSERT INTO evidence_docs VALUES ('kept');
    CREATE TABLE task_run_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, subject_key TEXT NOT NULL,
      outcome TEXT NOT NULL, signal_summary TEXT, duration_ms INTEGER NOT NULL, started_at TEXT NOT NULL
    );
    INSERT INTO task_run_ledger VALUES
      (4, 'ordinary-task', 'legacy', 'RUN_DELIVERED', NULL, 1, '2026-11-18T00:00:00.000Z');
    UPDATE sqlite_sequence SET seq = 11 WHERE name = 'task_run_ledger';
  `);
  legacy.close();
  const before = await readFile(evidencePath);

  const scheduler = await openHostSchedulerDatabase(evidencePath);
  try {
    assert.notEqual(scheduler.name, evidencePath);
    assert.equal(scheduler.prepare("SELECT name FROM sqlite_schema WHERE name = 'evidence_docs'").get(), undefined);
    const ledger = new RunLedger(scheduler);
    assert.equal(ledger.stats('ordinary-task').total, 1);
    recordRun(ledger, 'current');
    assert.equal(scheduler.prepare('SELECT max(id) FROM task_run_ledger').pluck().get(), 12);
    assert.equal(ledger.stats('ordinary-task').total, 2);
  } finally {
    scheduler.close();
  }

  assert.deepEqual(await readFile(evidencePath), before);
  const reopened = await openHostSchedulerDatabase(evidencePath);
  try {
    assert.deepEqual(
      new RunLedger(reopened).query('ordinary-task', 5).map((row) => row.subject_key),
      ['current', 'legacy'],
    );
  } finally {
    reopened.close();
  }
});

test('initializes a fresh standalone scheduler without creating the legacy evidence file', async (t) => {
  const evidencePath = await prepareCase(t);
  const scheduler = await openHostSchedulerDatabase(evidencePath);
  try {
    await assert.rejects(readFile(evidencePath), { code: 'ENOENT' });
    recordRun(new RunLedger(scheduler), 'first');
    assert.equal(new RunLedger(scheduler).stats('ordinary-task').delivered, 1);
    assert.equal(scheduler.prepare('SELECT enabled FROM scheduler_global_control').pluck().get(), 1);
  } finally {
    scheduler.close();
  }
});

test('inherits formerly unsplit tables from an early layout without replacing its active scheduler rows', async (t) => {
  const evidencePath = await prepareCase(t);
  const early = await openHostSchedulerDatabase(evidencePath);
  try {
    recordRun(new RunLedger(early), 'after-early-split');
    early.pragma('user_version = 0');
    early.exec('ALTER TABLE host_scheduler_layout DROP COLUMN legacy_fingerprint');
  } finally {
    early.close();
  }
  const legacy = new Database(evidencePath);
  legacy.exec(`
    CREATE TABLE task_run_ledger (id INTEGER PRIMARY KEY, subject_key TEXT NOT NULL);
    INSERT INTO task_run_ledger VALUES (1, 'already-split');
    CREATE TABLE memory_event_outbox (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, attempted_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO memory_event_outbox VALUES ('pending-old', '{"kind":"fixture"}', 3);
  `);
  legacy.close();
  const before = await readFile(evidencePath);

  const scheduler = await openHostSchedulerDatabase(evidencePath);
  try {
    assert.deepEqual(scheduler.prepare('SELECT * FROM memory_event_outbox').get(), {
      id: 'pending-old',
      payload: '{"kind":"fixture"}',
      attempted_at: 3,
    });
    assert.deepEqual(
      new RunLedger(scheduler).query('ordinary-task', 5).map((row) => row.subject_key),
      ['after-early-split'],
    );
  } finally {
    scheduler.close();
  }
  assert.deepEqual(await readFile(evidencePath), before);
});

test('a held legacy evidence write lock cannot block recording in an initialized scheduler', async (t) => {
  const evidencePath = await prepareCase(t);
  const evidence = new Database(evidencePath);
  evidence.exec('PRAGMA journal_mode = WAL; CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY)');
  evidence.close();
  const scheduler = await openHostSchedulerDatabase(evidencePath);
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const Database = require(workerData.binding);
     const db = new Database(workerData.evidencePath);
     db.exec('BEGIN IMMEDIATE');
     parentPort.postMessage('locked');
     parentPort.once('message', () => {
       db.exec('ROLLBACK');
       db.close();
     });`,
    { eval: true, workerData: { evidencePath, binding: fileURLToPath(import.meta.resolve('better-sqlite3')) } },
  );
  const exited = once(worker, 'exit');
  try {
    await once(worker, 'message');
    recordRun(new RunLedger(scheduler), 'during-evidence-rebuild');
    assert.equal(new RunLedger(scheduler).stats('ordinary-task').total, 1);
  } finally {
    worker.postMessage('release');
    await exited;
    scheduler.close();
  }
});
