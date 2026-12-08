import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { MemoryEventOutbox } from '../../dist/domains/memory/memory-event-outbox.js';
import {
  openHostSchedulerDatabase,
  prepareLegacyEvidenceDatabase,
  restoreLegacySchedulerDatabase,
} from '../../dist/infrastructure/scheduler/host-scheduler-database.js';
import { RunLedger } from '../../dist/infrastructure/scheduler/RunLedger.js';

function record(db, subject) {
  new RunLedger(db).record({
    task_id: 'test-task',
    subject_key: subject,
    outcome: 'RUN_DELIVERED',
    signal_summary: null,
    duration_ms: 1,
    started_at: '2026-12-01T00:00:00.000Z',
    assigned_cat_id: null,
  });
}

function subjects(path) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    return new RunLedger(db).query('test-task', 10).map((row) => row.subject_key);
  } finally {
    db.close();
  }
}

test('an early split can restore with a verified legacy snapshot and preserve both original copies', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'scheduler-legacy-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const evidencePath = join(dir, 'evidence.sqlite');
  const schedulerPath = `${evidencePath}.scheduler.sqlite`;
  const baselinePath = join(dir, 'pre-split.sqlite');
  const evidence = await prepareLegacyEvidenceDatabase(evidencePath);
  try {
    record(evidence, 'before-split');
    new MemoryEventOutbox(evidence, assert.fail);
    evidence.prepare("INSERT INTO memory_event_outbox(id, payload) VALUES ('pending', '{}')").run();
    await evidence.backup(baselinePath);
  } finally {
    evidence.close();
  }
  const firstCandidate = await openHostSchedulerDatabase(evidencePath);
  try {
    record(firstCandidate, 'after-split');
    firstCandidate.exec('ALTER TABLE host_scheduler_layout DROP COLUMN legacy_fingerprint');
    firstCandidate.exec('ALTER TABLE host_scheduler_layout DROP COLUMN transfer_id');
    firstCandidate.exec('DROP TABLE memory_event_outbox');
  } finally {
    firstCandidate.close();
  }

  await assert.rejects(openHostSchedulerDatabase(evidencePath), /no verified baseline/);
  assert.throws(() => restoreLegacySchedulerDatabase(evidencePath), /no verified baseline/);

  const script = fileURLToPath(new URL('../../dist/scripts/scheduler/restore-legacy-scheduler.js', import.meta.url));
  const restore = (baseline) =>
    spawnSync(
      process.execPath,
      [script, '--evidence', evidencePath, '--confirm-stopped-host', '--legacy-baseline', baseline],
      { encoding: 'utf8' },
    );
  const self = restore(evidencePath);
  assert.notEqual(self.status, 0);
  assert.match(self.stderr, /distinct pre-split snapshot/);

  const legacy = new Database(evidencePath, { fileMustExist: true });
  record(legacy, 'after-rollback');
  const diverged = restore(baselinePath);
  assert.notEqual(diverged.status, 0);
  assert.match(diverged.stderr, /legacy scheduler has changed since the supplied snapshot/i);
  assert.deepEqual(subjects(evidencePath), ['after-rollback', 'before-split']);
  assert.deepEqual(subjects(schedulerPath), ['after-split', 'before-split']);
  const postSplitCopy = join(dir, 'post-split-copy.sqlite');
  await legacy.backup(postSplitCopy);
  const unverified = restore(postSplitCopy);
  assert.notEqual(unverified.status, 0, 'a fresh copy of the diverged evidence database must be rejected');
  assert.match(unverified.stderr, /snapshot scheduler contents are not a subset of the sidecar/i);
  assert.deepEqual(subjects(evidencePath), ['after-rollback', 'before-split']);
  assert.deepEqual(subjects(schedulerPath), ['after-split', 'before-split']);
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith('.scheduler-recovery-backup-')));
  legacy.prepare("DELETE FROM task_run_ledger WHERE subject_key = 'after-rollback'").run();
  legacy.exec("UPDATE sqlite_sequence SET seq = 1 WHERE name = 'task_run_ledger'");
  legacy.close();

  const recovered = restore(baselinePath);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stdout, /Scheduler history restored/);
  const repeated = restore(baselinePath);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /Scheduler history already restored/);
  assert.deepEqual(subjects(evidencePath), ['after-split', 'before-split']);
  const [backup] = (await readdir(dir)).filter((name) => name.startsWith('.scheduler-recovery-backup-'));
  assert.ok(backup);
  assert.deepEqual(subjects(join(dir, backup, 'evidence.sqlite')), ['before-split']);
  const backedUpSidecar = join(dir, backup, 'evidence.sqlite.scheduler.sqlite');
  assert.deepEqual(subjects(backedUpSidecar), ['after-split', 'before-split']);

  // Re-create an interruption after the evidence committed its receipt but before sidecar cleanup.
  const interrupted = new Database(backedUpSidecar, { readonly: true, fileMustExist: true });
  try {
    await interrupted.backup(schedulerPath);
  } finally {
    interrupted.close();
  }
  const subsequentLegacy = new Database(evidencePath, { fileMustExist: true });
  try {
    record(subsequentLegacy, 'after-restore');
  } finally {
    subsequentLegacy.close();
  }
  const resumed = restore(baselinePath);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(subjects(evidencePath), ['after-restore', 'after-split', 'before-split']);

  const upgraded = await openHostSchedulerDatabase(evidencePath);
  try {
    assert.equal(upgraded.prepare("SELECT payload FROM memory_event_outbox WHERE id = 'pending'").pluck().get(), '{}');
  } finally {
    upgraded.close();
  }
  assert.deepEqual(subjects(schedulerPath), ['after-restore', 'after-split', 'before-split']);
});
