import { prepareVectorGeneration } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import type Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import type { FileVectorQueryReader } from './file-vector-read-window.js';
import type { EmbedModelInfo } from './interfaces.js';
import { PassageVectorStore } from './PassageVectorStore.js';
import { VectorStore } from './VectorStore.js';

export interface VectorBackend {
  vectorStore: VectorStore;
  passageVectorStore: PassageVectorStore;
}

/** The one constructor boundary for default, collection, builder and file reader. */
export function openVectorGeneration(
  db: Database.Database,
  model: EmbedModelInfo,
  options: { create?: boolean; readQuery?: FileVectorQueryReader; passages?: boolean; reconcile?: boolean } = {},
): VectorBackend {
  sqliteVec.load(db);
  const tables = prepareVectorGeneration(db, model, options);
  const vectorStore = new VectorStore(db, model.dim, tables);
  return { vectorStore, passageVectorStore: new PassageVectorStore(db, model.dim, options.readQuery, tables) };
}
