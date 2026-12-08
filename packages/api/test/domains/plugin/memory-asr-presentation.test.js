import assert from 'node:assert/strict';
import test from 'node:test';
import { writeOpportunityGenerationId } from '@cat-cafe/shared';
import { resolveContextContinuity } from '../../../dist/domains/cats/services/agents/invocation/context-continuity.js';
import { resolveWriteOpportunityDispositionBinding } from '../../../dist/domains/memory/people/WriteOpportunityDispositionBinding.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import {
  createMemoryAsrPersonMemoryPresentation,
  createMemoryAsrPersonMemoryPresentationPort,
} from '../../../dist/domains/plugin/host-surface/memory/people/memory-people-presentation.js';

const scope = {
  ownerUserId: 'owner',
  threadId: 'clerk-thread',
  catId: 'codex',
  invocationId: 'native-proof-test',
  sessionEpoch: 7,
};
const instance = 'verified-instance';
const contributionId = 'producer-opening';
const attemptRef = 'host-issued-attempt';
const revision = `sha256:${'1'.repeat(64)}`;

function makeFixture() {
  const dedupeLineage = `write_lineage_${'a'.repeat(32)}`;
  const generation = 2;
  const opportunityId = writeOpportunityGenerationId(dedupeLineage, generation);
  const now = Date.now();
  const opportunity = {
    v: 1,
    opportunityId,
    reflexId: 'asr-person-memory',
    reflexVersion: 1,
    generation,
    producer: 'meeting_artifact',
    consumer: { kind: 'cat', catId: scope.catId },
    scope: { ownerUserId: scope.ownerUserId, threadId: scope.threadId },
    observedAt: now - 200,
    eligibleAt: now - 100,
    expiresAt: now + 10000,
    sourceCoordinates: [
      {
        kind: 'asr_transcript_segment',
        artifactId: 'artifact',
        sourceHandle: 'source-handle',
        sourceRevision: revision,
        segment: { unit: 'utf8_byte', start: 0, end: 9 },
        speaker: {
          externalSpeakerId: 'speaker',
          label: 'Owner label',
          attributionRevision: revision,
          attributionCeiling: 'owner_confirmed_mapping',
        },
      },
    ],
    epistemicCeiling: 'mechanical_observation',
    destination: { lane: 'person_memory', proposalContract: 'F276.CaptureCandidate.v1' },
    dedupeLineage,
    rearmPredicate: 'next_eligible_owner_context_after_defer',
  };
  const scene = { v: 1, kind: 'memory_write_opportunity', surface: 'dynamic_context', opportunity };
  const source = {
    kind: 'message',
    threadId: 'owner-thread',
    presentationThreadId: scope.threadId,
    sourceMessageId: 'meeting',
    authorUserId: scope.ownerUserId,
    authorRole: 'owner',
    visibility: 'verified_live_owner_message',
  };
  const continuity = resolveContextContinuity({
    invocationId: scope.invocationId,
    invocationOrigin: 'interactive',
    routeTopology: 'serial',
    capability: {
      provider: 'openai',
      carrier: 'exec_json',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: true,
      nativeCompressionControl: true,
      observesCompression: true,
      reason: 'isolated',
    },
  });
  const carrier = createMemoryAsrPersonMemoryPresentation({
    candidates: [
      { scene, source },
      { scene, source: { ...source, authorUserId: 'wrong-owner' } },
    ],
  });
  const sourceFacts = carrier.sourceFacts(scope, continuity);
  const permit = { phase: 'prepare_presentation', contributionId, attemptRef, sourceFacts };
  return { opportunity, carrier, permit, scene, source, continuity };
}

function call(permit, run, overrides = {}) {
  return withPluginCallContext(
    instance,
    {
      userId: scope.ownerUserId,
      threadId: scope.threadId,
      catId: scope.catId,
      invocationId: scope.invocationId,
      lifecyclePresentationPermit: permit,
      assertCurrent: async () => {},
      ...overrides,
    },
    run,
  );
}

