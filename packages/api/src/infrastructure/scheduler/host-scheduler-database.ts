import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { assertMemoryEvidenceLayout } from '@clowder-ai/plugin-memory-contract/evidence-layout';
import Database from 'better-sqlite3';
import { applyMigrations, CURRENT_SCHEMA_VERSION, PRAGMA_SETUP } from '../../domains/memory/schema.js';
import { prepareGenerationInvalidationConnection } from '../../domains/memory/vector-generation-invalidation.js';

/**
 * V88 legacy databases stored the matter description author and its role in separate columns.
 * The canonical V84 layout keeps the complete author object in `description_author_json`. The Host
 * owns legacy migration, so normalize any pre-existing `description_author_role` into that JSON
 * before either side opens the database, then drop the legacy column. The copy is lossless when the
 * JSON field is empty; a mismatch is a true conflict and must be visible rather than overwritten.
 */
function normalizeMatterAuthorRoles(db: Database.Database): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('memory_matters') WHERE name = 'description_author_role'").get()) return;
  if (!db.prepare("SELECT 1 FROM pragma_table_info('memory_matters') WHERE name = 'description_author_json'").get()) return;
  // json_patch merges: every pre-existing key in description_author_json survives, with legacyRole
  // added beside it. json_patch with a NULL base yields NULL, so rows without an author object are
  // seeded first; rows that already carry legacyRole keep their original annotation untouched.
  db.exec(`
    UPDATE memory_matters
    SET description_author_json = json_patch(
      COALESCE(description_author_json, json_object('kind', 'agent', 'catId', 'unknown')),
      json_object('legacyRole', description_author_role)
    )
    WHERE description_author_role IS NOT NULL
      AND (description_author_json IS NULL OR json_extract(description_author_json, '$.legacyRole') IS NULL);
  `);
  db.exec("ALTER TABLE memory_matters DROP COLUMN description_author_role");
}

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
    if (version != null && version >= CURRENT_SCHEMA_VERSION) normalizeMatterAuthorRoles(db);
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
      'CREATE TABLE IF NOT EXISTS host_scheduler_layout (id INTEGER PRIMARY KEY CHECK (id = 1), transfer_id TEXT NOT NULL, legacy_fingerprint TEXT)',
    );
    ensureSchedulerTransferId(db);
    const legacy = new Database(evidencePath, { readonly: true, fileMustExist: true });
    try {
      legacy.transaction(() => {
        db.transaction(() => {
          const layout = db.prepare('SELECT transfer_id, legacy_fingerprint FROM host_scheduler_layout WHERE id = 1').get() as
            | { transfer_id: string; legacy_fingerprint: string | null }
            | undefined;
          if (layout) {
            assertSchedulerBaseline(legacy, db, layout.legacy_fingerprint);
            return;
          }
          const fingerprint = schedulerFingerprint(legacy);
          copySchedulerTables(legacy, db);
          db.prepare('INSERT INTO host_scheduler_layout VALUES (1, ?, ?)').run(randomUUID(), fingerprint);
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
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('host_scheduler_layout')").pluck().all());
  db.transaction(() => {
    if (!columns.has('transfer_id')) {
      db.exec('ALTER TABLE host_scheduler_layout ADD COLUMN transfer_id TEXT');
      db.prepare('UPDATE host_scheduler_layout SET transfer_id = ? WHERE id = 1').run(randomUUID());
    }
    if (!columns.has('legacy_fingerprint')) db.exec('ALTER TABLE host_scheduler_layout ADD COLUMN legacy_fingerprint TEXT');
  }).immediate();
}

function schedulerFingerprint(db: Database.Database): string {
  const hash = createHash('sha256');
  const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type = 'table'");
  for (const table of schedulerTables) {
    hash.update(table).update('\n');
    if (!hasTable.get(table)) continue;
    const stmt = db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).raw().safeIntegers();
    hash.update(JSON.stringify(stmt.columns().map(({ name }) => name))).update('\n');
    for (const row of stmt.iterate()) {
      hash.update(JSON.stringify(row, (_key, value) => typeof value === 'bigint' ? { integer: value.toString() } : value))
        .update('\n');
    }
    const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').safeIntegers().pluck().get(table);
    hash.update(String(sequence)).update('\n');
  }
  return hash.digest('hex');
}

function assertSchedulerBaseline(
  legacy: Database.Database, scheduler: Database.Database, expected: string | null,
): void {
  const actual = schedulerFingerprint(legacy);
  // An older sidecar can establish a baseline only if both copies still agree.
  if (actual !== (expected ?? schedulerFingerprint(scheduler))) {
    throw new Error('Scheduler copies diverged or have no verified baseline. Preserve both databases and reconcile before starting or rolling back the Host.');
  }
  if (expected === null)
    scheduler.prepare('UPDATE host_scheduler_layout SET legacy_fingerprint = ? WHERE id = 1').run(actual);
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
        const layout = scheduler.prepare('SELECT transfer_id, legacy_fingerprint FROM host_scheduler_layout WHERE id = 1').get() as
          | { transfer_id: string; legacy_fingerprint: string | null }
          | undefined;
        if (!layout) return false;
        const evidence = new Database(evidencePath, { fileMustExist: true });
        try {
          // Replace only the independent scheduler tables. Evidence facts and the schema version stay intact.
          evidence.pragma('foreign_keys = OFF');
          evidence
            .transaction(() => {
              evidence.exec('CREATE TABLE IF NOT EXISTS host_scheduler_restores (transfer_id TEXT PRIMARY KEY)');
              if (evidence.prepare('SELECT 1 FROM host_scheduler_restores WHERE transfer_id = ?').get(layout.transfer_id)) return;
              assertSchedulerBaseline(evidence, scheduler, layout.legacy_fingerprint);
              for (const table of schedulerTables) evidence.exec(`DROP TABLE IF EXISTS "${table}"`);
              copySchedulerTables(scheduler, evidence);
              evidence.prepare('INSERT INTO host_scheduler_restores VALUES (?)').run(layout.transfer_id);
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
