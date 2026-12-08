import { isDeepStrictEqual } from 'node:util';
import {
  createCatId,
  type DeferredPersonMemoryReceipt,
  type WriteOpportunityLineageV1,
  writeOpportunityGenerationId,
} from '@cat-cafe/shared';
import {
  applyDeferredDisposeSchema,
  bindDeferredDisposeSchema,
  type MemoryPeopleOpportunityPort,
} from '@clowder-ai/plugin-memory-contract/people';
import type { DeferredPersonMemoryReceiptStore } from '../../../../memory/DeferredPersonMemoryReceiptStore.js';
import type { PluginCallContext } from '../../../carrier/plugin-call-context.js';
import type { MemoryPeopleOpportunityScope } from './memory-people-opportunity.js';

export type DeferredDisposeReceiptStore = Pick<DeferredPersonMemoryReceiptStore, 'get'> &
  Partial<Pick<DeferredPersonMemoryReceiptStore, 'bindProcessorInvocation' | 'disposeClaim'>>;

type AbstentionScope = Extract<MemoryPeopleOpportunityScope, { kind: 'abstain' }>;
type DeferredDisposition = NonNullable<AbstentionScope['deferredDisposition']>;
type ClerkDisposition = Pick<DeferredDisposition, 'receiptId' | 'claimId' | 'disposition'>;

interface ClaimGrant {
  scope: AbstentionScope;
  request: DeferredDisposition;
  lineage?: WriteOpportunityLineageV1;
  boundAt: number;
}

const ACCESS_DENIED = 'memory_people_opportunity_access_denied';
const CLERK_ABSTENTION = 'insufficient_owner_evidence';

function matchesClaim(
  receipt: DeferredPersonMemoryReceipt | null,
  caller: PluginCallContext,
  request: DeferredDisposition,
  at: number,
): receipt is DeferredPersonMemoryReceipt {
  return (
    receipt?.state === 'claimed' &&
    receipt.ownerUserId === caller.userId &&
    receipt.receiptId === request.receiptId &&
    receipt.claimId === request.claimId &&
    (receipt.claimUntil ?? 0) > at &&
    receipt.processorCatId === caller.catId &&
    receipt.processingThreadId === caller.threadId &&
    receipt.processorInvocationId === caller.invocationId &&
    receipt.processingMessageId === request.sourceMessageId
  );
}

export function createDeferredDisposeAuthority(options: {
  store?: DeferredDisposeReceiptStore;
  scopedCaller(): { caller: PluginCallContext; scope: MemoryPeopleOpportunityScope };
  assertCurrent(caller: PluginCallContext, signal?: AbortSignal, write?: boolean): Promise<void>;
  hasJournaledProof(caller: PluginCallContext, scope: AbstentionScope, proofRef: string): Promise<boolean>;
  now(): number;
}) {
  const { store, scopedCaller, assertCurrent, hasJournaledProof, now } = options;
  const grants = new WeakMap<PluginCallContext, ClaimGrant>();

  function admitted(request: ClerkDisposition) {
    const { caller, scope } = scopedCaller();
    const bound = scope.kind === 'abstain' ? scope.deferredDisposition : undefined;
    if (
      scope.kind !== 'abstain' ||
      scope.reasonCode !== CLERK_ABSTENTION ||
      !bound ||
      bound.sourceMessageId !== (caller.originTriggerMessageId ?? caller.a2aTriggerMessageId) ||
      bound.receiptId !== request.receiptId ||
      bound.claimId !== request.claimId ||
      bound.disposition !== request.disposition
    )
      throw new Error(ACCESS_DENIED);
    return { caller, scope, request: bound };
  }

  function currentGrant(caller: PluginCallContext, scope: AbstentionScope) {
    const grant = grants.get(caller);
    return grant?.scope === scope ? grant : undefined;
  }

  function matchesNext(caller: PluginCallContext, scope: AbstentionScope, next: WriteOpportunityLineageV1) {
    const lineage = currentGrant(caller, scope)?.lineage;
    return (
      !!lineage &&
      next.reflexId === lineage.reflexId &&
      next.reflexVersion === lineage.reflexVersion &&
      next.dedupeLineage === lineage.dedupeLineage &&
      next.generation === lineage.generation + 1 &&
      next.opportunityId === writeOpportunityGenerationId(lineage.dedupeLineage, next.generation)
    );
  }

  async function hasCurrentClaim(caller: PluginCallContext, scope: AbstentionScope) {
    const grant = currentGrant(caller, scope);
    if (!grant || !store) return false;
    const { request, lineage, boundAt } = grant;
    const receipt = await store.get(caller.userId, request.receiptId);
    return (
      matchesClaim(receipt, caller, request, boundAt) && isDeepStrictEqual(receipt.writeOpportunityLineage, lineage)
    );
  }

  const bindDeferredDispose: NonNullable<MemoryPeopleOpportunityPort['bindDeferredDispose']> = async (value) => {
    const { caller, scope, request } = admitted(bindDeferredDisposeSchema.parse(value));
    if (!store?.bindProcessorInvocation) return { status: 'conflict' };
    await assertCurrent(caller, scope.signal, true);
    const boundAt = now();
    const result = await store.bindProcessorInvocation({
      ownerUserId: caller.userId,
      receiptId: request.receiptId,
      claimId: request.claimId,
      processorCatId: createCatId(caller.catId),
      processingThreadId: caller.threadId,
      processingMessageId: request.sourceMessageId,
      processorInvocationId: caller.invocationId,
      now: boundAt,
    });
    if (!('receipt' in result) || !matchesClaim(result.receipt, caller, request, boundAt))
      return { status: 'conflict' };
    await assertCurrent(caller, scope.signal);
    const { writeOpportunityLineage: lineage } = result.receipt;
    grants.set(caller, { scope, request, boundAt, lineage });
    return { status: 'bound', ...(lineage && { lineage }) };
  };

  const applyDeferredDispose: NonNullable<MemoryPeopleOpportunityPort['applyDeferredDispose']> = async (value) => {
    const parsed = applyDeferredDisposeSchema.parse(value);
    const { caller, scope, request } = admitted(parsed);
    const grant = currentGrant(caller, scope);
    if (!grant || !store?.disposeClaim) return { status: 'conflict' };
    const { lineage, boundAt } = grant;
    const { proofRef } = parsed;
    await assertCurrent(caller, scope.signal);
    const valid = lineage
      ? proofRef !== undefined && (await hasJournaledProof(caller, scope, proofRef))
      : proofRef === undefined && scope.ref === undefined;
    if (!valid) return { status: 'conflict' };
    await assertCurrent(caller, scope.signal, true);
    const result = await store.disposeClaim({
      ownerUserId: caller.userId,
      receiptId: request.receiptId,
      claimId: request.claimId,
      processorCatId: createCatId(caller.catId),
      processingThreadId: caller.threadId,
      processorInvocationId: caller.invocationId,
      disposition: request.disposition,
      now: boundAt,
    });
    if ('receipt' in result) grants.delete(caller);
    return { status: result.outcome };
  };

  return { bindDeferredDispose, applyDeferredDispose, matchesNext, hasCurrentClaim };
}
