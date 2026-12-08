import type { DeliveredWriteOpportunityRecordV1, WriteOpportunityRefV1 } from '@cat-cafe/shared';
import {
  validateWriteOpportunityRef,
  type WriteOpportunityDeliveryStore,
  type WriteOpportunityRefRejectionReason,
} from './WriteOpportunityDeliveryStore.js';
import type { WriteOpportunityTerminalLedger } from './WriteOpportunityTerminalLedger.js';

export type WriteOpportunityDispositionBindingRejectionReason =
  | WriteOpportunityRefRejectionReason
  | 'write_opportunity_evidence_unavailable'
  | 'write_opportunity_ref_required'
  | 'write_opportunity_terminal_authority_unavailable'
  | 'write_opportunity_lineage_invalidated';

export type WriteOpportunityDispositionBinding =
  | { readonly status: 'absent' }
  | { readonly status: 'resolved'; readonly record: DeliveredWriteOpportunityRecordV1 }
  | { readonly status: 'rejected'; readonly reason: WriteOpportunityDispositionBindingRejectionReason };

const CALLBACK_PROOF_WAIT_MS = 2_000;

type PendingProof = {
  refs: readonly WriteOpportunityRefV1[];
  signal: AbortSignal;
  settled: Promise<boolean>;
};
const invokingProofs = new Map<string, PendingProof>();

function invocationKey(ownerUserId: string, invocationId: string) {
  return JSON.stringify([ownerUserId, invocationId]);
}

/** Keep an early callback waiting for the exact generation's durable delivery record. */
export function holdWriteOpportunityDelivery(input: {
  ownerUserId: string;
  invocationId: string;
  refs: readonly WriteOpportunityRefV1[];
  signal: AbortSignal;
}) {
  const key = invocationKey(input.ownerUserId, input.invocationId);
  let settle!: (confirmed: boolean) => void;
  const settled = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  const pending: PendingProof = { refs: input.refs, signal: input.signal, settled };
  invokingProofs.set(key, pending);
  return {
    settle,
    release() {
      settle(false);
      if (invokingProofs.get(key) === pending) invokingProofs.delete(key);
    },
  };
}

async function awaitActiveDelivery(
  pending: PendingProof,
  ref: WriteOpportunityRefV1 | undefined,
  signal?: AbortSignal,
) {
  if (
    ref &&
    !pending.refs.some(
      (candidate) =>
        candidate.opportunityId === ref.opportunityId &&
        candidate.dedupeLineage === ref.dedupeLineage &&
        candidate.generation === ref.generation,
    )
  )
    return false;
  const timeout = AbortSignal.timeout(CALLBACK_PROOF_WAIT_MS);
  const lifetime = AbortSignal.any(signal ? [signal, pending.signal, timeout] : [pending.signal, timeout]);
  if (lifetime.aborted) return false;
  return new Promise<boolean>((resolve) => {
    const finish = (confirmed: boolean) => {
      lifetime.removeEventListener('abort', abort);
      resolve(confirmed && !lifetime.aborted);
    };
    const abort = () => finish(false);
    lifetime.addEventListener('abort', abort, { once: true });
    void pending.settled.then(finish);
  });
}

/**
 * Bind one tool disposition to server-held F296 delivery evidence.
 *
 * A missing ref is accepted only when the invocation received no write opportunity. This keeps the
 * ordinary F276 tools backward compatible without allowing a cat-visible opportunity to evaporate
 * through the legacy unattributed path. Multiple delivered opportunities remain unambiguous because
 * the caller must name the exact identity triple and every field is re-derived here.
 */
export async function resolveWriteOpportunityDispositionBinding(input: {
  readonly store?: WriteOpportunityDeliveryStore;
  readonly terminalLedger?: WriteOpportunityTerminalLedger;
  readonly ref?: WriteOpportunityRefV1;
  readonly ownerUserId: string;
  readonly invocationId: string;
  readonly now: number;
  readonly signal?: AbortSignal;
}): Promise<WriteOpportunityDispositionBinding> {
  const pending = invokingProofs.get(invocationKey(input.ownerUserId, input.invocationId));
  const unavailable = { status: 'rejected', reason: 'write_opportunity_evidence_unavailable' } as const;
  if (!input.store) return input.ref || pending ? unavailable : { status: 'absent' };
  if (input.signal?.aborted) return unavailable;
  if (!input.ref) {
    const refRequired = { status: 'rejected', reason: 'write_opportunity_ref_required' } as const;
    const delivered = await input.store.listInvocationOpportunityIds(input.ownerUserId, input.invocationId);
    if (delivered.length) return refRequired;
    if (pending) {
      if (!(await awaitActiveDelivery(pending, undefined, input.signal))) return unavailable;
      const current = await input.store.listInvocationOpportunityIds(input.ownerUserId, input.invocationId);
      return current.length ? refRequired : unavailable;
    }
    return { status: 'absent' };
  }
  let now = input.now;
  let record = await input.store.get(input.ownerUserId, input.ref.opportunityId);
  if ((!record || record.invocationId !== input.invocationId) && pending) {
    const waitingSince = Date.now();
    if (!(await awaitActiveDelivery(pending, input.ref, input.signal))) return unavailable;
    record = await input.store.get(input.ownerUserId, input.ref.opportunityId);
    now += Date.now() - waitingSince;
  }
  const validation = validateWriteOpportunityRef({
    ref: input.ref,
    record,
    ownerUserId: input.ownerUserId,
    invocationId: input.invocationId,
    now,
  });
  if (validation.status === 'rejected') return { status: 'rejected', reason: validation.reason };
  if (!input.terminalLedger) return { status: 'resolved', record: validation.record };
  try {
    const states = await input.terminalLedger.readLineageStates(input.ownerUserId, [validation.record.dedupeLineage]);
    const state = states.get(validation.record.dedupeLineage);
    if (state?.invalidatedReason) {
      return { status: 'rejected', reason: 'write_opportunity_lineage_invalidated' };
    }
  } catch {
    return { status: 'rejected', reason: 'write_opportunity_terminal_authority_unavailable' };
  }
  return { status: 'resolved', record: validation.record };
}
