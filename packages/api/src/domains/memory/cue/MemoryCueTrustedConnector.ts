import type { MemoryCueOpportunitySeed } from '../../cats/services/session/context/recall-opportunity-seed.js';
import { messageFrom } from '../../cats/services/stores/message-from.js';
import type { IMessageStore } from '../../cats/services/stores/ports/MessageStore.js';
import {
  catOwnedSeedSeedFromTrustedCarrier,
  deliveryDecisionSeedFromTrustedCarrier,
} from './MemoryCueTrustedCarrier.js';

export async function readTrustedConnectorMemoryCueSeeds(input: {
  entrySource: string;
  messageId: string | null;
  expectedThreadId: string;
  expectedUserId: string;
  expectedTargetCatIds?: readonly string[];
  messageStore: Pick<IMessageStore, 'getById'>;
}): Promise<MemoryCueOpportunitySeed[]> {
  if (input.entrySource !== 'connector' || !input.messageId) return [];
  const stored = await Promise.resolve(input.messageStore.getById(input.messageId));
  const from = stored ? messageFrom(stored) : null;
  if (
    !stored ||
    stored.id !== input.messageId ||
    stored.threadId !== input.expectedThreadId ||
    stored.deletedAt !== undefined ||
    stored._tombstone
  ) {
    return [];
  }
  if (stored.source?.connector === 'scheduler') {
    if (stored.userId !== 'scheduler' || from?.kind !== 'system' || stored.extra?.scheduler?.hiddenTrigger !== true) {
      return [];
    }
    const seed = catOwnedSeedSeedFromTrustedCarrier(
      stored.extra?.memoryCue?.catOwnedSeed,
      stored.id,
      input.expectedTargetCatIds ?? [],
    );
    return seed ? [seed] : [];
  }
  if (
    stored.source?.connector !== 'github-ci' ||
    stored.userId !== input.expectedUserId ||
    from?.kind !== 'external' ||
    from.connectorId !== 'github-ci'
  ) {
    return [];
  }
  const seed = deliveryDecisionSeedFromTrustedCarrier(stored.extra?.memoryCue?.deliveryDecision, stored.id);
  return seed ? [seed] : [];
}
