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
import { z } from 'zod';
import type { VectorIndexWriter } from '../../../memory/commit-store-vectors.js';
import type { ProjectIndexPort } from '../../../memory/HostedProjectIndex.js';
import type { ThreadIndexWriter, ThreadRecallWriter } from '../../../memory/MemoryIndexMaintenance.js';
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

export function createSummaryWriter(provider: MemoryPluginHost, owner: string): SummaryWriter {
  return {
    available: () => provider.canCommitSummary(),
    commit: async (input, signal) =>
      (
        await callMemoryOwner(
          provider,
          { operation: INDEX_SUMMARY_COMMIT, input },
          memoryIndexSummaryCommitResult,
          owner,
          { threadId: input.threadId, signal },
        )
      ).committed,
    maintain: (input, signal) =>
      callMemoryOwner(provider, { operation: INDEX_SUMMARY_MAINTAIN, input }, z.boolean(), owner, {
        threadId: 'threadId' in input ? input.threadId : undefined,
        signal,
      }),
    takeSession: (threadId, signal) =>
      callMemoryOwner(
        provider,
        { operation: INDEX_SUMMARY_MAINTAIN, input: { kind: 'take-session', threadId } },
        memoryIndexSummarySessionResult,
        owner,
        { threadId, signal },
      ),
  };
}

export function createVectorIndexWriter(provider: MemoryPluginHost, owner: string): VectorIndexWriter {
  const scope = (isCurrent: () => boolean) => ({
    assertCurrent: () => {
      if (!isCurrent()) throw new Error('vector_projection_retired');
    },
  });
  return {
    commit: (input, isCurrent) =>
      callMemoryOwner(
        provider,
        { operation: INDEX_VECTORS_COMMIT, input },
        memoryIndexVectorsCommitResult,
        owner,
        scope(isCurrent),
      ),
    prepare: (input, isCurrent) =>
      callMemoryOwner(
        provider,
        { operation: INDEX_VECTORS_PREPARE, input },
        memoryIndexVectorsPrepareResult,
        owner,
        scope(isCurrent),
      ),
    maintain: (input, isCurrent) =>
      callMemoryOwner(provider, { operation: INDEX_VECTORS_MAINTAIN, input }, z.boolean(), owner, scope(isCurrent)),
    finish: (input, isCurrent) =>
      callMemoryOwner(provider, { operation: INDEX_VECTORS_FINISH, input }, z.boolean(), owner, scope(isCurrent)),
  };
}
