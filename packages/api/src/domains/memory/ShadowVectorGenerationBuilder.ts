import { initializeShadowVectorGeneration } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import * as sqliteVec from 'sqlite-vec';
import { commitStoreVectors } from './commit-store-vectors.js';
import type { EmbedModelInfo, IEmbeddingService } from './interfaces.js';
import { runMemoryVectorGenerationRead } from './MemoryProcess.js';
import { openVectorGeneration, type VectorBackend } from './open-vector-generation.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import { generationIdentity } from './vector-generation-identity.js';
import { inspectStoreVectorGeneration, reconcileStoreVectorGeneration } from './vector-generation-inspection.js';
import { generationInvalidationState } from './vector-generation-invalidation.js';
import {
  deleteStillOrphanedVectors,
  type PendingVectorSources,
  readPendingVectorSources,
} from './vector-generation-pending.js';
import type { VectorGenerationCoverage } from './vector-generation-readiness.js';
import { captureVectorSource } from './vector-source-binding.js';

export interface ShadowBuildOptions {
  signal?: AbortSignal;
  deadlineAt: number;
  maxBatches: number;
  batchSize?: number;
}

/** Explicit work over the original writer queue. Construction never starts it. */
export class ShadowVectorGenerationBuilder {
  constructor(
    private readonly store: SqliteEvidenceStore,
    private readonly embedding: IEmbeddingService,
    private readonly loadProvider = true,
  ) {}

