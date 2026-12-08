import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type DeferredPersonMemoryReceipt,
  type DeferredWriteOpportunityReceiptV1,
  type DeliveredWriteOpportunityRecordV1,
  type WriteOpportunityLineageV1,
  type WriteOpportunityRefV1,
  writeOpportunityGenerationId,
} from '@cat-cafe/shared';
import {
  type MemoryPeopleOpportunityPort,
  type PeopleOpportunityBinding,
  type PeopleOpportunityDisposition,
  peopleOpportunityBindingRequestSchema,
  peopleOpportunityBindingSchema,
  peopleOpportunityDispositionSchema,
  peopleOpportunityInvalidationSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { AsrPersonMemoryContractTrial } from '../../../../memory/people/AsrPersonMemoryContractTrial.js';
import type { PersonMemoryStore, StoredPersonMemoryCandidate } from '../../../../memory/people/PersonMemoryStore.js';
import type { WriteOpportunityDeliveryStore } from '../../../../memory/people/WriteOpportunityDeliveryStore.js';
import { resolveWriteOpportunityDispositionBinding } from '../../../../memory/people/WriteOpportunityDispositionBinding.js';
import {
  WriteOpportunityTerminalConflictError,
  type WriteOpportunityTerminalLedger,
} from '../../../../memory/people/WriteOpportunityTerminalLedger.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { createDeferredDisposeAuthority, type DeferredDisposeReceiptStore } from './memory-people-deferred-dispose.js';

type ReceiptClaim = { receiptId: string; claimId: string };
export type MemoryPeopleOpportunityScope = { ref?: WriteOpportunityRefV1; signal?: AbortSignal } & (
  | { kind: 'propose'; proposalId: string; sourceMessageId: string; deferredReceipt?: ReceiptClaim }
  | {
      kind: 'defer';
      receiptId: string;
      sourceMessageId: string;
      clientRequestId: string;
      reentryReceipt?: ReceiptClaim;
    }
  | {
      kind: 'abstain';
      reasonCode: string;
      deferredDisposition?: ReceiptClaim & {
        disposition: 'awaiting_confirmation' | 'insufficient_evidence';
        sourceMessageId: string;
      };
    }
);

interface OpportunityProof {
  proofRef: string;
  recordedAt: number;
  record: DeliveredWriteOpportunityRecordV1;
  lineage: WriteOpportunityLineageV1;
  scope: MemoryPeopleOpportunityScope;
  receipt?: DeferredWriteOpportunityReceiptV1;
  invalidated?: true;
  journaled?: true;
}
const ACCESS_DENIED = 'memory_people_opportunity_access_denied';

function lineageOf(record: WriteOpportunityLineageV1): WriteOpportunityLineageV1 {
  const { reflexId, reflexVersion, opportunityId, dedupeLineage, generation } = record;
  return { reflexId, reflexVersion, opportunityId, dedupeLineage, generation };
}

function matchesActor(record: DeliveredWriteOpportunityRecordV1, caller: PluginCallContext) {
  return (
    record.ownerUserId === caller.userId &&
    record.invocationId === caller.invocationId &&
    record.consumerCatId === caller.catId &&
    record.threadId === caller.threadId
  );
}

function dispositionInput(
  proof: OpportunityProof,
  output:
    | {
        kind: 'abstain';
        reasonCode: string;
        deferredDisposition?: ReceiptClaim & {
          disposition: 'awaiting_confirmation' | 'insufficient_evidence';
          sourceMessageId: string;
        };
      }
    | { kind: 'propose'; proposalId: string }
    | { kind: 'defer'; receiptId: string },
) {
  const facts = {
    v: 1,
    opportunityId: proof.record.opportunityId,
    generation: proof.record.generation,
    recordedAt: proof.recordedAt,
  };
  if (output.kind === 'abstain') return { ...facts, disposition: 'abstain', reasonCode: output.reasonCode };
  if (output.kind === 'propose')
    return {
      ...facts,
      disposition: 'propose',
      destination: { proposalContract: 'F276.CaptureCandidate.v1', proposalId: output.proposalId },
    };
  return {
    ...facts,
    disposition: 'defer',
    destination: { receiptContract: 'StandingReflex.DeferredWriteOpportunityReceipt.v1', receiptId: output.receiptId },
  };
}

/** Host-authorized F296 binding and terminal journal for the exact callback. */
export function createMemoryPeopleOpportunity(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  readScope(caller: PluginCallContext): MemoryPeopleOpportunityScope | undefined;
  personMemoryStore?: Pick<PersonMemoryStore, 'getCandidateForOwner'>;
  deferredReceipts?: DeferredDisposeReceiptStore;
  deliveryStore?: WriteOpportunityDeliveryStore;
  terminalLedger?: WriteOpportunityTerminalLedger;
  now?: () => number;
}) {
  const { personMemoryStore, deferredReceipts, deliveryStore, terminalLedger, now = Date.now } = options;
  const proofs = new WeakMap<PluginCallContext, OpportunityProof>();
  const absent = new WeakMap<PluginCallContext, MemoryPeopleOpportunityScope>();

  function scopedCaller() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller && options.readScope(caller);
    if (!caller || !scope || caller.catId === 'user') throw new Error(ACCESS_DENIED);
    const trigger = caller.originTriggerMessageId ?? caller.a2aTriggerMessageId;
    if (scope.kind !== 'abstain' && scope.sourceMessageId !== trigger) throw new Error(ACCESS_DENIED);
    if (scope.kind === 'defer') {
      const canonical =
        scope.reentryReceipt?.receiptId ??
        `deferred_person_${createHash('sha256').update([caller.userId, caller.catId, scope.clientRequestId].join('\0')).digest('hex').slice(0, 32)}`;
      if (scope.receiptId !== canonical) throw new Error(ACCESS_DENIED);
    }
    scope.signal?.throwIfAborted();
    return { caller, scope };
  }

  async function assertCurrent(caller: PluginCallContext, signal?: AbortSignal, write = false) {
    await caller.assertCurrent();
    signal?.throwIfAborted();
    if (write) caller.assertWriteCurrent?.();
    options.assertActivation();
  }

  const deferredDispose = createDeferredDisposeAuthority({
    store: deferredReceipts,
    scopedCaller,
    assertCurrent,
    now,
    async hasJournaledProof(caller, scope, proofRef) {
      const proof = proofs.get(caller);
      if (proof?.scope !== scope || proof.proofRef !== proofRef || !proof.journaled || !terminalLedger) return false;
      const { dedupeLineage, generation } = proof.lineage;
      const state = (await terminalLedger.readLineageStates(caller.userId, [dedupeLineage])).get(dedupeLineage);
      return !state?.invalidatedReason && state?.terminalGenerations.get(generation) === 'abstain';
    },
  });

  function scopedProof(caller: PluginCallContext, scope: MemoryPeopleOpportunityScope, proofRef: string) {
    const proof = proofs.get(caller);
    if (proof?.proofRef !== proofRef || proof.scope !== scope) throw new Error(ACCESS_DENIED);
    return proof;
  }

  function allowsLineage(caller: PluginCallContext, lineage?: WriteOpportunityLineageV1) {
    if (currentPluginCallContext(options.pluginInstanceId) !== caller) return false;
    options.assertActivation();
    const scope = options.readScope(caller);
    if (!scope) return lineage === undefined;
    if (scope.kind !== 'propose' || scope.signal?.aborted) return false;
    const proof = proofs.get(caller);
    return proof
      ? proof.scope === scope && !proof.invalidated && isDeepStrictEqual(proof.lineage, lineage)
      : lineage === undefined && absent.get(caller) === scope;
  }

  function allowsDeferredAbsent(caller: PluginCallContext) {
    if (currentPluginCallContext(options.pluginInstanceId) !== caller) return false;
    options.assertActivation();
    const scope = options.readScope(caller);
    return scope?.kind === 'defer' && !scope.signal?.aborted && absent.get(caller) === scope;
  }

  function deferredProof(caller: PluginCallContext, receiptId: string, proofRef?: string) {
    if (currentPluginCallContext(options.pluginInstanceId) !== caller) return undefined;
    options.assertActivation();
    const proof = proofs.get(caller);
    if (
      proof?.scope.kind !== 'defer' ||
      proof.scope !== options.readScope(caller) ||
      proof.scope.signal?.aborted ||
      proof.scope.receiptId !== receiptId ||
      !proof.receipt ||
      (proofRef !== undefined && proofRef !== proof.proofRef)
    )
      return undefined;
    return {
      proofRef: proof.proofRef,
      recordedAt: proof.recordedAt,
      lineage: proof.lineage,
      receipt: proof.receipt,
      invalidated: proof.invalidated === true,
    };
  }

  function allowsDeferredProposal(caller: PluginCallContext, receipt: DeferredPersonMemoryReceipt) {
    if (currentPluginCallContext(options.pluginInstanceId) !== caller) return false;
    options.assertActivation();
    const scope = options.readScope(caller);
    if (
      scope?.kind !== 'propose' ||
      scope.signal?.aborted ||
      !scope.deferredReceipt ||
      receipt.receiptId !== scope.deferredReceipt.receiptId ||
      receipt.ownerUserId !== caller.userId ||
      receipt.claimId !== scope.deferredReceipt.claimId ||
      receipt.state !== 'claimed' ||
      (receipt.claimUntil ?? 0) <= now() ||
      receipt.processorCatId !== caller.catId ||
      receipt.processorInvocationId !== caller.invocationId ||
      receipt.processingThreadId !== caller.threadId ||
      receipt.processingMessageId !== scope.sourceMessageId ||
      !receipt.originMessageRef
    )
      return false;
    const earlier = receipt.writeOpportunityReceipt;
    const oldLineage = receipt.writeOpportunityLineage;
    if (!scope.ref) return absent.get(caller) === scope && !earlier && !oldLineage;
    const proof = proofs.get(caller);
    if (!proof || proof.invalidated || !earlier || !oldLineage || proof.scope !== scope) return false;
    const { record, lineage } = proof;
    return (
      earlier.receiptId === receipt.receiptId &&
      isDeepStrictEqual(lineageOf(earlier), oldLineage) &&
      oldLineage.dedupeLineage === lineage.dedupeLineage &&
      oldLineage.reflexId === lineage.reflexId &&
      oldLineage.reflexVersion === lineage.reflexVersion &&
      oldLineage.generation + 1 === lineage.generation &&
      lineage.opportunityId === writeOpportunityGenerationId(lineage.dedupeLineage, lineage.generation) &&
      earlier.eligibleAt <= record.presentedAt &&
      earlier.expiresAt === record.expiresAt &&
      earlier.rearmPredicate === record.rearmPredicate &&
      earlier.destinationProposalContract === record.destinationProposalContract &&
      isDeepStrictEqual(earlier.sourceRefs, record.sourceRefs)
    );
  }

  function lookupBinding(caller: PluginCallContext, scope: MemoryPeopleOpportunityScope, recordedAt: number) {
    if (scope.kind === 'defer' && scope.ref && (!deliveryStore || !terminalLedger))
      return { status: 'rejected', reason: 'write_opportunity_durable_authority_unavailable' } as const;
    return resolveWriteOpportunityDispositionBinding({
      store: deliveryStore,
      terminalLedger,
      ref: scope.ref,
      ownerUserId: caller.userId,
      invocationId: caller.invocationId,
      now: recordedAt,
      signal: scope.signal,
    });
  }

  async function hasCurrentEvidence(caller: PluginCallContext, proof: OpportunityProof) {
    const current = await lookupBinding(caller, proof.scope, proof.recordedAt);
    return current.status === 'resolved' && isDeepStrictEqual(current.record, proof.record);
  }

  async function anchoredProposalReplay(
    caller: PluginCallContext,
    proof: OpportunityProof,
    candidate: StoredPersonMemoryCandidate,
  ) {
    if (candidate.state === 'staged' || candidate.publication.state !== 'anchored' || !terminalLedger) return false;
    const { envelope } = candidate.publication;
    if (
      envelope.ownerUserId !== caller.userId ||
      envelope.requesterCatId !== caller.catId ||
      envelope.canonicalProposalId !== candidate.candidateId ||
      envelope.approvalCardRef.threadId !== caller.threadId ||
      !isDeepStrictEqual(envelope.originRef, candidate.sourceMessageRef)
    )
      return false;
    const { dedupeLineage, generation } = proof.lineage;
    const state = (await terminalLedger.readLineageStates(caller.userId, [dedupeLineage])).get(dedupeLineage);
    return !state?.invalidatedReason && state?.terminalGenerations.get(generation) === 'propose';
  }

  async function preparedProposal(caller: PluginCallContext, proof: OpportunityProof, proposalId: string) {
    const scope = proof.scope;
    if (scope.kind !== 'propose' || scope.proposalId !== proposalId) return false;
    const candidate = await personMemoryStore?.getCandidateForOwner(caller.userId, proposalId);
    if (
      !candidate ||
      candidate.ownerUserId !== caller.userId ||
      candidate.requesterCatId !== caller.catId ||
      candidate.candidateId !== proposalId ||
      candidate.deferredReceiptId !== scope.deferredReceipt?.receiptId ||
      !isDeepStrictEqual(candidate.writeOpportunityLineage, proof.lineage)
    )
      return false;
    const staged = candidate.state === 'staged' && candidate.publication.state === 'staged';
    if (!scope.deferredReceipt) {
      if (
        candidate.sourceMessageRef.threadId !== caller.threadId ||
        candidate.sourceMessageRef.messageId !== scope.sourceMessageId
      )
        return false;
      return staged || anchoredProposalReplay(caller, proof, candidate);
    }
    return preparedDeferredProposal(caller, proof, candidate, scope.deferredReceipt, staged);
  }

  async function preparedDeferredProposal(
    caller: PluginCallContext,
    proof: OpportunityProof,
    candidate: StoredPersonMemoryCandidate,
    claim: ReceiptClaim,
    staged: boolean,
  ) {
    const receipt = await deferredReceipts?.get(caller.userId, claim.receiptId);
    if (!staged) {
      const prior = receipt?.writeOpportunityLineage;
      return (
        receipt?.state === 'proposed' &&
        receipt.ownerUserId === caller.userId &&
        receipt.receiptId === claim.receiptId &&
        receipt.proposalId === candidate.candidateId &&
        prior?.dedupeLineage === proof.lineage.dedupeLineage &&
        prior.reflexId === proof.lineage.reflexId &&
        prior.reflexVersion === proof.lineage.reflexVersion &&
        prior.generation + 1 === proof.lineage.generation &&
        (await anchoredProposalReplay(caller, proof, candidate))
      );
    }
    return (
      !!receipt &&
      allowsDeferredProposal(caller, receipt) &&
      candidate.deferredReceiptClaimId === receipt.claimId &&
      candidate.deferredReceiptProcessorInvocationId === caller.invocationId &&
      isDeepStrictEqual(candidate.sourceMessageRef, receipt.originMessageRef)
    );
  }

  async function preparedDefer(caller: PluginCallContext, proof: OpportunityProof, receiptId: string) {
    const scope = proof.scope;
    if (scope.kind !== 'defer' || scope.receiptId !== receiptId || !proof.receipt) return false;
    const receipt = await deferredReceipts?.get(caller.userId, receiptId);
    const stored = receipt?.writeOpportunityReceipt;
    if (
      !receipt ||
      receipt.ownerUserId !== caller.userId ||
      receipt.receiptId !== receiptId ||
      !isDeepStrictEqual(receipt.writeOpportunityLineage, proof.lineage) ||
      !stored ||
      stored.eligibleAt <= proof.record.presentedAt ||
      stored.eligibleAt > proof.receipt.eligibleAt ||
      !isDeepStrictEqual(stored, { ...proof.receipt, eligibleAt: stored.eligibleAt })
    )
      return false;
    // A rearm preserves the original origin. Its exact claim/current processor was required by the native rearm CAS.
    if (scope.reentryReceipt) return scope.reentryReceipt.receiptId === receiptId;
    return (
      receipt.requesterCatId === caller.catId &&
      receipt.invocationId === caller.invocationId &&
      receipt.originMessageRef?.threadId === caller.threadId &&
      receipt.originMessageRef.messageId === scope.sourceMessageId
    );
  }

  function deferReceiptFor(proof: OpportunityProof, receiptId: string) {
    const disposition = new AsrPersonMemoryContractTrial().recordDeliveredDisposition(
      proof.record,
      dispositionInput(proof, { kind: 'defer', receiptId }),
    );
    if (disposition.status === 'rejected') return { rejected: disposition.reason };
    return disposition.receipt ? { receipt: disposition.receipt } : { rejected: 'invalid_disposition' };
  }

  function bindDelivered(
    caller: PluginCallContext,
    scope: MemoryPeopleOpportunityScope,
    record: DeliveredWriteOpportunityRecordV1,
    recordedAt: number,
  ): PeopleOpportunityBinding {
    const existing = proofs.get(caller);
    if (existing && (existing.scope !== scope || existing.invalidated || !isDeepStrictEqual(existing.record, record)))
      return { status: 'rejected', reason: 'write_opportunity_lineage_invalidated' };
    const proof: OpportunityProof = existing ?? {
      proofRef: randomUUID(),
      scope,
      recordedAt,
      record,
      lineage: lineageOf(record),
    };
    if (!existing && scope.kind === 'defer') {
      const minted = deferReceiptFor(proof, scope.receiptId);
      if (!minted.receipt) return { status: 'rejected', reason: minted.rejected };
      proof.receipt = minted.receipt;
    }
    const result = peopleOpportunityBindingSchema.parse({
      status: 'resolved',
      proofRef: proof.proofRef,
      recordedAt: proof.recordedAt,
      record: proof.record,
    });
    proofs.set(caller, proof);
    return result;
  }

  async function preparedAbstention(caller: PluginCallContext, proof: OpportunityProof, reasonCode: string) {
    const { scope, lineage } = proof;
    if (scope.kind !== 'abstain' || scope.reasonCode !== reasonCode) return false;
    if (!scope.deferredDisposition) return true;
    return deferredDispose.matchesNext(caller, scope, lineage) && deferredDispose.hasCurrentClaim(caller, scope);
  }

  async function dispositionRejection(
    caller: PluginCallContext,
    proof: OpportunityProof,
    input: PeopleOpportunityDisposition,
  ) {
    switch (input.kind) {
      case 'propose':
        if (!(await preparedProposal(caller, proof, input.proposalId))) return 'invalid_disposition';
        break;
      case 'defer':
        return (await preparedDefer(caller, proof, input.receiptId)) ? undefined : 'invalid_disposition';
      case 'abstain':
        if (!(await preparedAbstention(caller, proof, input.reasonCode))) return 'invalid_disposition';
        break;
    }
    const result = new AsrPersonMemoryContractTrial().recordDeliveredDisposition(
      proof.record,
      dispositionInput(proof, input),
    );
    return result.status === 'rejected' ? result.reason : undefined;
  }

  const port: MemoryPeopleOpportunityPort = {
    bindDeferredDispose: deferredDispose.bindDeferredDispose,
    applyDeferredDispose: deferredDispose.applyDeferredDispose,
    async bindOpportunity(value): Promise<PeopleOpportunityBinding> {
      const request = peopleOpportunityBindingRequestSchema.parse(value);
      const { caller, scope } = scopedCaller();
      if (request.kind !== scope.kind || !isDeepStrictEqual(request.ref, scope.ref)) throw new Error(ACCESS_DENIED);
      await assertCurrent(caller, scope.signal);
      const binding = await lookupBinding(caller, scope, now());
      await assertCurrent(caller, scope.signal);
      if (binding.status === 'rejected') return binding;
      const recordedAt = now();
      if (binding.status === 'absent') {
        absent.set(caller, scope);
        return { status: 'absent', recordedAt };
      }
      if (!terminalLedger) return { status: 'rejected', reason: 'write_opportunity_terminal_ledger_unavailable' };
      const { record } = binding;
      if (!matchesActor(record, caller)) return { status: 'rejected', reason: 'lineage_mismatch' };
      if (recordedAt >= record.expiresAt) return { status: 'rejected', reason: 'expired' };
      return bindDelivered(caller, scope, record, recordedAt);
    },
    async recordOpportunityDisposition(value) {
      const input = peopleOpportunityDispositionSchema.parse(value);
      const { caller, scope } = scopedCaller();
      const proof = scopedProof(caller, scope, input.proofRef);
      if (input.kind !== scope.kind) throw new Error(ACCESS_DENIED);
      await assertCurrent(caller, scope.signal);
      if (!terminalLedger) return { status: 'ledger_unavailable' };
      if (proof.invalidated || !(await hasCurrentEvidence(caller, proof)))
        return { status: 'disposition_rejected', reason: 'write_opportunity_lineage_invalidated' };
      const reason = await dispositionRejection(caller, proof, input);
      if (reason) return { status: 'disposition_rejected', reason };
      await assertCurrent(caller, scope.signal, true);
      try {
        await terminalLedger.recordTerminal({
          ownerUserId: caller.userId,
          dedupeLineage: proof.lineage.dedupeLineage,
          generation: proof.lineage.generation,
          outcome: input.kind,
          recordedAt: proof.recordedAt,
        });
      } catch (error) {
        return {
          status:
            error instanceof WriteOpportunityTerminalConflictError ? 'generation_conflict' : 'authority_unavailable',
        };
      }
      proof.journaled = true;
      await assertCurrent(caller, scope.signal);
      return { status: 'recorded' };
    },
    async invalidateOpportunity(value) {
      const input = peopleOpportunityInvalidationSchema.parse(value);
      const { caller, scope } = scopedCaller();
      const proof = scopedProof(caller, scope, input.proofRef);
      if (proof.scope.kind !== 'defer' || !terminalLedger || !deliveryStore) return false;
      await assertCurrent(caller, scope.signal);
      if (
        !proof.invalidated &&
        (!(await hasCurrentEvidence(caller, proof)) || !(await preparedDefer(caller, proof, proof.scope.receiptId)))
      )
        return false;
      await assertCurrent(caller, scope.signal, true);
      try {
        if (!proof.invalidated) {
          await terminalLedger.recordInvalidated({
            ownerUserId: caller.userId,
            dedupeLineage: proof.lineage.dedupeLineage,
            reason: input.reason,
            recordedAt: now(),
          });
          proof.invalidated = true;
        }
        await assertCurrent(caller, scope.signal, true);
        await deliveryStore.purgeLineage(caller.userId, proof.lineage.dedupeLineage);
      } catch {
        return false;
      }
      return true;
    },
  };

  return { port, allowsLineage, allowsDeferredProposal, allowsDeferredAbsent, deferredProof };
}
