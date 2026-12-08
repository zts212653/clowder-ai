import { quarantineGenerationInvalidations } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import { installGenerationVectorTriggers } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import type Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { vectorGenerationTables } from './vector-generation-tables.js';

export {
  type GenerationInvalidationState,
  generationInvalidationCurrent,
  generationInvalidationState,
  quarantineGenerationInvalidations,
  quarantineRecoveredSince,
  reconcileGenerationInvalidations,
} from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
export {
  installGenerationVectorTriggers,
  sourceInvalidationFactSql,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';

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
