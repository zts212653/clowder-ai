import { randomUUID } from 'node:crypto';
import type { ApprovalItem } from '@cat-cafe/shared';
import {
  type MemoryApprovalReadInput,
  type MemoryApprovalSourceFailure,
  memoryApprovalDecisionResultSchema,
  memoryApprovalPendingResultSchema,
  memoryApprovalSettledPageResultSchema,
  memoryApprovalSettledResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryPluginHost } from '../../plugin/host-surface/memory/memory-plugin-host.js';
import type { IApprovalAdapter } from '../ports/IApprovalAdapter.js';

function requireResult<T extends object>(value: T | MemoryApprovalSourceFailure): T {
  if ('code' in value && 'status' in value)
    throw Object.assign(new Error(value.error), { statusCode: value.status, code: value.code });
  return value;
}

export function createMemoryApprovalAdapter(
  featureId: MemoryApprovalReadInput['featureId'],
  provider: Pick<MemoryPluginHost, 'attempt' | 'isReady'>,
): IApprovalAdapter {
  const pendingByOwner = new Map<string, { started: boolean; result: Promise<ApprovalItem[]> }>();
  async function read(userId: string, input: MemoryApprovalReadInput) {
    const outcome = await provider.attempt(
      { operation: 'approvals.read', input },
      {
        catId: 'user',
        userId,
        threadId: 'approval-hub',
        invocationId: randomUUID(),
        async assertCurrent() {},
      },
    );
    if (outcome.status === 'failed') {
      throw Object.assign(new Error('Memory approval projection unavailable'), {
        statusCode: 503,
        code: 'APPROVAL_HISTORY_UNAVAILABLE',
      });
    }
    return outcome.value;
  }
  return {
    featureId,
    async listPending(userId) {
      if (!provider.isReady()) return [];
      // Inbox and needs-me read the same producers concurrently. Share only a batch
      // that has not started yet: a later caller may already have made a decision.
      const previous = pendingByOwner.get(userId);
      if (previous && !previous.started) return previous.result;
      const run = async (): Promise<ApprovalItem[]> => {
        batch.started = true;
        try {
          const value = await read(userId, { kind: 'pending', featureId });
          return requireResult(memoryApprovalPendingResultSchema.parse(value)).records;
        } finally {
          if (pendingByOwner.get(userId) === batch) pendingByOwner.delete(userId);
        }
      };
      // A failed read rejects its own callers, but must not block the next fresh read.
      const batch = { started: false, result: (previous?.result ?? Promise.resolve()).then(run, run) };
      pendingByOwner.set(userId, batch);
      return batch.result;
    },
    async listSettled(userId, options) {
      if (!provider.isReady()) return [];
      const value = await read(userId, { kind: 'settled', featureId, limit: options?.limit });
      return requireResult(memoryApprovalSettledResultSchema.parse(value)).records;
    },
    async listSettledPage(userId, options) {
      if (!provider.isReady()) return { records: [], frontier: null, hasMore: false };
      const value = await read(userId, { kind: 'settled_page', featureId, ...options });
      return requireResult(memoryApprovalSettledPageResultSchema.parse(value));
    },
    async readDecision(userId, proposalId) {
      if (!provider.isReady()) return { state: 'closed' };
      const value = await read(userId, { kind: 'decision', featureId, proposalId });
      return requireResult(memoryApprovalDecisionResultSchema.parse(value));
    },
  };
}