  async build(
    options: ShadowBuildOptions,
  ): Promise<VectorGenerationCoverage & { status: 'ready' | 'paused'; committed: number; batches: number }> {
    const batchSize = options.batchSize ?? 2;
    if (
      !Number.isSafeInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > 8 ||
      !Number.isSafeInteger(options.maxBatches) ||
      options.maxBatches < 1 ||
      !Number.isFinite(options.deadlineAt)
    )
      throw new Error('Invalid bounded shadow build');
    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const timer = setTimeout(
      () => controller.abort(new DOMException('Shadow build deadline exceeded', 'TimeoutError')),
      Math.max(0, options.deadlineAt - Date.now()),
    );
    if (Date.now() >= options.deadlineAt)
      controller.abort(new DOMException('Shadow build deadline exceeded', 'TimeoutError'));
    const signal = controller.signal;
    let rejectAborted!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = reject;
    });
    const reject = () => rejectAborted(signal.reason);
    signal.addEventListener('abort', reject, { once: true });
    // Always handle the losing branch, including a late uncooperative provider.
    void aborted.catch(() => {});
    try {
      signal.throwIfAborted();
      if (this.loadProvider) await Promise.race([this.embedding.load(signal), aborted]);
      signal.throwIfAborted();
      if (!this.embedding.isReady()) throw new Error('Shadow encoder is not ready');
      const model = structuredClone(this.embedding.getModelInfo());
      const generationId = (model.generationId ??= 'g0');
      if (
        (model.generationId ?? 'g0') === 'g1' &&
        (!model.representationFingerprint || !/^[a-f0-9]{64}$/.test(model.representationFingerprint))
      )
        throw new Error('Shadow generation requires a complete representation identity');
      const signature = JSON.stringify(this.embedding.getModelInfo());
      const isCurrent = () =>
        !signal.aborted &&
        Date.now() < options.deadlineAt &&
        this.embedding.isReady() &&
        JSON.stringify(this.embedding.getModelInfo()) === signature;
      const backend = await Promise.race([this.prepare(model, isCurrent), aborted]);
      if (this.store.vectorWriter) {
        await this.store.vectorWriter.maintain({ kind: 'reconcile', generationId }, isCurrent);
      } else {
        await this.store.runExclusive(() => {
          signal.throwIfAborted();
          if (!isCurrent()) throw new Error('Shadow encoder retired');
          return reconcileStoreVectorGeneration(this.store, model, { signal, deadlineAt: options.deadlineAt });
        });
      }
      let committed = 0;
      let batches = 0;
      let pending: PendingVectorSources | undefined;
      for (let batch = 0; batch < options.maxBatches; batch++) {
        signal.throwIfAborted();
        if (!isCurrent()) throw new Error('Shadow encoder retired');
        if (
          !pending ||
          (!pending.sources.length && !pending.orphanDocuments.length && !pending.orphanPassages.length)
        ) {
          const limit = Math.min(64, batchSize * (options.maxBatches - batch));
          // One bounded candidate page serves several encoder batches. Expensive
          // anti-joins run in the existing killable maintenance child, outside
          // the writer queue and never on the API connection for file stores.
          pending = this.store.usesIsolatedProcesses()
            ? await runMemoryVectorGenerationRead<PendingVectorSources>(
                { kind: 'vector-generation-read', operation: 'pending', dbPath: this.store.getDb().name, model, limit },
                { signal, deadlineAt: options.deadlineAt },
              )
            : readPendingVectorSources(this.store.getDb(), model, limit);
          signal.throwIfAborted();
        }
        if (!pending.sources.length && !pending.orphanDocuments.length && !pending.orphanPassages.length) break;
        const page = pending;
        const orphans = {
          orphanDocuments: page.orphanDocuments.splice(0, batchSize),
          orphanPassages: page.orphanPassages.splice(0, batchSize),
        };
        const sources = await Promise.race([
          (async () => {
            const db = this.store.getDb();
            if (this.store.vectorWriter && (orphans.orphanDocuments.length || orphans.orphanPassages.length)) {
              await this.store.vectorWriter.maintain({ kind: 'prune', generationId, ...orphans }, isCurrent);
            }
            return this.store.runExclusive(() => {
              if (!isCurrent()) throw new Error('Shadow encoder retired');
              if (!this.store.vectorWriter) deleteStillOrphanedVectors(db, backend.vectorStore.tables, orphans);
              // A queued page does not authorize an encoder to read a forgotten or changed source.
              return page.sources
                .splice(0, batchSize)
                .filter(
                  (source) => captureVectorSource(db, source.kind, source.key)?.revisionHash === source.revisionHash,
                );
            });
          })(),
          aborted,
        ]);
        batches++;
        if (!sources.length) continue;
        const vectors = await Promise.race([
          this.embedding.embed(
            sources.map((source) => source.text),
            signal,
          ),
          aborted,
        ]);
        signal.throwIfAborted();
        if (!isCurrent()) throw new Error('Shadow encoder retired');
        if (vectors.length !== sources.length) throw new Error('Incomplete shadow encoder batch');
        const committedBatch = await Promise.race([
          commitStoreVectors(
            this.store,
            model,
            sources.map((source, i) => ({
              source,
              vector: vectors[i],
              target: source.kind === 'documents' ? backend.vectorStore : backend.passageVectorStore,
            })),
            () => {
              if (!isCurrent()) return false;
              const registry = this.store
                .getDb()
                .prepare('SELECT fingerprint FROM vector_generations WHERE id=?')
                .get(backend.vectorStore.tables.generationId) as { fingerprint: string } | undefined;
              if (registry?.fingerprint !== generationIdentity(model)) throw new Error('Shadow generation changed');
              return true;
            },
          ),
          aborted,
        ]);
        committed += committedBatch.filter(Boolean).length;
        // Permit normal query/ingest admission between finite writer transactions.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (this.store.vectorWriter) {
        const db = this.store.getDb();
        const state = generationInvalidationState(db, backend.vectorStore.tables);
        const proof = await Promise.race([
          inspectStoreVectorGeneration(this.store, model, {
            allowBuilding: true,
            signal,
            deadlineAt: options.deadlineAt,
          }),
          aborted,
        ]);
        const admitted =
          !state.quarantined &&
          proof.isCurrent() &&
          isCurrent() &&
          proof.coverage.ready &&
          proof.coverage.sourceCutHash;
        const ready =
          admitted &&
          (await Promise.race([
            this.store.vectorWriter.maintain(
              {
                kind: 'finish-shadow',
                generationId,
                fingerprint: generationIdentity(model),
                epoch: state.epoch,
                sourceCutHash: admitted,
              },
              () => proof.isCurrent() && isCurrent(),
            ),
            aborted,
          ]));
        const coverage: VectorGenerationCoverage = ready
          ? proof.coverage
          : {
              ...proof.coverage,
              ready: false,
              sourceCutHash: undefined,
              reason: proof.coverage.reason ?? 'concurrent_mutation',
            };
        return { ...coverage, committed, batches, status: ready ? 'ready' : 'paused' };
      }
      return await Promise.race([
        this.store.runExclusive(async () => {
          const proof = await inspectStoreVectorGeneration(this.store, model, {
            allowBuilding: true,
            signal,
            deadlineAt: options.deadlineAt,
          });
          return this.store
            .getDb()
            .transaction(() => {
              signal.throwIfAborted();
              if (!isCurrent()) throw new Error('Shadow encoder retired');
              const coverage: VectorGenerationCoverage = proof.isCurrent()
                ? proof.coverage
                : { ...proof.coverage, ready: false, sourceCutHash: undefined, reason: 'concurrent_mutation' };
              if (coverage.ready)
                this.store.getDb().transaction(() => {
                  this.store
                    .getDb()
                    .prepare("UPDATE vector_generations SET state='ready' WHERE id=? AND fingerprint=?")
                    .run(backend.vectorStore.tables.generationId, generationIdentity(model));
                  this.store
                    .getDb()
                    .prepare(
                      `INSERT OR REPLACE INTO ${backend.vectorStore.tables.metadata}(key,value) VALUES('last_verified_source_cut_hash',?)`,
                    )
                    .run(coverage.sourceCutHash!);
                })();
              return {
                ...coverage,
                committed,
                batches,
                status: coverage.ready ? ('ready' as const) : ('paused' as const),
              };
            })
            .immediate();
        }),
        aborted,
      ]);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      signal.removeEventListener('abort', reject);
      controller.abort(new DOMException('Shadow build scope closed', 'AbortError'));
    }
  }

  private async prepare(model: EmbedModelInfo, isCurrent: () => boolean): Promise<VectorBackend> {
    const db = this.store.getDb();
    if (this.store.vectorWriter) {
      await this.store.vectorWriter.maintain({ kind: 'initialize-shadow', model }, isCurrent);
    } else {
      await this.store.runExclusive(() => {
        if (!isCurrent()) throw new Error('Shadow encoder retired before writer admission');
        sqliteVec.load(db);
        initializeShadowVectorGeneration(db, model);
      });
    }
    return openVectorGeneration(db, model, { reconcile: false });
  }
}
