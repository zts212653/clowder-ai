import type { InvocationEgress } from '@cat-cafe/shared';
import type { MessageMetadata } from '../../../types.js';
import { settleTurnEgress, type TurnEgressSlot } from './turn-egress-stream.js';

function egressFromSystemInfo(parsed: Record<string, unknown>): InvocationEgress | undefined {
  if (parsed.type !== 'invocation_egress' || typeof parsed.egress !== 'object' || parsed.egress === null)
    return undefined;
  const egress = parsed.egress as InvocationEgress;
  if (egress.unmeasured === true) return { unmeasured: true };
  return Number.isFinite(egress.txBytes) && Number.isFinite(egress.rxBytes) ? egress : undefined;
}

function joined(metadata: MessageMetadata | undefined, egress: InvocationEgress | undefined) {
  return egress && metadata ? { ...metadata, egress } : metadata;
}

/**
 * F325: what the turn sent out joins the reply's existing metadata (its model, account and usage stay as
 * they are). A reply with no metadata has no usage line to carry it, so nothing is invented for it.
 */
export function withInvocationEgress(
  metadata: MessageMetadata | undefined,
  parsed: Record<string, unknown>,
): MessageMetadata | undefined {
  return joined(metadata, egressFromSystemInfo(parsed));
}

/**
 * At the route's commit point: the slot's settled reading, or one taken now (bounded) when the stream
 * ended without a terminal the route consumed — the Stop case.
 */
export async function withSettledTurnEgress(
  metadata: MessageMetadata | undefined,
  slot: TurnEgressSlot,
): Promise<MessageMetadata | undefined> {
  if (!metadata || !slot.turn) return joined(metadata, slot.settled);
  return joined(metadata, slot.settledOnce ? slot.settled : await settleTurnEgress(slot));
}
