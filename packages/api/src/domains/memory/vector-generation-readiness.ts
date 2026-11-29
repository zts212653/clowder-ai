import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EmbedModelInfo } from './interfaces.js';
import { generationIdentity, missingVectorSource, vectorIdentityMatches } from './vector-generation-identity.js';
import { generationInvalidationState } from './vector-generation-invalidation.js';
import {
  generationVectorTableMatches,
  type VectorGenerationId,
  vectorGenerationTables,
} from './vector-generation-tables.js';
import { ELIGIBLE_VECTOR_PASSAGE } from './vector-source-fields.js';

export interface VectorGenerationCoverage {
  ready: boolean;
  reason?:
    | 'tables_unavailable'
    | 'quarantined'
    | 'identity_mismatch'
    | 'registry_not_ready'
    | 'coverage_incomplete'
    | 'concurrent_mutation';
  sourceCutHash?: string;
  documents: number;
  passages: number;
  missingDocuments: number;
  missingPassages: number;
  orphanDocuments: number;
  orphanPassages: number;
}

export function inspectVectorGeneration(
  db: Database.Database,
  model: EmbedModelInfo,
  options: { allowBuilding?: boolean } = {},
): VectorGenerationCoverage {
  const read = () => inspectSnapshot(db, model, options);
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

function inspectSnapshot(
  db: Database.Database,
  model: EmbedModelInfo,
  options: { allowBuilding?: boolean },
): VectorGenerationCoverage {
  const tables = vectorGenerationTables(model.generationId ?? 'g0');
  const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  const documents = count('SELECT count(*) AS n FROM evidence_docs');
  const passages = count(`SELECT count(*) AS n FROM evidence_passages p WHERE ${ELIGIBLE_VECTOR_PASSAGE}`);
  const absent: VectorGenerationCoverage = {
    ready: false,
    documents,
    passages,
    missingDocuments: documents,
    missingPassages: passages,
    orphanDocuments: 0,
    orphanPassages: 0,
  };
  if (
    !generationVectorTableMatches(db, model.dim, 'documents', tables) ||
    !generationVectorTableMatches(db, model.dim, 'passages', tables)
  )
    return { ...absent, reason: 'tables_unavailable' };
  if (generationInvalidationState(db, tables).quarantined) return { ...absent, reason: 'quarantined' };
  if (!vectorIdentityMatches(db, model)) return { ...absent, reason: 'identity_mismatch' };
  const registry = db.prepare('SELECT fingerprint,state FROM vector_generations WHERE id=?').get(tables.generationId) as
    | { fingerprint: string; state: string }
    | undefined;
  const meta = db
    .prepare(`SELECT value FROM ${tables.metadata} WHERE key='embedding_representation_fingerprint'`)
    .get() as { value: string } | undefined;
  if (
    tables.generationId === 'g1' &&
    ((!options.allowBuilding && registry?.state !== 'ready') ||
      !model.representationFingerprint ||
      registry?.fingerprint !== model.representationFingerprint ||
      meta?.value !== model.representationFingerprint)
  )
    return { ...absent, reason: 'registry_not_ready' };
  const missingDocuments = count(`SELECT count(*) AS n FROM evidence_docs d
    LEFT JOIN ${tables.documentSources} s ON s.anchor=d.anchor
    LEFT JOIN ${tables.documents}_rowids v ON v.id=d.anchor
    WHERE ${missingVectorSource('documents', tables.generationId)}`);
  const missingPassages = count(`SELECT count(*) AS n FROM evidence_passages p
    LEFT JOIN ${tables.passageSources} s ON s.passage_key=json_array(p.doc_anchor,p.passage_id)
    LEFT JOIN ${tables.passages}_rowids v ON v.id=json_array(p.doc_anchor,p.passage_id)
    WHERE (${ELIGIBLE_VECTOR_PASSAGE}) AND (${missingVectorSource('passages', tables.generationId)})`);
  const orphanDocuments = count(
    `SELECT count(*) AS n FROM ${tables.documents}_rowids v LEFT JOIN evidence_docs d ON d.anchor=v.id WHERE d.anchor IS NULL`,
  );
  const orphanPassages = count(`SELECT count(*) AS n FROM ${tables.passages}_rowids v LEFT JOIN evidence_passages p
    ON json_valid(v.id) AND p.doc_anchor=CASE WHEN json_valid(v.id) THEN json_extract(v.id,'$[0]') END
    AND p.passage_id=CASE WHEN json_valid(v.id) THEN json_extract(v.id,'$[1]') END WHERE p.id IS NULL OR NOT (${ELIGIBLE_VECTOR_PASSAGE})`);
  const ready = missingDocuments + missingPassages + orphanDocuments + orphanPassages === 0;
  let sourceCutHash: string | undefined;
  if (ready) {
    const digest = createHash('sha256').update(generationIdentity(model));
    for (const row of db
      .prepare(
        `SELECT 'document' AS kind,d.anchor AS key,s.revision_hash AS revision FROM evidence_docs d LEFT JOIN ${tables.documentSources} s ON s.anchor=d.anchor ORDER BY d.anchor`,
      )
      .iterate())
      digest.update(JSON.stringify(row) + '\n');
    for (const row of db
      .prepare(
        `SELECT 'passage' AS kind,json_array(p.doc_anchor,p.passage_id) AS key,s.revision_hash AS revision FROM evidence_passages p LEFT JOIN ${tables.passageSources} s ON s.passage_key=json_array(p.doc_anchor,p.passage_id) WHERE ${ELIGIBLE_VECTOR_PASSAGE} ORDER BY p.doc_anchor,p.passage_id`,
      )
      .iterate())
      digest.update(JSON.stringify(row) + '\n');
    sourceCutHash = digest.digest('hex');
  }
  return {
    ready,
    ...(!ready ? { reason: 'coverage_incomplete' as const } : {}),
    ...(sourceCutHash ? { sourceCutHash } : {}),
    documents,
    passages,
    missingDocuments,
    missingPassages,
    orphanDocuments,
    orphanPassages,
  };
}

/** Physical vector presence records prior enablement; an empty ordinary source table does not. */
export function hasVectorGeneration(db: Database.Database): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name IN ('evidence_vectors','evidence_vectors_g1','passage_vectors','passage_vectors_g1') AND type='table' LIMIT 1",
      )
      .get(),
  );
}

