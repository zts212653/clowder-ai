import { prepareDocumentVectorProjection } from '@clowder-ai/plugin-memory-contract/vector-source';
import type { IEmbeddingService } from './interfaces.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import type { VectorStore } from './VectorStore.js';

/** Validate persisted projections before either serving them or calling the provider. */
export async function prepareDocumentVectors(
  store: SqliteEvidenceStore,
  deps: { embedding: IEmbeddingService; vectorStore: VectorStore },
  pendingAnchors: ReadonlySet<string>,
  isCurrent: () => boolean,
  force = false,
): Promise<string[]> {
  const submitted = store.captureVectorProjectionPreparation();
  if (store.vectorWriter) {
    if (!isCurrent()) {
      submitted.invalidate();
      return [];
    }
    try {
      const { pending, invalidated } = await store.vectorWriter.prepare(
        {
          model: deps.embedding.getModelInfo(),
          pending: [...pendingAnchors],
          force,
        },
        isCurrent,
      );
      if (invalidated || !isCurrent()) submitted.invalidate();
      if (isCurrent()) submitted.publish();
      return pending;
    } catch (error) {
      submitted.invalidate();
      throw error;
    }
  }
  return store.runExclusive(() => {
    if (!isCurrent()) {
      submitted.invalidate();
      return [];
    }
    const preparation = store.captureVectorProjectionPreparation();
    try {
      const db = store.getDb();
      const model = { ...deps.embedding.getModelInfo(), generationId: deps.vectorStore.tables.generationId };
      const pending = db.transaction(() =>
        prepareDocumentVectorProjection(db, model, pendingAnchors, force, preparation.invalidate),
      )();
      if (isCurrent()) preparation.publish();
      else preparation.invalidate();
      return pending;
    } catch (error) {
      preparation.invalidate();
      throw error;
    }
  });
}
