/**
 * Idempotency ledger for legacy migration imports.
 *
 * Stored in the ACTIVE slot only: `<activeDataDir>/migration-ledger.sqlite`.
 * The primary key `(source_id, entity_kind, legacy_id)` guarantees a re-import
 * can look up an already-imported legacy entity and must not create another.
 */

import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

export type MigrationLedgerStatus = 'imported' | 'skipped' | 'failed';

export type MigrationEntityKind = 'role' | 'thread' | 'message' | 'memory' | 'phrase' | 'attachment' | (string & {});

export interface MigrationLedgerRow {
  sourceId: string;
  entityKind: string;
  legacyId: string;
  targetId: string | null;
  status: MigrationLedgerStatus;
  importedAt: number;
  detail: unknown;
}

export interface MigrationLedgerRecordInput {
  sourceId: string;
  entityKind: MigrationEntityKind;
  legacyId: string;
  targetId?: string | null;
  status: MigrationLedgerStatus;
  detail?: unknown;
  importedAt?: number;
}

export interface MigrationLedger {
  /** Absolute path of the sqlite file. */
  readonly path: string;
  /** Active data dir that owns the ledger (used by the importer/content store). */
  readonly dataDir: string;
  get(sourceId: string, entityKind: string, legacyId: string): MigrationLedgerRow | undefined;
  record(input: MigrationLedgerRecordInput): MigrationLedgerRow;
  listBySource(sourceId: string, entityKind?: string): MigrationLedgerRow[];
  close(): void;
}

interface RawRow {
  source_id: string;
  entity_kind: string;
  legacy_id: string;
  target_id: string | null;
  status: MigrationLedgerStatus;
  imported_at: number;
  detail_json: string | null;
}

function parseDetail(detailJson: string | null): unknown {
  if (detailJson === null || detailJson === '') return undefined;
  try {
    return JSON.parse(detailJson) as unknown;
  } catch {
    return detailJson;
  }
}

function toRow(raw: RawRow): MigrationLedgerRow {
  return {
    sourceId: raw.source_id,
    entityKind: raw.entity_kind,
    legacyId: raw.legacy_id,
    targetId: raw.target_id,
    status: raw.status,
    importedAt: raw.imported_at,
    detail: parseDetail(raw.detail_json),
  };
}

export function migrationLedgerPath(activeDataDir: string): string {
  return join(resolve(activeDataDir), 'migration-ledger.sqlite');
}

export function openMigrationLedger(activeDataDir: string): MigrationLedger {
  if (!activeDataDir || typeof activeDataDir !== 'string') {
    throw new Error('openMigrationLedger requires an active data dir');
  }
  const dataDir = resolve(activeDataDir);
  mkdirSync(dataDir, { recursive: true });
  const path = migrationLedgerPath(dataDir);
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_ledger (
      source_id TEXT NOT NULL,
      entity_kind TEXT NOT NULL,
      legacy_id TEXT NOT NULL,
      target_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('imported','skipped','failed')),
      imported_at INTEGER NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (source_id, entity_kind, legacy_id)
    );
    CREATE INDEX IF NOT EXISTS idx_migration_ledger_source ON migration_ledger(source_id);
  `);

  const selectStmt = db.prepare(
    `SELECT source_id, entity_kind, legacy_id, target_id, status, imported_at, detail_json
       FROM migration_ledger
      WHERE source_id = ? AND entity_kind = ? AND legacy_id = ?`,
  );
  const listStmt = db.prepare(
    `SELECT source_id, entity_kind, legacy_id, target_id, status, imported_at, detail_json
       FROM migration_ledger
      WHERE source_id = ?
      ORDER BY entity_kind, legacy_id`,
  );
  const listKindStmt = db.prepare(
    `SELECT source_id, entity_kind, legacy_id, target_id, status, imported_at, detail_json
       FROM migration_ledger
      WHERE source_id = ? AND entity_kind = ?
      ORDER BY legacy_id`,
  );
  const upsertStmt = db.prepare(
    `INSERT INTO migration_ledger
       (source_id, entity_kind, legacy_id, target_id, status, imported_at, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_id, entity_kind, legacy_id) DO UPDATE SET
       target_id = excluded.target_id,
       status = excluded.status,
       imported_at = excluded.imported_at,
       detail_json = excluded.detail_json`,
  );

  let closed = false;
  return {
    path,
    dataDir,
    get(sourceId, entityKind, legacyId) {
      const raw = selectStmt.get(sourceId, entityKind, legacyId) as RawRow | undefined;
      return raw ? toRow(raw) : undefined;
    },
    record(input) {
      const importedAt = input.importedAt ?? Date.now();
      const detailJson = input.detail === undefined ? null : JSON.stringify(input.detail);
      upsertStmt.run(
        input.sourceId,
        input.entityKind,
        input.legacyId,
        input.targetId ?? null,
        input.status,
        importedAt,
        detailJson,
      );
      const raw = selectStmt.get(input.sourceId, input.entityKind, input.legacyId) as RawRow;
      return toRow(raw);
    },
    listBySource(sourceId, entityKind) {
      const rows = (entityKind ? listKindStmt.all(sourceId, entityKind) : listStmt.all(sourceId)) as RawRow[];
      return rows.map(toRow);
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

/** True only when this exact legacy entity was already imported successfully. */
export function isLedgerImported(
  ledger: MigrationLedger,
  sourceId: string,
  entityKind: string,
  legacyId: string,
): boolean {
  const row = ledger.get(sourceId, entityKind, legacyId);
  return row?.status === 'imported';
}