/**
 * Generation-aware cohort membership for dependent stores:
 * - Under `g1` (activation or shadow build), any physical vector table marks prior enablement
 *   so an unprepared G0-only or unfinished G1 store cannot be silently omitted from G1 admission.
 * - Under `g0`, a dependent store joins only when it carries physical G0 tables OR a previously
 *   completed (`state='ready'`) G1 generation (rollback). An incomplete/unready `g1` shadow
 *   (`state !== 'ready'`) without G0 tables has no serving vectors and must never be pulled into
 *   G0 activation to create unexpected external G0 tables or withdraw ready main G0.
 */
export function hasCohortVectorGeneration(db: Database.Database, generationId: VectorGenerationId): boolean {
  if (generationId === 'g1') return hasVectorGeneration(db);
  const g0 = vectorGenerationTables('g0');
  const hasG0 = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE name IN (?,?) AND type='table' LIMIT 1")
      .get(g0.documents, g0.passages),
  );
  if (hasG0) return true;
  const g1 = vectorGenerationTables('g1');
  const hasG1 = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE name IN (?,?) AND type='table' LIMIT 1")
      .get(g1.documents, g1.passages),
  );
  if (!hasG1) return false;
  const hasRegistry = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='vector_generations' AND type='table' LIMIT 1").get(),
  );
  if (!hasRegistry) return false;
  const g1Registry = db.prepare("SELECT state FROM vector_generations WHERE id='g1'").get() as
    | { state: string }
    | undefined;
  return g1Registry?.state === 'ready';
}
