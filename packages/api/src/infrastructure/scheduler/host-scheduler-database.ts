import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, stat, statfs } from 'node:fs/promises';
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
      await backupDatabases('.legacy-evidence-backup-', db);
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

async function backupDatabases(
  prefix: string,
  first: Database.Database,
  ...others: Database.Database[]
): Promise<void> {
  const directory = dirname(first.name);
  const databases = [first, ...others];
  const required = databases.reduce((bytes, db) => {
    const pages = BigInt(db.pragma('page_count', { simple: true }) as number);
    const pageSize = BigInt(db.pragma('page_size', { simple: true }) as number);
    return bytes + pages * pageSize;
  }, 0n);
  const space = await statfs(directory, { bigint: true });
  const available = space.bavail * space.bsize;
  if (available < required) {
    throw new Error(`SQLite backup in ${directory} needs ${required} bytes, but only ${available} are available.`);
  }
  const backupDir = await mkdtemp(join(directory, prefix));
  const start = performance.now();
  console.info(`Backing up ${databases.length} SQLite database(s) to ${backupDir} (${required} bytes).`);
  for (const db of databases) {
    await db.backup(join(backupDir, basename(db.name)));
  }
  console.info(`SQLite backup completed in ${Math.round(performance.now() - start)} ms at ${backupDir}.`);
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
          const layout = db
            .prepare('SELECT transfer_id, legacy_fingerprint FROM host_scheduler_layout WHERE id = 1')
            .get() as { transfer_id: string; legacy_fingerprint: string | null } | undefined;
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
    if (!columns.has('legacy_fingerprint'))
      db.exec('ALTER TABLE host_scheduler_layout ADD COLUMN legacy_fingerprint TEXT');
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
      hash
        .update(
          JSON.stringify(row, (_key, value) => (typeof value === 'bigint' ? { integer: value.toString() } : value)),
        )
        .update('\n');
    }
    const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').safeIntegers().pluck().get(table);
    hash.update(String(sequence)).update('\n');
  }
  return hash.digest('hex');
}

function isSchedulerSnapshotSubset(snapshot: Database.Database, scheduler: Database.Database): boolean {
  const tables = "SELECT name FROM sqlite_schema WHERE type = 'table'";
  const sourceTables = new Set(snapshot.prepare(tables).pluck().all());
  const sideTables = new Set(scheduler.prepare(tables).pluck().all());
  const sequences = 'SELECT seq FROM sqlite_sequence WHERE name = ?';
  const sourceSequence = snapshot.prepare(sequences).safeIntegers().pluck();
  const sideSequence = scheduler.prepare(sequences).safeIntegers().pluck();
  // Run stats come from the ledger. The first split left the memory outbox in the legacy file.
  const copiedTables = schedulerTables.filter(
    (table) =>
      sourceTables.has(table) &&
      table !== 'task_run_stats' &&
      (table !== 'memory_event_outbox' || sideTables.has(table)),
  );
  return copiedTables.every((table) => {
    if (!sideTables.has(table)) return false;
    const sourceSeq = (sourceSequence.get(table) as bigint | undefined) ?? 0n;
    const sideSeq = (sideSequence.get(table) as bigint | undefined) ?? 0n;
    if (sourceSeq > sideSeq) return false;

    const rows = snapshot.prepare(`SELECT * FROM "${table}"`).raw().safeIntegers();
    const predicates = rows
      .columns()
      .map(({ name }) => `side."${name.replaceAll('"', '""')}" COLLATE BINARY IS ?`)
      .join(' AND ');
    const find = scheduler.prepare(`SELECT 1 FROM "${table}" AS side WHERE ${predicates} LIMIT 1`);
    for (const row of rows.iterate()) {
      if (!find.get(...(row as unknown[]))) return false;
    }
    return true;
  });
}

function assertSchedulerBaseline(
  legacy: Database.Database,
  scheduler: Database.Database,
  expected: string | null,
): void {
  const actual = schedulerFingerprint(legacy);
  // An older sidecar can establish a baseline only if both copies still agree.
  if (actual !== (expected ?? schedulerFingerprint(scheduler))) {
    throw new Error(
      'Scheduler copies diverged or have no verified baseline. Preserve both databases. For a known early split, run the stopped Host downgrade command with --legacy-baseline <pre-split snapshot>.',
    );
  }
  if (expected === null)
    scheduler.prepare('UPDATE host_scheduler_layout SET legacy_fingerprint = ? WHERE id = 1').run(actual);
}

