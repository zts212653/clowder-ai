import type { TurnExecutionRecord } from '../../stores/ports/TurnExecutionStore.js';

interface PendingProviderStop {
  invocationId: string;
  confirmation: () => Promise<number | undefined>;
  settle: (verifiedAt: number) => Promise<TurnExecutionRecord | undefined>;
  settleMemberReceipt?: (responseMessageId: string) => Promise<void>;
}

/** Host-only handoff to the Queue; none of these callbacks are included in wire events. */
export const pendingProviderStops = new WeakMap<object, PendingProviderStop>();
