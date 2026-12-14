import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { DynamicTaskStore } from '../../dist/infrastructure/scheduler/DynamicTaskStore.js';
import { openHostSchedulerDatabase } from '../../dist/infrastructure/scheduler/host-scheduler-database.js';
import { migrateSchedulerFixture, rejectSchemaCommit } from '../helpers/scheduler-migration-fixture.js';

test('V51 survives restart, rolls back atomically on failure, and leaves canonical task bytes unchanged', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'managed-candidates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'fixture.sqlite');
  let db = new Database(path);
  migrateSchedulerFixture(db);
  db.exec('DROP INDEX idx_dynamic_managed_candidates; PRAGMA user_version = 0');
  new DynamicTaskStore(db).insert({
    id: 'live-retired',
    templateId: 'reminder',
    trigger: { type: 'once', fireAt: 1 },
    params: {
      triggerUserId: 'u',
      holdLifecycle: {
        mode: 'wake_when',
        status: 'retired_by_replacement',
        managedCommand: { state: 'command_running' },
      },
    },
    display: { label: 'gate', category: 'system' },
    deliveryThreadId: 't',
    enabled: false,
    createdBy: 'hold-ball:codex-astra',
    createdAt: '2026-10-03',
  });
  const before = db.prepare('SELECT * FROM dynamic_task_defs').all();
  const restoreSchemaCommit = rejectSchemaCommit(db, 'injected failure');
  assert.throws(() => migrateSchedulerFixture(db), /injected failure/);
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE name='idx_dynamic_managed_candidates'").get(),
    undefined,
  );
  assert.equal(db.pragma('user_version', { simple: true }), 0);
  assert.deepEqual(db.prepare('SELECT * FROM dynamic_task_defs').all(), before);
  restoreSchemaCommit();
  db.close();
  db = new Database(path);
  migrateSchedulerFixture(db);
  assert.deepEqual(db.prepare('SELECT * FROM dynamic_task_defs').all(), before);
  assert.equal(new DynamicTaskStore(db).listManagedCommandCandidates()[0]?.id, 'live-retired');
  assert.equal(new DynamicTaskStore(db).getAll().length, 1, 'older read path still accepts the database');
  db.close();
});

test('the sidecar replaces a copied obsolete managed candidate index without rewriting legacy bytes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'managed-candidate-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidencePath = join(root, 'legacy-evidence.sqlite');
  const legacy = new Database(evidencePath);
  const indexSql = (db) =>
    db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'idx_dynamic_managed_candidates'").pluck().get();
  const tasks = (db) => db.prepare('SELECT * FROM dynamic_task_defs ORDER BY id').all();
  migrateSchedulerFixture(legacy);
  legacy.exec(`DROP INDEX idx_dynamic_managed_candidates;
    PRAGMA user_version = 0;
    CREATE INDEX idx_dynamic_managed_candidates ON dynamic_task_defs(created_at DESC)
      WHERE template_id = 'reminder' AND json_extract(params_json, '$.holdLifecycle.managedCommand.state') = 'command_running';`);
  const input = {
    id: 'unacknowledged',
    templateId: 'reminder',
    trigger: { type: 'once', fireAt: 1 },
    params: {
      triggerUserId: 'owner',
      holdLifecycle: {
        mode: 'wake_when',
        status: 'retired_by_replacement',
        managedCommand: { state: 'not_started', admissionFactAppended: false },
      },
    },
    display: { label: 'retained', category: 'system' },
    enabled: false,
    deliveryThreadId: 'thread',
    createdBy: 'hold-ball:codex',
    createdAt: '2026-10-03',
  };
  new DynamicTaskStore(legacy).insert(input);
  assert.doesNotMatch(indexSql(legacy), /not_started/);
  const originalTasks = tasks(legacy);
  legacy.close();
  const originalBytes = readFileSync(evidencePath);
  const scheduler = await openHostSchedulerDatabase(evidencePath);
  try {
    assert.match(indexSql(scheduler), /not_started/);
    assert.match(indexSql(scheduler), /admissionFactAppended/);
    assert.deepEqual(tasks(scheduler), originalTasks);
    assert.equal(new DynamicTaskStore(scheduler).listManagedCommandCandidates()[0]?.id, 'unacknowledged');
  } finally {
    scheduler.close();
  }
  assert.deepEqual(readFileSync(evidencePath), originalBytes);
});
