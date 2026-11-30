import {
  type VectorGenerationTables,
  validateVectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import type Database from 'better-sqlite3';
import { installGenerationVectorTriggers } from './vector-generation-invalidation.js';

export {
  type VectorGenerationId,
  type VectorGenerationTables,
  validateVectorGenerationTables,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';

export function ensureGenerationVectorTable(
  db: Database.Database,
  dim: number,
  kind: 'documents' | 'passages',
  tables: VectorGenerationTables,
): boolean {
  try {
    const names = validateVectorGenerationTables(tables);
    if (!Number.isSafeInteger(dim) || dim < 1 || dim > 16384) return false;
    const table = names[kind];
    const column = kind === 'documents' ? 'anchor' : 'passage_key';
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(${column} TEXT PRIMARY KEY, embedding float[${dim}])`,
    );
    if (!generationVectorTableMatches(db, dim, kind, names)) return false;
    db.exec(`CREATE TABLE IF NOT EXISTS ${names.metadata}(key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    installGenerationVectorTriggers(db, names, kind);
    return true;
  } catch {
    return false;
  }
}

/** Read workers verify existing vec0 declarations without creating anything. */
export function generationVectorTableMatches(
  db: Database.Database,
  dim: number,
  kind: 'documents' | 'passages',
  tables: VectorGenerationTables,
): boolean {
  const names = validateVectorGenerationTables(tables);
  const table = names[kind];
  const column = kind === 'documents' ? 'anchor' : 'passage_key';
  if (!Number.isSafeInteger(dim) || dim < 1 || dim > 16384) return false;
  const schema = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(table) as { sql: string } | undefined;
  const shape = new RegExp(
    `^CREATE VIRTUAL TABLE\\s+${table}\\s+USING\\s+vec0\\(\\s*${column} TEXT PRIMARY KEY,\\s*embedding float\\[${dim}\\]\\s*\\)$`,
    'i',
  );
  return Boolean(schema && shape.test(schema.sql));
}
