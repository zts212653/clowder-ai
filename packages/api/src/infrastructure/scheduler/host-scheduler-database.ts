import { randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { initializeHostSchedulerSchema } from './schema/host-scheduler-schema.js';

const SCHEDULER_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 67108864;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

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

/** Adopt the pre-split scheduler snapshot once, without opening evidence for writes. */
export async function openHostSchedulerDatabase(evidencePath: string): Promise<Database.Database> {
  const inMemory = evidencePath === ':memory:';
  if (!inMemory) await mkdir(dirname(evidencePath), { recursive: true });
  const db = new Database(inMemory ? ':memory:' : `${evidencePath}.scheduler.sqlite`);
  try {
    db.exec(SCHEDULER_PRAGMAS);
    db.exec(`CREATE TABLE IF NOT EXISTS host_scheduler_layout (
      id INTEGER PRIMARY KEY CHECK (id = 1), transfer_id TEXT NOT NULL, legacy_fingerprint TEXT
    )`);
    const migrated = () => db.prepare('SELECT 1 FROM host_scheduler_layout WHERE id = 1').get();
    const legacyTables = () => {
      if (!migrated()) return schedulerTables;
      if (db.pragma('user_version', { simple: true }) !== 0) return [];
      const hasFingerprint = db
        .prepare("SELECT 1 FROM pragma_table_info('host_scheduler_layout') WHERE name = 'legacy_fingerprint'")
        .get();
      if (
        hasFingerprint &&
        db.prepare('SELECT legacy_fingerprint FROM host_scheduler_layout WHERE id = 1').pluck().get()
      ) {
        return [];
      }
      // Earliest sidecars sometimes left tables in evidence. Never replace a table already owned by the sidecar.
      const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
      return schedulerTables.filter((table) => !hasTable.get(table));
    };
    const legacyExists =
      !inMemory &&
      legacyTables().length > 0 &&
      (await stat(evidencePath).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      ));
    db.transaction(() => {
      const tables = legacyExists ? legacyTables() : [];
      if (tables.length) {
        const legacy = new Database(evidencePath, { readonly: true, fileMustExist: true });
        try {
          legacy.transaction(() => copySchedulerTables(legacy, db, tables))();
        } finally {
          legacy.close();
        }
      }
      if (!migrated()) {
        const transferColumn = db
          .prepare("SELECT 1 FROM pragma_table_info('host_scheduler_layout') WHERE name = 'transfer_id'")
          .get();
        if (transferColumn)
          db.prepare('INSERT INTO host_scheduler_layout (id, transfer_id) VALUES (1, ?)').run(randomUUID());
        else db.exec('INSERT INTO host_scheduler_layout (id) VALUES (1)');
      }
      initializeHostSchedulerSchema(db);
    }).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function copySchedulerTables(source: Database.Database, target: Database.Database, tables: string[]): void {
  const placeholders = tables.map(() => '?').join(', ');
  const objects = source
    .prepare(`SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN (${placeholders}) AND sql IS NOT NULL`)
    .all(...tables) as { type: string; name: string; sql: string }[];
  for (const { name, sql } of objects.filter(({ type }) => type === 'table')) {
    target.exec(sql);
    const rows = source.prepare(`SELECT * FROM "${name}"`).raw().safeIntegers();
    const values = rows
      .columns()
      .map(() => '?')
      .join(', ');
    const insert = target.prepare(`INSERT INTO "${name}" VALUES (${values})`);
    for (const row of rows.iterate()) insert.run(...(row as unknown[]));
  }
  const hasSequence = (db: Database.Database) =>
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'").get();
  if (hasSequence(source) && hasSequence(target)) {
    // Preserve identifiers even where the newest retained runs were deleted before the split.
    target.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${placeholders})`).run(...tables);
    const sequences = source
      .prepare(`SELECT name, seq FROM sqlite_sequence WHERE name IN (${placeholders})`)
      .raw()
      .safeIntegers();
    const insert = target.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
    for (const row of sequences.iterate(...tables)) insert.run(...(row as unknown[]));
  }
  for (const { sql } of objects.filter(({ type }) => type !== 'table')) target.exec(sql);
}
