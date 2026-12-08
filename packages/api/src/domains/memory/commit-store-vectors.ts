import type {
  MemoryIndexVectorsCommit,
  MemoryIndexVectorsFinish,
  MemoryIndexVectorsMaintain,
  MemoryIndexVectorsPrepare,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import type { EmbedModelInfo } from './interfaces.js';
import type { PassageVectorStore } from './PassageVectorStore.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import type { VectorStore } from './VectorStore.js';
import { commitVectorSource, type VectorSourceSnapshot } from './vector-source-binding.js';

export interface VectorIndexWriter {
  commit(input: MemoryIndexVectorsCommit['input'], isCurrent: () => boolean): Promise<boolean[]>;
  prepare(
    input: MemoryIndexVectorsPrepare['input'],
    isCurrent: () => boolean,
  ): Promise<{ pending: string[]; invalidated: boolean }>;
  finish(input: MemoryIndexVectorsFinish['input'], isCurrent: () => boolean): Promise<boolean>;
  maintain(input: MemoryIndexVectorsMaintain['input'], isCurrent: () => boolean): Promise<boolean>;
}

/** Only independent or standalone stores can execute this transaction locally. */
export async function commitStoreVectors(
  store: SqliteEvidenceStore,
  model: EmbedModelInfo,
  entries: readonly { source: VectorSourceSnapshot; vector: Float32Array; target: VectorStore | PassageVectorStore }[],
  isCurrent: () => boolean,
): Promise<boolean[]> {
  if (!entries.length || !isCurrent()) return entries.map(() => false);
  if (store.vectorWriter) {
    return store.vectorWriter.commit(
      {
        model,
        vectors: entries.map(({ source: { text: _text, ...stamp }, vector }) => ({
          ...stamp,
          vector: Array.from(vector),
        })),
      },
      isCurrent,
    );
  }
  return store.runExclusive(() => {
    if (!isCurrent()) return entries.map(() => false);
    const db = store.getDb();
    return db.transaction(() =>
      entries.map(({ source, vector, target }) => commitVectorSource(db, target, source, vector, model)),
    )();
  });
}
