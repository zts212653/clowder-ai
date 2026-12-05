import {
  INDEX_PROJECT_DOCUMENTS,
  INDEX_SUMMARY_COMMIT,
  INDEX_SUMMARY_MAINTAIN,
  INDEX_THREADS_RECALL,
  INDEX_THREADS_WRITE,
  INDEX_VECTORS_COMMIT,
  INDEX_VECTORS_FINISH,
  INDEX_VECTORS_MAINTAIN,
  INDEX_VECTORS_PREPARE,
  memoryIndexSummaryCommitResult,
  memoryIndexSummarySessionResult,
  memoryIndexVectorsCommitResult,
  memoryIndexVectorsPrepareResult,
  memoryProjectDocumentsResult,
  memoryThreadIndexWriteResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { maintainSummaryProjection, writeSummaryProjection } from '@clowder-ai/plugin-memory-contract/summary-writes';
import {
  commitIndexVectors,
  finishIndexVectors,
  maintainIndexVectors,
  prepareIndexVectors,
} from '@clowder-ai/plugin-memory-contract/vector-writes';
import * as sqliteVec from 'sqlite-vec';
import { z } from 'zod';
import type { VectorIndexWriter } from '../../../memory/commit-store-vectors.js';
import type { ProjectIndexPort } from '../../../memory/HostedProjectIndex.js';
import type { ThreadIndexWriter, ThreadRecallWriter } from '../../../memory/MemoryIndexMaintenance.js';
import { runMemoryVectorGenerationReconcile, runMemoryVectorRepack } from '../../../memory/MemoryProcess.js';
import type { SqliteEvidenceStore } from '../../../memory/SqliteEvidenceStore.js';
import type { SummaryWriter } from '../../../memory/summary-compaction-effects.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createProjectIndexLifecycleProvider(provider: MemoryPluginHost, owner: string): ProjectIndexPort {
  return (input) =>
    callMemoryOwner(provider, { operation: INDEX_PROJECT_DOCUMENTS, input }, memoryProjectDocumentsResult, owner);
}

export function createThreadIndexWriter(provider: MemoryPluginHost, owner: string): ThreadIndexWriter {
  return (input, signal) =>
    callMemoryOwner(provider, { operation: INDEX_THREADS_WRITE, input }, memoryThreadIndexWriteResult, owner, {
      signal,
    });
}

export function createThreadRecallWriter(provider: MemoryPluginHost, owner: string): ThreadRecallWriter {
  return (input) =>
    provider.usesLegacyRecallProtection()
      ? null
      : callMemoryOwner(provider, { operation: INDEX_THREADS_RECALL, input }, z.boolean(), owner, {
          threadId: input.threadId,
        });
}

export function createSummaryWriter(
  provider: MemoryPluginHost,
  owner: string,
  legacy?: SqliteEvidenceStore,
): SummaryWriter {
  const runLocal = <T>(store: SqliteEvidenceStore, work: () => T, signal?: AbortSignal) =>
    provider.runHostMemory(() =>
      store.runExclusive(() => {
        signal?.throwIfAborted();
        return work();
      }),
    );
  return {
    available: () => Boolean(legacy && provider.canUseHostMemory()) || provider.canCommitSummary(),
    commit: async (input, signal) => {
      if (legacy && provider.canUseHostMemory()) {
        if (input.curationState && input.curationState.ownerUserId !== owner)
          throw new Error('summary_commit_owner_required');
        return runLocal(legacy, () => writeSummaryProjection(legacy.getDb(), owner, input).committed, signal);
      }
      return (
        await callMemoryOwner(
          provider,
          { operation: INDEX_SUMMARY_COMMIT, input },
          memoryIndexSummaryCommitResult,
          owner,
          { threadId: input.threadId, signal },
        )
      ).committed;
    },
    maintain: (input, signal) =>
      legacy && provider.canUseHostMemory()
        ? runLocal(legacy, () => z.boolean().parse(maintainSummaryProjection(legacy.getDb(), owner, input)), signal)
        : callMemoryOwner(provider, { operation: INDEX_SUMMARY_MAINTAIN, input }, z.boolean(), owner, {
            threadId: 'threadId' in input ? input.threadId : undefined,
            signal,
          }),
    takeSession: (threadId, signal) =>
      legacy && provider.canUseHostMemory()
        ? runLocal(
            legacy,
            () =>
              memoryIndexSummarySessionResult.parse(
                maintainSummaryProjection(legacy.getDb(), owner, { kind: 'take-session', threadId }),
              ),
            signal,
          )
        : callMemoryOwner(
            provider,
            { operation: INDEX_SUMMARY_MAINTAIN, input: { kind: 'take-session', threadId } },
            memoryIndexSummarySessionResult,
            owner,
            { threadId, signal },
          ),
  };
}

export function createVectorIndexWriter(
  provider: MemoryPluginHost,
  owner: string,
  embeddedStore?: () => SqliteEvidenceStore,
): VectorIndexWriter {
  const embedded = <T>(
    isCurrent: () => boolean,
    write: (db: ReturnType<SqliteEvidenceStore['getDb']>, store: SqliteEvidenceStore) => T | Promise<T>,
    needsVec = true,
  ) =>
    provider.runHostMemory(() => {
      const store = embeddedStore!();
      return store.runExclusive(() => {
        if (!isCurrent()) throw new Error('vector_projection_retired');
        const db = store.getDb();
        if (needsVec && !db.prepare("SELECT 1 FROM pragma_module_list WHERE name='vec0'").get()) sqliteVec.load(db);
        return write(db, store);
      });
    });
  const scope = (isCurrent: () => boolean) => ({
    assertCurrent: () => {
      if (!isCurrent()) throw new Error('vector_projection_retired');
    },
  });
  return {
    commit: (input, isCurrent) =>
      embeddedStore && provider.canUseHostMemory()
        ? embedded(isCurrent, (db) => commitIndexVectors(db, input))
        : callMemoryOwner(
            provider,
            { operation: INDEX_VECTORS_COMMIT, input },
            memoryIndexVectorsCommitResult,
            owner,
            scope(isCurrent),
          ),
    prepare: (input, isCurrent) =>
      embeddedStore && provider.canUseHostMemory()
        ? embedded(isCurrent, (db) => prepareIndexVectors(db, input))
        : callMemoryOwner(
            provider,
            { operation: INDEX_VECTORS_PREPARE, input },
            memoryIndexVectorsPrepareResult,
            owner,
            scope(isCurrent),
          ),
    maintain: (input, isCurrent) =>
      embeddedStore && provider.canUseHostMemory()
        ? embedded(isCurrent, async (db, store) => {
            if (store.usesIsolatedProcesses()) {
              if (input.kind === 'repack') {
                await runMemoryVectorRepack(db.name, { generationId: input.generationId });
                return true;
              }
              if (input.kind === 'reconcile') {
                await runMemoryVectorGenerationReconcile(db.name, input.generationId, {
                  deadlineAt: Date.now() + 15_000,
                });
                return true;
              }
            }
            return maintainIndexVectors(db, input);
          })
        : callMemoryOwner(provider, { operation: INDEX_VECTORS_MAINTAIN, input }, z.boolean(), owner, scope(isCurrent)),
    finish: (input, isCurrent) =>
      embeddedStore && provider.canUseHostMemory()
        ? embedded(isCurrent, (db) => finishIndexVectors(db, input), false)
        : callMemoryOwner(provider, { operation: INDEX_VECTORS_FINISH, input }, z.boolean(), owner, scope(isCurrent)),
  };
}