function copySchedulerTables(source: Database.Database, target: Database.Database, tables = schedulerTables): void {
  const placeholders = tables.map(() => '?').join(', ');
  const objects = source
    .prepare(`SELECT type, name, sql FROM sqlite_schema WHERE tbl_name IN (${placeholders}) AND sql IS NOT NULL`)
    .all(...tables) as { type: string; name: string; sql: string }[];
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
  target.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${placeholders})`).run(...tables);
  const sequences = source
    .prepare(`SELECT name, seq FROM sqlite_sequence WHERE name IN (${placeholders})`)
    .raw()
    .safeIntegers();
  const insertSequence = target.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
  for (const row of sequences.iterate(...tables)) insertSequence.run(...(row as unknown[]));
  for (const { sql } of objects.filter(({ type }) => type !== 'table')) target.exec(sql);
}

function hasSchedulerRestore(db: Database.Database, transferId: string): boolean {
  return (
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'host_scheduler_restores'").get() &&
    !!db.prepare('SELECT 1 FROM host_scheduler_restores WHERE transfer_id = ?').get(transferId)
  );
}

/** Establish a missing early-split baseline from an independently saved pre-split snapshot. */
export async function recoverLegacySchedulerBaseline(evidencePath: string, baselinePath: string): Promise<void> {
  const schedulerPath = `${evidencePath}.scheduler.sqlite`;
  const scheduler = new Database(schedulerPath, { fileMustExist: true });
  try {
    const layout = scheduler.prepare('SELECT * FROM host_scheduler_layout WHERE id = 1').get() as
      | { legacy_fingerprint?: string | null; transfer_id?: string }
      | undefined;
    // The normal restore validates recorded baselines and completes interrupted transfers.
    if (!layout || layout.legacy_fingerprint != null) return;

    const evidence = new Database(evidencePath, { readonly: true, fileMustExist: true });
    try {
      if (layout.transfer_id && hasSchedulerRestore(evidence, layout.transfer_id)) return;

      const [baselineFile, evidenceFile, schedulerFile] = await Promise.all(
        [baselinePath, evidencePath, schedulerPath].map((path) => stat(path, { bigint: true })),
      );
      if ([evidenceFile, schedulerFile].some(({ dev, ino }) => dev === baselineFile.dev && ino === baselineFile.ino)) {
        throw new Error('Select a distinct pre-split snapshot, taken before the scheduler was split.');
      }
      const actual = schedulerFingerprint(evidence);
      const snapshot = new Database(baselinePath, { readonly: true, fileMustExist: true });
      try {
        if (schedulerFingerprint(snapshot) !== actual) {
          throw new Error('The legacy scheduler has changed since the supplied snapshot. Preserve both databases.');
        }
        if (!isSchedulerSnapshotSubset(snapshot, scheduler)) {
          throw new Error('The snapshot scheduler contents are not a subset of the sidecar. Preserve both databases.');
        }
      } finally {
        snapshot.close();
      }
      await backupDatabases('.scheduler-recovery-backup-', evidence, scheduler);
      scheduler
        .transaction(() => {
          ensureSchedulerTransferId(scheduler);
          // Early candidates left tables such as the memory outbox in the legacy file.
          const hasTable = scheduler.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
          const missing = schedulerTables.filter((table) => !hasTable.get(table));
          if (missing.length) copySchedulerTables(evidence, scheduler, missing);
          scheduler.prepare('UPDATE host_scheduler_layout SET legacy_fingerprint = ? WHERE id = 1').run(actual);
        })
        .immediate();
    } finally {
      evidence.close();
    }
  } finally {
    scheduler.close();
  }
}

/** Requires a stopped Host. Restore scheduling state before starting a pre-split Host. */
export function restoreLegacySchedulerDatabase(evidencePath: string): boolean {
  const scheduler = new Database(`${evidencePath}.scheduler.sqlite`, { fileMustExist: true });
  try {
    ensureSchedulerTransferId(scheduler);
    return scheduler
      .transaction(() => {
        const layout = scheduler
          .prepare('SELECT transfer_id, legacy_fingerprint FROM host_scheduler_layout WHERE id = 1')
          .get() as { transfer_id: string; legacy_fingerprint: string | null } | undefined;
        if (!layout) return false;
        const evidence = new Database(evidencePath, { fileMustExist: true });
        try {
          // Replace only the independent scheduler tables. Evidence facts and the schema version stay intact.
          evidence.pragma('foreign_keys = OFF');
          evidence
            .transaction(() => {
              if (hasSchedulerRestore(evidence, layout.transfer_id)) return;
              assertSchedulerBaseline(evidence, scheduler, layout.legacy_fingerprint);
              evidence.exec('CREATE TABLE IF NOT EXISTS host_scheduler_restores (transfer_id TEXT PRIMARY KEY)');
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