test('ASR presentation commits only the exact submitted slot and generation under its static contributor', async () => {
  const { opportunity, carrier, permit, continuity } = makeFixture();
  const { opportunityId, dedupeLineage, generation, eligibleAt, expiresAt } = opportunity;
  const ref = { opportunityId, dedupeLineage, generation };
  const records = new Map();
  const reads = [];
  const terminalLedger = {
    readLineageStates: async (owner, lineages) => {
      reads.push({ owner, lineages });
      return new Map();
    },
  };
  const deliveryStore = {
    recordDelivered: async (record) => records.set(record.opportunityId, record),
    get: async (_owner, id) => records.get(id),
    listInvocationOpportunityIds: async (_owner, invocationId) =>
      [...records.values()]
        .filter((record) => record.invocationId === invocationId)
        .map((record) => record.opportunityId),
  };
  const native = createMemoryAsrPersonMemoryPresentationPort({
    pluginInstanceId: instance,
    assertActivation() {},
    terminalLedger,
    deliveryStore,
  });
  await assert.rejects(native.readPreparation({ attemptRef }), /access_denied/);
  await assert.rejects(
    call(permit, () => native.readPreparation({ attemptRef }), { userId: 'wrong-owner' }),
    /access_denied/,
  );
  const ready = await call(permit, () => native.readPreparation({ attemptRef }));
  assert.equal(ready.status, 'ready');
  assert.equal(ready.presentationSupported, true);
  assert.equal(ready.candidates.length, 1);
  assert.equal(ready.candidates[0].source.threadId, 'owner-thread');
  assert.deepEqual(reads, [{ owner: 'owner', lineages: [dedupeLineage] }]);
  const { slotRef } = ready.candidates[0];
  assert.ok(slotRef && slotRef !== opportunityId);
  assert.equal(await call(permit, () => native.readSettlement({ attemptRef })), null);
  assert.deepEqual(
    await call(permit, () => native.commitDelivered({ attemptRef, generationId: revision, slotRefs: [slotRef] })),
    { settledRefs: [] },
  );
  const offered = {
    opaqueRef: slotRef,
    validFrom: eligibleAt,
    expiresAt,
    envelope: { admission: { opportunityId, dedupeKey: `${dedupeLineage}:${generation}` } },
  };
  const offeredReceipt = {
    opaqueRef: slotRef,
    prepared: {
      binding: { pluginInstanceId: instance, contributionId },
      scope,
      sourceFacts: permit.sourceFacts,
      plan: { attemptRef, offers: [offered], omitted: [] },
    },
  };
  assert.equal(carrier.validateOffer(offeredReceipt), true);
  assert.equal(carrier.validateOffer({ ...offeredReceipt, opaqueRef: 'forged' }), false);
  assert.deepEqual(carrier.describeOffer(offeredReceipt), {
    kind: 'person_memory',
    sourceRefs: [{ owner: 'message', ref: 'owner-thread:meeting' }],
  });
  const hold = carrier.holdDelivery([offeredReceipt], new AbortController().signal);
  assert.ok(hold);
  try {
    const resolve = (writeOpportunityRef) =>
      resolveWriteOpportunityDispositionBinding({
        store: deliveryStore,
        terminalLedger,
        ref: writeOpportunityRef,
        ownerUserId: scope.ownerUserId,
        invocationId: scope.invocationId,
        now: Date.now(),
      });
    let callbackResolved = false;
    const duringAck = resolve(ref).then((result) => {
      callbackResolved = true;
      return result;
    });
    assert.equal((await resolve({ ...ref, generation: 1 })).reason, 'write_opportunity_evidence_unavailable');
    assert.equal(callbackResolved, false);
    const observation = {
      generationId: revision,
      evidenceRef: 'context-delivery:transport-ack',
      continuityDispositionRef: continuity.disposition.evidenceRef,
      occurredAt: Date.now(),
    };
    const settle = { ...permit, phase: 'settle_presentation', deliveredRefs: [slotRef], observation };
    const commit = (generationId, slotRefs) => native.commitDelivered({ attemptRef, generationId, slotRefs });
    assert.equal(
      await call({ ...settle, contributionId: 'different' }, () => native.readSettlement({ attemptRef })),
      null,
    );
    assert.equal(await call(settle, () => native.readSettlement({ attemptRef: 'other-attempt' })), null);
    assert.equal(await call(settle, () => native.readSettlement({ attemptRef }), { invocationId: 'previous' }), null);
    assert.deepEqual(await call(settle, () => native.readSettlement({ attemptRef })), {
      ...observation,
      deliveredRefs: [slotRef],
    });
    assert.deepEqual(await call(settle, () => commit(`sha256:${'2'.repeat(64)}`, [slotRef])), { settledRefs: [] });
    assert.deepEqual(await call(settle, () => commit(revision, [slotRef, 'unobserved'])), { settledRefs: [] });
    assert.equal(records.size, 0);
    assert.deepEqual(await call(settle, () => commit(revision, [slotRef])), { settledRefs: [slotRef] });
    hold.settle(true);
    const disposition = await duringAck;
    assert.equal(disposition.status, 'resolved');
    assert.equal(disposition.record.generationId, revision);
    assert.equal(disposition.record.evidenceRef, observation.evidenceRef);
    assert.equal((await resolve(undefined)).reason, 'write_opportunity_ref_required');
  } finally {
    hold.release();
  }
});

test('ASR preparation preserves the distinction between omitted authority and a failed terminal read', async () => {
  const { permit } = makeFixture();
  const trace = [];
  const shared = { pluginInstanceId: instance, assertActivation() {}, trace: { record: (event) => trace.push(event) } };
  const missing = createMemoryAsrPersonMemoryPresentationPort(shared);
  const omissionSource = await call(permit, () => missing.readPreparation({ attemptRef }));
  assert.equal(omissionSource.status, 'unavailable');
  assert.equal(omissionSource.candidates.length, 1);
  assert.equal(trace.at(-1).outcome, 'disposition_authority_unavailable');
  const failed = createMemoryAsrPersonMemoryPresentationPort({
    ...shared,
    deliveryStore: {},
    terminalLedger: {
      readLineageStates: async () => {
        throw new Error('fixture ledger failure');
      },
    },
  });
  assert.deepEqual(await call(permit, () => failed.readPreparation({ attemptRef })), {
    status: 'terminal_read_failed',
  });
  assert.equal(trace.at(-1).outcome, 'terminal_ledger_unavailable');
});
