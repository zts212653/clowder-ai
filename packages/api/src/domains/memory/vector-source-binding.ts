import type Database from 'better-sqlite3';
import {
  prepareGenerationInvalidationConnection,
  sourceInvalidationFactSql,
} from './vector-generation-invalidation.js';
import { vectorGenerationTables } from './vector-generation-tables.js';
import { PASSAGE_PARENT_POLICY_FIELDS } from './vector-source-fields.js';

export {
  capturePassageVectorSource,
  captureVectorSource,
  commitVectorSource,
  type VectorSourceSnapshot,
} from '@clowder-ai/plugin-memory-contract/vector-source';

/** Ordinary proofs also record mutations if a native backend is unavailable. */
export function installVectorSourceBindings(db: Database.Database): void {
  // Reopening must replace older ordinary fact definitions atomically. Native
  // physical triggers remain connection-private and are prepared afterwards.
  db.transaction(() => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS vector_generations(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('building','ready')))",
    );
    for (const id of ['g0', 'g1'] as const) {
      const tables = vectorGenerationTables(id);
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${tables.documentSources}(anchor TEXT PRIMARY KEY,source_hash TEXT NOT NULL,revision_hash TEXT)`,
      );
      const columns = db.prepare(`PRAGMA table_info(${tables.documentSources})`).all() as Array<{ name: string }>;
      if (!columns.some((col) => col.name === 'revision_hash'))
        db.exec(`ALTER TABLE ${tables.documentSources} ADD COLUMN revision_hash TEXT`);
      db.exec(`CREATE TABLE IF NOT EXISTS ${tables.passageSources}(passage_key TEXT PRIMARY KEY,revision_hash TEXT)`);
      db.exec(`CREATE TABLE IF NOT EXISTS ${tables.metadata}(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
      for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        const rows = operation === 'UPDATE' ? ['old', 'new'] : [operation === 'DELETE' ? 'old' : 'new'];
        const docWrites = rows
          .map(
            (row) =>
              `INSERT INTO ${tables.documentSources}(anchor,source_hash,revision_hash) VALUES(${row}.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';`,
          )
          .join('\n');
        const passageWrites = rows
          .map(
            (row) =>
              `INSERT INTO ${tables.passageSources}(passage_key,revision_hash) VALUES(json_array(${row}.doc_anchor,${row}.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';`,
          )
          .join('\n');
        db.exec(`DROP TRIGGER IF EXISTS vector_${id}_document_${operation}; CREATE TRIGGER vector_${id}_document_${operation} AFTER ${operation} ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables.documents}') BEGIN
        ${docWrites} ${sourceInvalidationFactSql(tables, 'documents')} END`);
        const passageChanged =
          operation === 'UPDATE'
            ? 'AND (old.doc_anchor IS NOT new.doc_anchor OR old.passage_id IS NOT new.passage_id OR old.content IS NOT new.content)'
            : '';
        db.exec(`DROP TRIGGER IF EXISTS vector_${id}_passage_${operation}; CREATE TRIGGER vector_${id}_passage_${operation} AFTER ${operation} ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables.passages}') ${passageChanged} BEGIN
        ${passageWrites} ${sourceInvalidationFactSql(tables, 'passages')} END`);
      }
      const changed = PASSAGE_PARENT_POLICY_FIELDS.map((field) => `old.${field} IS NOT new.${field}`).join(' OR ');
      for (const operation of ['DELETE', 'UPDATE'] as const) {
        const predicate = operation === 'UPDATE' ? `AND (${changed})` : '';
        const anchors = operation === 'UPDATE' ? 'old.anchor,new.anchor' : 'old.anchor';
        db.exec(`DROP TRIGGER IF EXISTS vector_${id}_parent_${operation}; CREATE TRIGGER vector_${id}_parent_${operation} AFTER ${operation} ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables.passages}') ${predicate} BEGIN
        INSERT INTO ${tables.passageSources}(passage_key,revision_hash)
        SELECT json_array(doc_anchor,passage_id),'invalidated' FROM evidence_passages WHERE doc_anchor IN (${anchors})
        ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
        ${sourceInvalidationFactSql(tables, 'passages')} END`);
      }
      for (const operation of ['INSERT', 'UPDATE'] as const)
        db.exec(`DROP TRIGGER IF EXISTS vector_${id}_suppression_${operation}; CREATE TRIGGER vector_${id}_suppression_${operation}
      AFTER ${operation} ON message_recall_index_suppressions
      WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('${tables.documents}','${tables.passages}')) BEGIN
      INSERT INTO ${tables.passageSources}(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
      INSERT INTO ${tables.documentSources}(anchor,source_hash,revision_hash) VALUES(new.doc_anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
      ${sourceInvalidationFactSql(tables, 'documents')} ${sourceInvalidationFactSql(tables, 'passages')} END`);
    }
  })();
  prepareGenerationInvalidationConnection(db);
}

/** Never discard outage recovery facts while their physical vector may still exist. */
export function pruneDeletedDocumentProofs(db: Database.Database, anchor?: string): void {
  const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
  for (const id of ['g0', 'g1'] as const) {
    const tables = vectorGenerationTables(id);
    const physical = Boolean(exists.get(tables.documents));
    if (physical && !exists.get(`${tables.documents}_rowids`)) continue;
    const vectorAbsent = physical
      ? `AND NOT EXISTS(SELECT 1 FROM ${tables.documents}_rowids v WHERE v.id=${tables.documentSources}.anchor)`
      : '';
    const target = anchor === undefined ? '' : 'AND anchor=?';
    db.prepare(
      `DELETE FROM ${tables.documentSources} WHERE anchor NOT IN (SELECT anchor FROM evidence_docs) ${vectorAbsent} ${target}`,
    ).run(...(anchor === undefined ? [] : [anchor]));
  }
}
