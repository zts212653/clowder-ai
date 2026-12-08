import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { writeOpportunityGenerationId } from '@cat-cafe/shared';

import { WriteOpportunityTerminalConflictError } from '../../../dist/domains/memory/people/WriteOpportunityTerminalLedger.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryPeopleOpportunity } from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-opportunity.js';

const ownerUserId = 'fixture-f296-owner';
const threadId = 'fixture-thread';
const catId = 'fixture-cat';
const invocationId = 'fixture-invocation';
const sourceMessageId = 'fixture-trigger';
const pluginInstanceId = 'fixture-opportunity-instance';
const now = 2_000;
const proposalId = 'person_candidate_f296_fixture';
const clientRequestId = 'fixture-defer';
const receiptId = `deferred_person_${createHash('sha256').update([ownerUserId, catId, clientRequestId].join('\0')).digest('hex').slice(0, 32)}`;
const lineageId = `write_lineage_${'1'.repeat(32)}`;
const ref = { opportunityId: writeOpportunityGenerationId(lineageId, 1), dedupeLineage: lineageId, generation: 1 };
const sourceRefs = [
  {
    artifactId: 'fixture-artifact',
    sourceRevision: `sha256:${'2'.repeat(64)}`,
    attributionRevision: `sha256:${'3'.repeat(64)}`,
    segmentStart: 1,
    segmentEnd: 8,
  },
];
const exactRecord = {
  ...ref,
  v: 1,
  ownerUserId,
  threadId,
  consumerCatId: catId,
  invocationId,
  sourceRefs,
  reflexId: 'asr-person-memory',
  reflexVersion: 1,
  eligibleAt: 1,
  presentedAt: 100,
  expiresAt: 10_000,
  rearmPredicate: 'next_eligible_owner_context_after_defer',
  destinationProposalContract: 'F276.CaptureCandidate.v1',
  generationId: `sha256:${'4'.repeat(64)}`,
  evidenceRef: 'context-delivery:fixture',
  continuityDispositionRef: 'fixture-continuity',
};

function fixture(opts = {}) {
  const states = new Map();
  const terminalWrites = [];
  const invalidations = [];
  const purged = [];
  const candidates = new Map();
  const receipts = new Map();
  const disposals = [];
  const scopes = new WeakMap();
  let record = Object.hasOwn(opts, 'record') ? opts.record : exactRecord;
  let fail;
  const clock = { time: now };
  const native = createMemoryPeopleOpportunity({
    pluginInstanceId,
    assertActivation() {},
    readScope: (caller) => scopes.get(caller),
    personMemoryStore: {
      async getCandidateForOwner(owner, id) {
        return owner === ownerUserId ? (candidates.get(id) ?? null) : null;
      },
    },
    deferredReceipts: {
      async get(owner, id) {
        return owner === ownerUserId ? (receipts.get(id) ?? null) : null;
      },
      async bindProcessorInvocation(input) {
        const receipt = receipts.get(input.receiptId);
        if (!receipt || receipt.state !== 'claimed' || receipt.claimId !== input.claimId)
          return { outcome: 'conflict' };
        receipt.processorInvocationId = input.processorInvocationId;
        return { outcome: 'bound', receipt };
      },
      async disposeClaim(input) {
        const receipt = receipts.get(input.receiptId);
        if (!receipt || receipt.state !== 'claimed') return { outcome: 'not_available' };
        disposals.push(input);
        const state = input.disposition === 'awaiting_confirmation' ? 'awaiting_confirmation' : 'not_actionable';
        receipt.state = state;
        return { outcome: state, receipt };
      },
    },
    ...(opts.noDelivery
      ? {}
      : {
          deliveryStore: {
            async get(owner, id) {
              return owner === record?.ownerUserId && id === record.opportunityId ? record : null;
            },
            async listInvocationOpportunityIds(owner, invocation) {
              return owner === record?.ownerUserId && invocation === record.invocationId ? [record.opportunityId] : [];
            },
            async purgeLineage(owner, dedupeLineage) {
              purged.push([owner, dedupeLineage]);
              record = null;
              return 1;
            },
          },
        }),
    ...(opts.noLedger
      ? {}
      : {
          terminalLedger: {
            async readLineageStates() {
              return states;
            },
            async recordInvalidated(input) {
              invalidations.push(input);
              states.set(input.dedupeLineage, { invalidatedReason: input.reason, terminalGenerations: new Map() });
            },
            async recordTerminal(input) {
              if (fail) throw fail;
              terminalWrites.push(input);
              const state = states.get(input.dedupeLineage) ?? { terminalGenerations: new Map() };
              state.terminalGenerations.set(input.generation, input.outcome);
              states.set(input.dedupeLineage, state);
            },
          },
        }),
    now: () => clock.time,
  });
  function run(scope, work, overrides = {}) {
    const caller = {
      catId,
      userId: ownerUserId,
      invocationId,
      threadId,
      originTriggerMessageId: sourceMessageId,
      async assertCurrent() {},
      ...overrides,
    };
    if (scope) scopes.set(caller, scope);
    return withPluginCallContext(pluginInstanceId, caller, () => work(caller));
  }
  return {
    ...native,
    run,
    states,
    terminalWrites,
    invalidations,
    purged,
    candidates,
    receipts,
    disposals,
    clock,
    rejectNext: (error) => {
      fail = error;
    },
    changeRecord: (value) => {
      record = value;
    },
  };
}

