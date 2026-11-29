import type { InvocationEgress } from '@cat-cafe/shared';
import type { AgentMessage } from '../../../types.js';
import type { EgressTurnHandle } from './InvocationEgressMeter.js';

/**
 * Shared by a route and the invocation it runs: the invocation puts its metering handle here once it
 * has an id, and every settled reading lands in `settled`, so the route can merge it into the reply it
 * persists even when a Stop ended the stream before any terminal reached the route.
 */
export interface TurnEgressSlot {
  turn?: EgressTurnHandle;
  settled?: InvocationEgress;
  /** A settlement already ran (its result may be undefined: the turn was never observed). */
  settledOnce?: boolean;
}

/** One more reading (bounded, see snapshot) recorded on the slot; the last known value otherwise. */
export async function settleTurnEgress(slot: TurnEgressSlot): Promise<InvocationEgress | undefined> {
  if (slot.turn) {
    const egress = await slot.turn.snapshot();
    if (egress) slot.settled = egress;
    slot.settledOnce = true;
  }
  return slot.settled;
}

export function invocationEgressSystemInfo(catId: AgentMessage['catId'], egress: InvocationEgress): AgentMessage {
  return {
    type: 'system_info',
    catId,
    content: JSON.stringify({ type: 'invocation_egress', catId, egress }),
    timestamp: Date.now(),
  };
}

/**
 * F325: every terminal of a turn — a provider done, a cancellation, a host-synthesized failure — is
 * preceded by what the turn sent out, as an `invocation_egress` system_info the routes merge into the
 * reply's metadata. When the consumer stops early (a Stop breaks the route's loop), the reading is
 * settled at that moment, before the provider's own cleanup tears its processes down. Tracking ends in
 * the outer finally and never waits.
 */
export async function* withTurnEgress(
  catId: AgentMessage['catId'],
  slot: TurnEgressSlot,
  run: (slot: TurnEgressSlot) => AsyncIterable<AgentMessage>,
): AsyncIterable<AgentMessage> {
  try {
    for await (let message of run(slot)) {
      if (message.type === 'done' && slot.turn) {
        const egress = await settleTurnEgress(slot);
        if (egress) {
          yield invocationEgressSystemInfo(message.catId ?? catId, egress);
          if (message.metadata) message = { ...message, metadata: { ...message.metadata, egress } };
        }
      }
      let delivered = false;
      try {
        yield message;
        delivered = true;
      } finally {
        if (!delivered && slot.turn && !slot.settledOnce) await settleTurnEgress(slot);
      }
    }
  } finally {
    slot.turn?.end();
  }
}
