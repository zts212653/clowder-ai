import { randomUUID } from 'node:crypto';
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
  async function read(userId: string, input: MemoryApprovalReadInput) {
    const outcome = await provider.attempt(
      { operation: 'approvals.read', input },
      {
        catId: 'user',
        userId,
        threadId: 'approval-hub',
        invocationId: randomUUID(),
        memoryApprovalRead: input,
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
      const value = await read(userId, { kind: 'pending', featureId });
      return requireResult(memoryApprovalPendingResultSchema.parse(value)).records;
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
