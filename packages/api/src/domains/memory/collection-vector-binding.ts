import type { CollectionEmbedDeps, CollectionRebuildResult } from './CollectionIndexBuilder.js';
import type { CollectionStatus } from './collection-types.js';
import { requiresCohortCoverage, resetLegacyCohort } from './embedding-cohort-recovery.js';
import type { IEmbeddingService } from './interfaces.js';
import { openVectorGeneration } from './open-vector-generation.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import { generationIdentity } from './vector-generation-identity.js';
import { hasVectorGeneration, inspectVectorGeneration } from './vector-generation-readiness.js';

/** A newly indexed collection borrows the current recipe; it cannot choose another active generation. */
export async function prepareCollectionVectorBinding(
  store: SqliteEvidenceStore,
  resolveService: () => IEmbeddingService | undefined,
  resolveMode: () => 'on' | 'shadow' | undefined,
): Promise<{ deps: CollectionEmbedDeps; publish: () => boolean } | undefined> {
  const service = resolveService();
  if (!service?.isReady() || !resolveMode()) return;
  const model = structuredClone(service.getModelInfo());
  const signature = JSON.stringify(model);
  const currentService = (): IEmbeddingService | undefined => {
    try {
      return resolveService() === service &&
        service.isReady() &&
        resolveMode() &&
        JSON.stringify(service.getModelInfo()) === signature
        ? service
        : undefined;
    } catch {
      return;
    }
  };
  // This is an explicit canonical/secret-admitted collection rebuild, borrowing
  // only the lifecycle's current provider; it cannot select another geometry.
  if ((model.generationId ?? 'g0') === 'g0') await resetLegacyCohort([store], model, () => Boolean(currentService()));
  const backend = await store.runExclusive(() => {
    if (!currentService()) return;
    return openVectorGeneration(store.getDb(), model, { create: true });
  });
  if (!backend || !currentService()) return;
  return {
    deps: { getEmbeddingService: currentService, vectorStore: backend.vectorStore },
    publish: () => {
      const db = store.getDb();
      return db.transaction(() => {
        const mode = resolveMode();
        const coverageRequired = requiresCohortCoverage([store], model);
        if (!currentService() || !mode || (coverageRequired && !inspectVectorGeneration(db, model).ready)) {
          store.setEmbedDeps(undefined);
          return false;
        }
        // An optional encode failure keeps lexical sources usable, but cannot
        // publish a registered replacement until every current source is covered.
        if ((model.generationId ?? 'g0') === 'g0' && coverageRequired)
          db.prepare("UPDATE vector_generations SET state='ready' WHERE id='g0' AND fingerprint=?").run(
            generationIdentity(model),
          );
        store.setEmbedDeps({ embedding: service, ...backend, mode });
        return true;
      })();
    },
  };
}

export function captureCollectionRebuildStatus(
  store: SqliteEvidenceStore | undefined,
  previousStatus: CollectionStatus | undefined,
) {
  const db = store?.getDb();
  const countVectorDocuments =
    db && hasVectorGeneration(db) ? db.prepare<[], number>('SELECT count(*) FROM evidence_docs').pluck() : undefined;
  const docsBefore = countVectorDocuments?.get();

  return (
    result: CollectionRebuildResult,
    vectors: { attempted: boolean; published: boolean },
  ): 'active' | 'blocked' | 'stale' => {
    if (result.blocked) return 'blocked';
    if (vectors.published) return 'active';
    // A collection with existing vectors must remain isolated if its sources changed
    // or it was already stale, even when no embedding provider could be attempted.
    if (
      vectors.attempted ||
      (countVectorDocuments &&
        (previousStatus === 'stale' || result.indexed > 0 || countVectorDocuments.get() !== docsBefore))
    )
      return 'stale';
    return 'active';
  };
}
