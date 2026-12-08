import { repackPassageVectors, type VectorRepackResult } from '@clowder-ai/plugin-memory-contract/repack-vectors';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { type VectorGenerationId, vectorGenerationTables } from './vector-generation-tables.js';

export { repackPassageVectors, type VectorRepackResult };

/** A maintenance child opens the existing file; no migration or lifecycle writer. */
export function repackPassageVectorDatabase(
  dbPath: string,
  generationId: VectorGenerationId = 'g0',
): VectorRepackResult {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    db.pragma('busy_timeout=5000');
    db.pragma('temp_store=FILE');
    sqliteVec.load(db);
    return repackPassageVectors(db, vectorGenerationTables(generationId));
  } finally {
    db.close();
  }
}
