import type Database from 'better-sqlite3';
import type { IEmbeddingService } from './interfaces.js';
import type { PassageVectorStore } from './PassageVectorStore.js';
import { getPassageVectorWriteEpoch } from './passage-vector-write-epoch.js';
import { generationInvalidationState } from './vector-generation-invalidation.js';

export interface PassageWarmupState {
  source: string;
  vectorCount: number;
  /** Every passage row, embeddable or not. */
  passageCount: number;
}

/** Rows inserted after `id`. Passage ids only grow, and a rewritten passage is a deleted row plus a new one. */
export function countPassagesAfter(db: Database.Database, id: number): number {
  return (db.prepare('SELECT count(*) AS count FROM evidence_passages WHERE id > ?').get(id) as { count: number })
    .count;
}

function buildPassageWarmupSource(
  db: Database.Database,
  vectors: PassageVectorStore,
  embedding: IEmbeddingService,
  epoch: string,
): string {
  // Canonical writers advance invalidation.epoch; cross-connection writes and
  // table recreation change SQLite versions; same-connection direct vector
  // mutations advance getPassageVectorWriteEpoch(db).
  return JSON.stringify([
    vectors.tables.passages,
    embedding.getModelInfo(),
    epoch,
    db.pragma('data_version', { simple: true }),
    db.pragma('schema_version', { simple: true }),
    getPassageVectorWriteEpoch(db),
  ]);
}

/**
 * Cheap O(1) source fingerprint check without scanning `evidence_passages` or
 * `passage_vectors_rowids` (`count(*)`). Used on 30-second periodic warmup ticks
 * when a valid completion certificate already exists.
 */
export function readPassageWarmupSource(
  db: Database.Database,
  vectors: PassageVectorStore | undefined,
  embedding: IEmbeddingService,
): string | undefined {
  try {
    if (!vectors || !embedding.isReady()) return;
    return db.transaction(() => {
      const invalidation = generationInvalidationState(db, vectors.tables);
      if (invalidation.quarantined) return;
      return buildPassageWarmupSource(db, vectors, embedding, invalidation.epoch);
    })();
  } catch {
    return;
  }
}

/** A completed scan can be reused; unavailable evidence merely keeps the ordinary scan. */
export function readPassageWarmupState(
  db: Database.Database,
  vectors: PassageVectorStore | undefined,
  embedding: IEmbeddingService,
): PassageWarmupState | undefined {
  try {
    if (!vectors || !embedding.isReady()) return;
    return db.transaction(() => {
      const invalidation = generationInvalidationState(db, vectors.tables);
      if (invalidation.quarantined) return;
      const source = buildPassageWarmupSource(db, vectors, embedding, invalidation.epoch);
      const { count } = db.prepare(`SELECT count(*) AS count FROM ${vectors.tables.passages}_rowids`).get() as {
        count: number;
      };
      const passages = db.prepare('SELECT count(*) AS count FROM evidence_passages').get() as { count: number };
      return { source, vectorCount: count, passageCount: passages.count };
    })();
  } catch {
    return;
  }
}
