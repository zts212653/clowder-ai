import { randomUUID } from 'node:crypto';
import {
  type EntityProposalReadDispatch,
  entityProposalMatchResultSchema,
  entityProposalViewsSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import {
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';

export function createEntityProposalReader(provider: Pick<MemoryPluginHost, 'attempt'>) {
  async function read(ownerUserId: string, request: EntityProposalReadDispatch) {
    const outcome = await provider.attempt(request, {
      userId: ownerUserId,
      catId: 'user',
      threadId: 'default',
      invocationId: randomUUID(),
      ownerAuthProvenance: 'strict',
      async assertCurrent() {},
    });
    if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
    return outcome.value;
  }
  return {
    async listByTarget(ownerUserId: string, entityId: string) {
      const result = entityProposalViewsSchema.safeParse(
        await read(ownerUserId, {
          operation: 'entity.proposals.by_target',
          input: { entityId },
        }),
      );
      if (!result.success) throw new MemoryProviderCallError('unknown');
      return result.data;
    },
    async findExact(ownerUserId: string, phrase: string, state: 'pending' | 'rejected') {
      const result = entityProposalMatchResultSchema.safeParse(
        await read(ownerUserId, {
          operation: 'entity.proposals.match',
          input: { phrase, state },
        }),
      );
      if (!result.success) throw new MemoryProviderCallError('unknown');
      return result.data.proposalId;
    },
  };
}