const proposalScope = { kind: 'propose', proposalId, sourceMessageId, ref };
const deferScope = { kind: 'defer', clientRequestId, receiptId, sourceMessageId, ref };

test('F296 Native binds one callback to its exact staged proposal and durable terminal outcome', async () => {
  const f = fixture();
  let code;
  await f.run(proposalScope, async (caller) => {
    assert.equal(f.allowsLineage(caller), false);
    await assert.rejects(f.port.bindOpportunity({ kind: 'abstain', ref }), /access_denied/);
    const bound = await f.port.bindOpportunity({ kind: 'propose', ref });
    assert.equal(bound.status, 'resolved');
    assert.equal(bound.record.evidenceRef, undefined);
    assert.equal((await f.port.bindOpportunity({ kind: 'propose', ref })).proofRef, bound.proofRef);
    code = { kind: 'propose', proofRef: bound.proofRef, proposalId };
    const lineage = { ...ref, reflexId: 'asr-person-memory', reflexVersion: 1 };
    assert.equal(f.allowsLineage(caller, lineage), true);
    assert.equal(f.allowsLineage(caller, { ...lineage, generation: 2 }), false);
    assert.deepEqual(await f.port.recordOpportunityDisposition(code), {
      status: 'disposition_rejected',
      reason: 'invalid_disposition',
    });
    f.candidates.set(proposalId, {
      candidateId: proposalId,
      ownerUserId,
      requesterCatId: catId,
      state: 'staged',
      publication: { state: 'staged' },
      sourceMessageRef: { kind: 'message', threadId, messageId: 'unrelated' },
      writeOpportunityLineage: lineage,
    });
    assert.deepEqual(await f.port.recordOpportunityDisposition(code), {
      status: 'disposition_rejected',
      reason: 'invalid_disposition',
    });
    f.candidates.get(proposalId).sourceMessageRef.messageId = sourceMessageId;
    assert.deepEqual(await f.port.recordOpportunityDisposition(code), { status: 'recorded' });
    assert.deepEqual(f.terminalWrites, [
      { ownerUserId, dedupeLineage: lineageId, generation: 1, outcome: 'propose', recordedAt: now },
    ]);
  });
  await assert.rejects(
    f.run(proposalScope, () => f.port.recordOpportunityDisposition(code)),
    /access_denied/,
  );
});

test('only canonical absent reads can authorize unbound F296 staging', async () => {
  const noRef = { ...proposalScope, ref: undefined };
  const delivered = fixture();
  await delivered.run(noRef, async (caller) => {
    assert.equal(delivered.allowsLineage(caller), false);
    assert.deepEqual(await delivered.port.bindOpportunity({ kind: 'propose' }), {
      status: 'rejected',
      reason: 'write_opportunity_ref_required',
    });
    assert.equal(delivered.allowsLineage(caller), false);
  });
  const empty = fixture({ record: null });
  await empty.run(noRef, async (caller) => {
    assert.deepEqual(await empty.port.bindOpportunity({ kind: 'propose' }), { status: 'absent', recordedAt: now });
    assert.equal(empty.allowsLineage(caller), true);
  });
  await empty.run({ ...deferScope, ref: undefined }, async (caller) => {
    assert.equal(empty.allowsDeferredAbsent(caller), false);
    assert.deepEqual(await empty.port.bindOpportunity({ kind: 'defer' }), { status: 'absent', recordedAt: now });
    assert.equal(empty.allowsDeferredAbsent(caller), true);
  });
  const missing = fixture({ noLedger: true });
  assert.deepEqual(await missing.run(proposalScope, () => missing.port.bindOpportunity({ kind: 'propose', ref })), {
    status: 'rejected',
    reason: 'write_opportunity_terminal_ledger_unavailable',
  });
  assert.deepEqual(await missing.run(deferScope, () => missing.port.bindOpportunity({ kind: 'defer', ref })), {
    status: 'rejected',
    reason: 'write_opportunity_durable_authority_unavailable',
  });
});

