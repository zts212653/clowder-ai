import { createHash } from 'node:crypto';
import type { RecallScopeV1 } from '@cat-cafe/shared';
import type { CueInvocationSeed } from '@clowder-ai/plugin-memory-contract/cue';
import { contextEpochScopeKey } from './ContextEpochOwner.js';

export type MemoryCueOpportunitySeed = CueInvocationSeed;

export function memoryCueOpportunityId(
  seed: MemoryCueOpportunitySeed,
  scope: RecallScopeV1,
  consumerCatId?: string,
): string {
  const contextSource = seed.kind === 'fresh_context_sources' || seed.kind === 'authorized_task_sources';
  const identity = contextSource
    ? [
        seed.kind,
        contextEpochScopeKey({ userId: scope.ownerUserId, catId: consumerCatId ?? '', threadId: scope.threadId }),
        seed.payload.contextEpoch,
        JSON.stringify(seed.payload.evidence),
        seed.payload.sourceMessageId,
      ]
    : [seed.kind, seed.producer, scope.threadId, JSON.stringify(seed.payload)];
  const digest = createHash('sha256').update(identity.join('\0')).digest('hex').slice(0, 40);
  return `memory-cue-opportunity-${digest}`;
}
