import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { assertMemoryEvidenceLayout } from '@clowder-ai/plugin-memory-contract/evidence-layout';
import Database from 'better-sqlite3';
import { applyMigrations, CURRENT_SCHEMA_VERSION, PRAGMA_SETUP } from '../../domains/memory/schema.js';
import { prepareGenerationInvalidationConnection } from '../../domains/memory/vector-generation-invalidation.js';

/** Prepare historical evidence before the Host and the plugin open it. */
export async function prepareLegacyEvidenceDatabase(dbPath: string): Promise<Database.Database> {
  if (dbPath !== ':memory:') await mkdir(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    const schemaExists = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_version'")
      .get();
    const version = schemaExists ? db.prepare('SELECT MAX(version) FROM schema_version').pluck().get() : null;
    if (version == null) {
      const existingData = db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT IN ('schema_version', 'sqlite_sequence') LIMIT 1",
        )
        .get();
      if (existingData) throw new Error('Unsupported unversioned legacy evidence database');
    } else if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new Error(`Unsupported legacy evidence schema ${String(version)}`);
    }
    if (version != null && version >= CURRENT_SCHEMA_VERSION) assertMemoryEvidenceLayout(db, 'host');

    if (version != null && version < CURRENT_SCHEMA_VERSION && dbPath !== ':memory:') {
      const backupDir = await mkdtemp(join(dirname(dbPath), '.legacy-evidence-backup-'));
      await db.backup(join(backupDir, basename(dbPath)));
    }
    db.exec(PRAGMA_SETUP);
    if (version == null || version < CURRENT_SCHEMA_VERSION) {
      // The historical migration may execute existing evidence triggers. Install the
      // connection-local trigger functions before running the legacy bridge.
      prepareGenerationInvalidationConnection(db);
      applyMigrations(db);
      assertMemoryEvidenceLayout(db, 'host');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const schedulerTables = [
  'task_run_ledger',
  'task_run_stats',
  'dynamic_task_defs',
  'scheduler_global_control',
  'scheduler_task_overrides',
  'scheduler_emissions',
  'pack_template_defs',
  'schedule_mutation_proposals',
  'schedule_mutation_audit',
  'approval_decision_receipt_outbox_v1',
  'f310_custody_cohorts',
  'f310_custody_cohort_snapshots',
  'memory_event_outbox',
];

/** Import Host-owned state once, before any scheduler or plugin writes can run. */
export async function openHostSchedulerDatabase(evidencePath: string): Promise<Database.Database> {
  const evidence = await prepareLegacyEvidenceDatabase(evidencePath);
  if (evidencePath === ':memory:') return evidence;
  evidence.close();

  const db = new Database(`${evidencePath}.scheduler.sqlite`);
  try {
    db.exec(PRAGMA_SETUP);
    db.exec(
      'CREATE TABLE IF NOT EXISTS host_scheduler_layout (id INTEGER PRIMARY KEY CHECK (id = 1), transfer_id TEXT NOT NULL)',
    );
    ensureSchedulerTransferId(db);
    if (db.prepare('SELECT 1 FROM host_scheduler_layout WHERE id = 1').get()) return db;

    const legacy = new Database(evidencePath, { readonly: true, fileMustExist: true });
    try {
      legacy.transaction(() => {
        db.transaction(() => {
          if (db.prepare('SELECT 1 FROM host_scheduler_layout WHERE id = 1').get()) return;
          copySchedulerTables(legacy, db);
          db.prepare('INSERT INTO host_scheduler_layout VALUES (1, ?)').run(randomUUID());
        }).immediate();
      })();
    } finally {
      legacy.close();
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function ensureSchedulerTransferId(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM pragma_table_info('host_scheduler_layout') WHERE name = 'transfer_id'").get()) return;
  db.transaction(() => {
    db.exec('ALTER TABLE host_scheduler_layout ADD COLUMN transfer_id TEXT');
    db.prepare('UPDATE host_scheduler_layout SET transfer_id = ? WHERE id = 1').run(randomUUID());
  }).immediate();
}

function copySchedulerTables(source: Database.Database, target: Database.Database): void {
  const placeholders = schedulerTables.map(() => '?').join(', ');
  const objects = source
    .prepare(`SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN (${placeholders}) AND sql IS NOT NULL`)
    .all(...schedulerTables) as { type: string; name: string; sql: string }[];
  for (const { name, sql } of objects.filter(({ type }) => type === 'table')) {
    target.exec(sql);
    // All names come from the fixed Host-owned table list.
    const rows = source.prepare(`SELECT * FROM "${name}"`).raw().safeIntegers();
    const values = rows
      .columns()
      .map(() => '?')
      .join(', ');
    const insert = target.prepare(`INSERT INTO "${name}" VALUES (${values})`);
    for (const row of rows.iterate()) insert.run(...(row as unknown[]));
  }
  // Preserve run IDs when the newest rows of the legacy ledger were removed.
  target.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${placeholders})`).run(...schedulerTables);
  const sequences = source
    .prepare(`SELECT name, seq FROM sqlite_sequence WHERE name IN (${placeholders})`)
    .raw()
    .safeIntegers();
  const insertSequence = target.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
  for (const row of sequences.iterate(...schedulerTables)) insertSequence.run(...(row as unknown[]));
  for (const { sql } of objects.filter(({ type }) => type !== 'table')) target.exec(sql);
}

/** Requires a stopped Host. Restore scheduling state before starting a pre-split Host. */
export function restoreLegacySchedulerDatabase(evidencePath: string): boolean {
  const scheduler = new Database(`${evidencePath}.scheduler.sqlite`, { fileMustExist: true });
  try {
    ensureSchedulerTransferId(scheduler);
    return scheduler
      .transaction(() => {
        const transfer = scheduler.prepare('SELECT transfer_id FROM host_scheduler_layout WHERE id = 1').pluck().get();
        if (typeof transfer !== 'string') return false;
        const evidence = new Database(evidencePath, { fileMustExist: true });
        try {
          // Replace only the independent scheduler tables. Evidence facts and the schema version stay intact.
          evidence.pragma('foreign_keys = OFF');
          evidence
            .transaction(() => {
              evidence.exec('CREATE TABLE IF NOT EXISTS host_scheduler_restores (transfer_id TEXT PRIMARY KEY)');
              if (evidence.prepare('SELECT 1 FROM host_scheduler_restores WHERE transfer_id = ?').get(transfer)) return;
              for (const table of schedulerTables) evidence.exec(`DROP TABLE IF EXISTS "${table}"`);
              copySchedulerTables(scheduler, evidence);
              evidence.prepare('INSERT INTO host_scheduler_restores VALUES (?)').run(transfer);
            })
            .immediate();
        } finally {
          evidence.close();
        }
        for (const table of schedulerTables) scheduler.exec(`DROP TABLE IF EXISTS "${table}"`);
        scheduler.exec('DELETE FROM host_scheduler_layout');
        return true;
      })
      .immediate();
  } finally {
    scheduler.close();
  }
}