test('F296 defer journals only the same stored lineage and permits exact source-drift cleanup', async () => {
  const f = fixture();
  await f.run(deferScope, async (caller) => {
    const bound = await f.port.bindOpportunity({ kind: 'defer', ref });
    const proof = f.deferredProof(caller, receiptId, bound.proofRef);
    assert.ok(proof);
    assert.equal(proof.receipt.eligibleAt, now + 1);
    const result = { kind: 'defer', proofRef: bound.proofRef, receiptId };
    assert.deepEqual(await f.port.recordOpportunityDisposition(result), {
      status: 'disposition_rejected',
      reason: 'invalid_disposition',
    });
    assert.equal(await f.port.invalidateOpportunity({ proofRef: bound.proofRef, reason: 'source_corrected' }), false);
    f.receipts.set(receiptId, {
      receiptId,
      ownerUserId,
      requesterCatId: catId,
      invocationId,
      originMessageRef: { kind: 'message', threadId, messageId: sourceMessageId },
      writeOpportunityLineage: proof.lineage,
      writeOpportunityReceipt: proof.receipt,
    });
    assert.deepEqual(await f.port.recordOpportunityDisposition(result), { status: 'recorded' });
    assert.equal(f.terminalWrites[0].outcome, 'defer');
    assert.equal(await f.port.invalidateOpportunity({ proofRef: bound.proofRef, reason: 'source_corrected' }), true);
    assert.equal(f.deferredProof(caller, receiptId, bound.proofRef).invalidated, true);
    assert.deepEqual(f.purged, [[ownerUserId, lineageId]]);
    assert.deepEqual(await f.port.recordOpportunityDisposition(result), {
      status: 'disposition_rejected',
      reason: 'write_opportunity_lineage_invalidated',
    });
  });
});

test('F296 abstention honors exact callback reason and journal conflict', async () => {
  const f = fixture();
  await f.run({ kind: 'abstain', reasonCode: 'not_continuity_valued', ref }, async () => {
    const { proofRef } = await f.port.bindOpportunity({ kind: 'abstain', ref });
    assert.deepEqual(
      await f.port.recordOpportunityDisposition({ kind: 'abstain', proofRef, reasonCode: 'bad_timing' }),
      {
        status: 'disposition_rejected',
        reason: 'invalid_disposition',
      },
    );
    f.rejectNext(new WriteOpportunityTerminalConflictError(lineageId, 1, 'propose'));
    assert.deepEqual(
      await f.port.recordOpportunityDisposition({ kind: 'abstain', proofRef, reasonCode: 'not_continuity_valued' }),
      {
        status: 'generation_conflict',
      },
    );
  });
});

test('F296 defer accepts an exact durable receipt from an earlier callback retry', async () => {
  const f = fixture();
  let first;
  await f.run(deferScope, async (caller) => {
    const bound = await f.port.bindOpportunity({ kind: 'defer', ref });
    first = f.deferredProof(caller, receiptId, bound.proofRef);
    f.receipts.set(receiptId, {
      receiptId,
      ownerUserId,
      requesterCatId: catId,
      invocationId,
      originMessageRef: { kind: 'message', threadId, messageId: sourceMessageId },
      writeOpportunityLineage: first.lineage,
      writeOpportunityReceipt: first.receipt,
    });
  });
  f.clock.time += 100;
  await f.run(deferScope, async (caller) => {
    const bound = await f.port.bindOpportunity({ kind: 'defer', ref });
    const retry = f.deferredProof(caller, receiptId, bound.proofRef);
    assert.notEqual(retry.receipt.eligibleAt, first.receipt.eligibleAt);
    const input = { kind: 'defer', proofRef: bound.proofRef, receiptId };
    const staged = f.receipts.get(receiptId);
    const stored = staged.writeOpportunityReceipt;
    staged.writeOpportunityReceipt = { ...stored, sourceRefs: [{ ...stored.sourceRefs[0], segmentEnd: 9 }] };
    assert.deepEqual(await f.port.recordOpportunityDisposition(input), {
      status: 'disposition_rejected',
      reason: 'invalid_disposition',
    });
    staged.writeOpportunityReceipt = stored;
    assert.deepEqual(await f.port.recordOpportunityDisposition(input), { status: 'recorded' });
  });
  assert.equal(f.terminalWrites.length, 1);
});

