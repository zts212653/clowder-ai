import { mkdir, mkdtemp } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
    } else if (typeof version !== 'number' || version < 1 || version > CURRENT_SCHEMA_VERSION) {
      throw new Error(`Unsupported legacy evidence schema ${String(version)}`);
    }

    if (version != null && version < CURRENT_SCHEMA_VERSION && dbPath !== ':memory:') {
      const backupDir = await mkdtemp(join(dirname(dbPath), '.legacy-evidence-backup-'));
      await db.backup(join(backupDir, basename(dbPath)));
    }
    db.exec(PRAGMA_SETUP);
    if (version !== CURRENT_SCHEMA_VERSION) {
      // The historical migration may execute existing evidence triggers. Install the
      // connection-local trigger functions before running the legacy bridge.
      prepareGenerationInvalidationConnection(db);
      applyMigrations(db);
    }
    // Verify the shared layout before either owner opens a production connection.
    db.prepare('SELECT anchor, kind, source_path FROM evidence_docs LIMIT 0');
    db.prepare('SELECT id, task_id, subject_key, outcome FROM task_run_ledger LIMIT 0');
    db.prepare('SELECT task_id, total, delivered, failed, skipped FROM task_run_stats LIMIT 0');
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
];

/** Import Host-owned state once, before any scheduler or plugin writes can run. */
export async function openHostSchedulerDatabase(evidencePath: string): Promise<Database.Database> {
  const evidence = await prepareLegacyEvidenceDatabase(evidencePath);
  if (evidencePath === ':memory:') return evidence;
  evidence.close();

  const db = new Database(`${evidencePath}.scheduler.sqlite`);
  try {
    db.exec(PRAGMA_SETUP);
    db.exec('CREATE TABLE IF NOT EXISTS host_scheduler_layout (id INTEGER PRIMARY KEY CHECK (id = 1))');
    if (db.prepare('SELECT 1 FROM host_scheduler_layout WHERE id = 1').get()) return db;

    const legacy = new Database(evidencePath, { readonly: true, fileMustExist: true });
    try {
      legacy.transaction(() => {
        db.transaction(() => {
          if (db.prepare('SELECT 1 FROM host_scheduler_layout WHERE id = 1').get()) return;
          const placeholders = schedulerTables.map(() => '?').join(', ');
          const objects = legacy
            .prepare(`SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN (${placeholders}) AND sql IS NOT NULL`)
            .all(...schedulerTables) as { type: string; name: string; sql: string }[];
          for (const { name, sql } of objects.filter(({ type }) => type === 'table')) {
            db.exec(sql);
            // All names come from the fixed Host-owned table list above.
            const source = legacy.prepare(`SELECT * FROM "${name}"`).raw().safeIntegers();
            const values = source.columns().map(() => '?').join(', ');
            const insert = db.prepare(`INSERT INTO "${name}" VALUES (${values})`);
            for (const row of source.iterate()) insert.run(...(row as unknown[]));
          }
          // Preserve run IDs when the newest rows of the legacy ledger were removed.
          db.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${placeholders})`).run(...schedulerTables);
          const sequences = legacy.prepare(`SELECT name, seq FROM sqlite_sequence WHERE name IN (${placeholders})`)
            .raw().safeIntegers();
          const insertSequence = db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
          for (const row of sequences.iterate(...schedulerTables)) insertSequence.run(...(row as unknown[]));
          for (const { sql } of objects.filter(({ type }) => type !== 'table')) db.exec(sql);
          db.exec('INSERT INTO host_scheduler_layout VALUES (1)');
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
