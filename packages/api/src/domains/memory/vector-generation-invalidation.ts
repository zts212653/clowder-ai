import { installGenerationVectorTriggers } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import type Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import {
  type VectorGenerationTables,
  validateVectorGenerationTables,
  vectorGenerationTables,
} from './vector-generation-tables.js';
export { installGenerationVectorTriggers };

const EPOCH = 'vector_invalidation_epoch';
const QUARANTINE = 'vector_invalidation_quarantined';
/** The epoch at which the last quarantine was lifted. */
const RECOVERED_AT = 'vector_invalidation_recovered_epoch';
export interface GenerationInvalidationState {
  epoch: string;
  quarantined: boolean;
}

export function generationInvalidationState(
  db: Database.Database,
  input: VectorGenerationTables,
): GenerationInvalidationState {
  const tables = validateVectorGenerationTables(input);
  const rows = db
    .prepare(`SELECT key,value FROM ${tables.metadata} WHERE key IN (?,?)`)
    .all(EPOCH, QUARANTINE) as Array<{ key: string; value: string }>;
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return { epoch: values.get(EPOCH) ?? '0', quarantined: values.get(QUARANTINE) === '1' };
}

export function generationInvalidationCurrent(
  db: Database.Database,
  tables: VectorGenerationTables,
  captured: GenerationInvalidationState,
): boolean {
  if (captured.quarantined) return false;
  try {
    const current = generationInvalidationState(db, tables);
    return !current.quarantined && current.epoch === captured.epoch;
  } catch {
    return false;
  }
}

/**
 * Whether a quarantine was lifted after `captured`. A quarantine and its recovery each advance the
 * epoch, so an epoch that moved is not by itself evidence that only sources were written.
 */
export function quarantineRecoveredSince(
  db: Database.Database,
  input: VectorGenerationTables,
  captured: GenerationInvalidationState,
): boolean {
  const tables = validateVectorGenerationTables(input);
  const row = db.prepare(`SELECT value FROM ${tables.metadata} WHERE key=?`).get(RECOVERED_AT) as
    | { value: string }
    | undefined;
  return row !== undefined && Number(row.value) > Number(captured.epoch);
}

function advanceEpoch(db: Database.Database, tables: VectorGenerationTables): void {
  db.prepare(
    `INSERT INTO ${tables.metadata}(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`,
  ).run(EPOCH);
}

export function quarantineGenerationInvalidations(db: Database.Database): void {
  const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
  db.transaction(() => {
    for (const id of ['g0', 'g1'] as const) {
      const names = vectorGenerationTables(id);
      if (exists.get(names.documents) || exists.get(names.passages)) {
        db.exec(`CREATE TABLE IF NOT EXISTS ${names.metadata}(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
        advanceEpoch(db, names);
        db.prepare(
          `INSERT INTO ${names.metadata}(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value='1'`,
        ).run(QUARANTINE);
      }
    }
  })();
}

/** Each canonical writer connection registers existing virtual tables even with embedding off. */
export function prepareGenerationInvalidationConnection(db: Database.Database): void {
  const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
  const tables = (['g0', 'g1'] as const).map((id) => vectorGenerationTables(id));
  if (!tables.some((names) => exists.get(names.documents) || exists.get(names.passages))) return;
  try {
    if (!db.prepare("SELECT 1 FROM pragma_module_list WHERE name='vec0'").get()) sqliteVec.load(db);
    for (const names of tables) {
      installGenerationVectorTriggers(db, names, 'documents');
      installGenerationVectorTriggers(db, names, 'passages');
    }
  } catch {
    quarantineGenerationInvalidations(db);
  }
}

export { sourceInvalidationFactSql } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';

/** Flush only facts recorded while a native backend was unavailable, before publishing it. */
export function reconcileGenerationInvalidations(db: Database.Database, input: VectorGenerationTables): void {
  const tables = validateVectorGenerationTables(input);
  db.transaction(() => {
    for (const kind of ['documents', 'passages'] as const) {
      const source = kind === 'documents' ? tables.documentSources : tables.passageSources;
      const key = kind === 'documents' ? 'anchor' : 'passage_key';
      const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
      if (!exists.get(source) || !exists.get(tables[kind])) continue;
      db.exec(
        `DELETE FROM ${tables[kind]} WHERE ${key} IN (SELECT ${key} FROM ${source} WHERE revision_hash='invalidated')`,
      );
      db.exec(`DELETE FROM ${source} WHERE revision_hash='invalidated'`);
    }
    if (generationInvalidationState(db, tables).quarantined) {
      advanceEpoch(db, tables);
      db.prepare(`DELETE FROM ${tables.metadata} WHERE key=?`).run(QUARANTINE);
      db.prepare(
        `INSERT INTO ${tables.metadata}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ).run(RECOVERED_AT, generationInvalidationState(db, tables).epoch);
    }
  })();
}