test('F296 deferred proposal consumes only the authorized current claim and exact next source generation', async () => {
  const nextRef = { ...ref, generation: 2, opportunityId: writeOpportunityGenerationId(lineageId, 2) };
  const f = fixture({ record: { ...exactRecord, ...nextRef, presentedAt: 1_500 } });
  const claimId = 'fixture-claim';
  const deferredReceipt = { receiptId, claimId };
  const lineage = { ...ref, reflexId: 'asr-person-memory', reflexVersion: 1 };
  const nextLineage = { ...lineage, ...nextRef };
  const originMessageRef = { kind: 'message', threadId: 'original-thread', messageId: 'original-message' };
  const receipt = {
    receiptId,
    ownerUserId,
    claimId,
    state: 'claimed',
    claimUntil: now + 1_000,
    processorCatId: catId,
    processorInvocationId: invocationId,
    processingThreadId: threadId,
    processingMessageId: sourceMessageId,
    originMessageRef,
    writeOpportunityLineage: lineage,
    writeOpportunityReceipt: {
      ...lineage,
      v: 1,
      receiptId,
      sourceRefs,
      eligibleAt: 1_000,
      expiresAt: exactRecord.expiresAt,
      rearmPredicate: exactRecord.rearmPredicate,
      destinationProposalContract: exactRecord.destinationProposalContract,
      state: 'deferred',
    },
  };
  await f.run({ ...proposalScope, ref: nextRef, deferredReceipt }, async (caller) => {
    assert.equal(f.allowsDeferredProposal(caller, receipt), false);
    const bound = await f.port.bindOpportunity({ kind: 'propose', ref: nextRef });
    assert.equal(bound.status, 'resolved');
    assert.equal(f.allowsDeferredProposal(caller, { ...receipt, claimId: 'not-authorized' }), false);
    assert.equal(f.allowsDeferredProposal(caller, { ...receipt, processingMessageId: 'wrong-trigger' }), false);
    assert.equal(f.allowsDeferredProposal(caller, { ...receipt, claimUntil: now }), false);
    assert.equal(f.allowsDeferredProposal(caller, receipt), true);
    f.receipts.set(receiptId, receipt);
    const candidate = {
      candidateId: proposalId,
      ownerUserId,
      requesterCatId: catId,
      state: 'staged',
      publication: { state: 'staged' },
      sourceMessageRef: { kind: 'message', threadId, messageId: sourceMessageId },
      deferredReceiptId: receiptId,
      deferredReceiptClaimId: claimId,
      deferredReceiptProcessorInvocationId: invocationId,
      writeOpportunityLineage: nextLineage,
    };
    f.candidates.set(proposalId, candidate);
    const input = { kind: 'propose', proofRef: bound.proofRef, proposalId };
    assert.deepEqual(await f.port.recordOpportunityDisposition(input), {
      status: 'disposition_rejected',
      reason: 'invalid_disposition',
    });
    candidate.sourceMessageRef = originMessageRef;
    assert.deepEqual(await f.port.recordOpportunityDisposition(input), { status: 'recorded' });
  });
  assert.equal(f.terminalWrites[0].generation, 2);
});

test('F296 anchored proposal replay requires its exact canonical envelope and existing terminal outcome', async () => {
  const f = fixture();
  const originRef = { kind: 'message', threadId, messageId: sourceMessageId };
  const envelope = {
    canonicalProposalId: proposalId,
    ownerUserId,
    requesterCatId: catId,
    approvalCardRef: { threadId },
    originRef,
  };
  f.candidates.set(proposalId, {
    candidateId: proposalId,
    ownerUserId,
    requesterCatId: catId,
    state: 'pending_approval',
    publication: { state: 'anchored', envelope },
    sourceMessageRef: originRef,
    writeOpportunityLineage: { ...ref, reflexId: 'asr-person-memory', reflexVersion: 1 },
  });
  await f.run(proposalScope, async () => {
    const { proofRef } = await f.port.bindOpportunity({ kind: 'propose', ref });
    const candidate = { kind: 'propose', proofRef, proposalId };
    const rejected = { status: 'disposition_rejected', reason: 'invalid_disposition' };
    assert.deepEqual(await f.port.recordOpportunityDisposition(candidate), rejected);
    assert.equal(f.terminalWrites.length, 0);
    f.states.set(lineageId, { terminalGenerations: new Map([[1, 'propose']]) });
    envelope.approvalCardRef.threadId = 'foreign-thread';
    assert.deepEqual(await f.port.recordOpportunityDisposition(candidate), rejected);
    envelope.approvalCardRef.threadId = threadId;
    assert.deepEqual(await f.port.recordOpportunityDisposition(candidate), { status: 'recorded' });
  });
});

