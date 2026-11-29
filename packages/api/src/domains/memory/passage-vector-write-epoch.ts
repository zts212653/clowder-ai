import type Database from 'better-sqlite3';

/**
 * Per-connection monotonic counter incremented by every direct removal/invalidation writer
 * of `passage_vectors` that does not already advance `vector_invalidation_epoch`,
 * `PRAGMA data_version`, or `PRAGMA schema_version` (e.g. same-connection
 * `PassageVectorStore.clearAll()`, `PassageVectorStore.delete()`, `createVectorInvalidator()`,
 * `repackPassageVectors()`, and `reconcileGenerationInvalidations()`).
 * Note: `PassageVectorStore.upsert()` intentionally does not bump this counter because
 * adding vectors never creates missing passages and runs inside `embedMissingPassages()`.
 */
const passageVectorWriteEpochs = new WeakMap<Database.Database, number>();

export function notePassageVectorWrite(db: Database.Database): void {
  passageVectorWriteEpochs.set(db, (passageVectorWriteEpochs.get(db) ?? 0) + 1);
}

export function getPassageVectorWriteEpoch(db: Database.Database): number {
  return passageVectorWriteEpochs.get(db) ?? 0;
}