test('deferred dispose journals only a bound current claim and its exact delivered next generation', async () => {
  const nextRef = { ...ref, generation: 2, opportunityId: writeOpportunityGenerationId(lineageId, 2) };
  const lineage = { ...ref, reflexId: exactRecord.reflexId, reflexVersion: exactRecord.reflexVersion };
  const f = fixture({ record: { ...exactRecord, ...nextRef } });
  const input = { receiptId, claimId: 'fixture-clerk-claim', disposition: 'insufficient_evidence' };
  const scope = {
    kind: 'abstain',
    ref: nextRef,
    reasonCode: 'insufficient_owner_evidence',
    deferredDisposition: { ...input, sourceMessageId },
  };
  const receipt = {
    ...input,
    ownerUserId,
    state: 'claimed',
    claimUntil: now + 1000,
    processorCatId: catId,
    processingThreadId: threadId,
    processingMessageId: sourceMessageId,
    writeOpportunityLineage: lineage,
  };
  f.receipts.set(receiptId, receipt);
  await f.run(scope, async () => {
    await assert.rejects(f.port.bindDeferredDispose({ ...input, claimId: 'foreign-claim' }), /access_denied/);
    assert.deepEqual(await f.port.bindDeferredDispose(input), { status: 'bound', lineage });
    assert.deepEqual(await f.port.applyDeferredDispose(input), { status: 'conflict' });
    const proof = await f.port.bindOpportunity({ kind: 'abstain', ref: nextRef });
    assert.equal(proof.status, 'resolved');
    const settled = { kind: 'abstain', proofRef: proof.proofRef, reasonCode: scope.reasonCode };
    assert.deepEqual(await f.port.applyDeferredDispose({ ...input, proofRef: proof.proofRef }), { status: 'conflict' });
    receipt.writeOpportunityLineage = { ...lineage, reflexVersion: 2 };
    assert.deepEqual(await f.port.recordOpportunityDisposition(settled), {
      status: 'disposition_rejected',
      reason: 'invalid_disposition',
    });
    receipt.writeOpportunityLineage = lineage;
    assert.deepEqual(await f.port.recordOpportunityDisposition(settled), { status: 'recorded' });
    assert.equal(f.terminalWrites[0].generation, 2);
    assert.deepEqual(await f.port.applyDeferredDispose({ ...input, proofRef: proof.proofRef }), {
      status: 'not_actionable',
    });
    assert.equal(f.disposals.length, 1);
  });
  await f.run(scope, async () => {
    assert.deepEqual(await f.port.bindDeferredDispose(input), { status: 'conflict' });
  });
  assert.equal(f.terminalWrites.length, 1);

  const wrongGeneration = fixture();
  wrongGeneration.receipts.set(receiptId, { ...receipt, state: 'claimed' });
  await wrongGeneration.run({ ...scope, ref }, async () => {
    assert.deepEqual(await wrongGeneration.port.bindDeferredDispose(input), { status: 'bound', lineage });
    const proof = await wrongGeneration.port.bindOpportunity({ kind: 'abstain', ref });
    assert.equal(proof.status, 'resolved');
    assert.deepEqual(
      await wrongGeneration.port.recordOpportunityDisposition({
        kind: 'abstain',
        proofRef: proof.proofRef,
        reasonCode: scope.reasonCode,
      }),
      { status: 'disposition_rejected', reason: 'invalid_disposition' },
    );
  });
  assert.equal(wrongGeneration.terminalWrites.length, 0);
});

test('unattributed deferred dispose requires exact own claim and performs no opportunity writes', async () => {
  const f = fixture({ record: null });
  const input = { receiptId, claimId: 'fixture-clerk-claim', disposition: 'awaiting_confirmation' };
  const scope = {
    kind: 'abstain',
    reasonCode: 'insufficient_owner_evidence',
    deferredDisposition: { ...input, sourceMessageId },
  };
  f.receipts.set(receiptId, {
    ...input,
    ownerUserId,
    state: 'claimed',
    claimUntil: now + 1000,
    processorCatId: catId,
    processingThreadId: threadId,
    processingMessageId: sourceMessageId,
  });
  await f.run(scope, async () => {
    assert.deepEqual(await f.port.applyDeferredDispose(input), { status: 'conflict' });
    assert.deepEqual(await f.port.bindDeferredDispose(input), { status: 'bound' });
    assert.deepEqual(await f.port.applyDeferredDispose(input), { status: 'awaiting_confirmation' });
  });
  assert.equal(f.terminalWrites.length, 0);
});
