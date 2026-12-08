import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionMutex } from '../../../dist/domains/cats/services/agents/invocation/SessionMutex.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { EventMemoryStore, eventMemoryRevision } from '../../../dist/domains/memory/EventMemoryStore.js';
import { InMemoryEventMemoryCorrectionProposalStore } from '../../../dist/domains/memory/event/InMemoryEventMemoryCorrectionProposalStore.js';
import {
  InMemoryOwnerMemoryActionReceiptStore,
  OwnerMemoryActionCoordinator,
} from '../../../dist/domains/memory/owner/OwnerMemoryActionCoordinator.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryEventCorrectionProposalPort } from '../../../dist/domains/plugin/host-surface/memory/approvals/memory-event-correction-proposals.js';

const owner = 'non-default-owner';
const pluginInstanceId = 'f321-owner-fixture';
const proposalId = 'existing-event-correction-proposal';
const decidedAt = 400;
const requestId = `event-correction-proposal:${proposalId}`;
const forgedRevision = `sha256:${'0'.repeat(64)}`;

async function fixture(t) {
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const thread = threadStore.create(owner, 'Canonical source');
  const message = messageStore.append({
    threadId: thread.id,
    userId: owner,
    from: { kind: 'user', userId: owner },
    content: 'Preserved canonical source',
    timestamp: 100,
    mentions: [],
  });
  const events = new EventMemoryStore(':memory:');
  await events.initialize();
  t.after(() => events.close());
  const event = events.markEvent(
    {
      type: 'scope_correction',
      trigger: 'human_brake',
      cat: 'codex-sol',
      threadId: thread.id,
      messageId: message.id,
      timestamp: 100,
      summary: 'Original event summary',
      cognitiveTransition: 'scope_correction',
      relatedHarness: ['F321'],
      confidence: 'high',
    },
    owner,
  ).event;
  const store = new InMemoryEventMemoryCorrectionProposalStore();
  const source = { threadId: thread.id, messageId: message.id };
  const expectedRevision = eventMemoryRevision(event);
  const suggestedPatch = { summary: 'Corrected event summary', confidence: 'high' };
  const ownerCommand = { action: 'correct', requestId, expectedRevision, patch: suggestedPatch };
  const ownerKey = { ownerUserId: owner, lane: 'event', memoryId: event.eventId, requestId };
  const clientRequestId = 'create-event-proposal-request';
  await store.reserveDedup(owner, clientRequestId, proposalId);
  const proposal = await store.create({
    proposalId,
    ownerUserId: owner,
    eventId: event.eventId,
    expectedRevision,
    suggestedPatch,
    reason: 'outdated',
    sourceCatId: 'codex-sol',
    sourceThreadId: thread.id,
    sourceInvocationId: 'callback-source',
    source,
    clientRequestId,
    approvalOriginRef: { kind: 'message', ...source },
  });
  const requests = new InMemoryOwnerMemoryActionReceiptStore();
  const lock = new SessionMutex();
  const emitted = [];
  const port = createMemoryEventCorrectionProposalPort({
    pluginInstanceId,
    store,
    requests,
    lock,
    events,
    sourceReaders: { threadStore, messageStore },
    assertActivation() {},
    emitProposalUpdated(userId, updated) {
      emitted.push({ userId, updated });
    },
  });
  return {
    port,
    store,
    events,
    requests,
    lock,
    source,
    ownerKey,
    ownerCommand,
    event,
    emitted,
    anchor: () =>
      store.commitEnvelope(proposalId, {
        canonicalProposalId: proposalId,
        sourceFeatureId: 'F321',
        ownerUserId: owner,
        requesterCatId: proposal.sourceCatId,
        originRef: proposal.approvalOriginRef,
        approvalCardRef: { threadId: thread.id, messageId: 'approval-card' },
        createdAt: proposal.createdAt,
      }),
    apply: () => {
      const result = events.correctEvent({
        eventId: event.eventId,
        ownerUserId: owner,
        expectedRevision,
        patch: suggestedPatch,
        requestId,
        updatedAt: decidedAt,
      });
      assert.equal(result.outcome, 'applied');
      return { revision: eventMemoryRevision(result.event), status: result.event.status };
    },
  };
}

function withScope(action, work, changes = {}) {
  return withPluginCallContext(
    pluginInstanceId,
    {
      userId: owner,
      catId: 'user',
      threadId: 'default',
      invocationId: 'verified-browser-request',
      memoryEventCorrection: {
        proposalId,
        ...(action ? { action, decidedAt } : {}),
        ...(action === 'reject' ? { rejectionReason: 'Bound browser reason' } : {}),
      },
      assertCurrent: async () => {},
      ...changes,
    },
    work,
  );
}

test('F321 Native preserves scoped read and exact rejection, including publication and notification fences', async (t) => {
  const { port, store, anchor, emitted } = await fixture(t);
  await assert.rejects(port.readEventCorrection({ proposalId }), /access_denied/);
  await assert.rejects(
    withScope(undefined, () => port.readEventCorrection({ proposalId: 'another-proposal' })),
    /access_denied/,
  );
  await withScope(undefined, async () => {
    assert.deepEqual(await port.admitEventCorrectionDecision({ proposalId, action: 'approve' }), null);
    const result = await port.readEventCorrection({ proposalId });
    assert.equal(result.status, 'owned');
    assert.equal(result.proposal.publicationState, 'staged');
    await assert.rejects(port.transitionEventCorrection({ proposalId, action: 'claim' }), /access_denied/);
  });
  assert.deepEqual(
    await withScope(undefined, () => port.readEventCorrection({ proposalId }), { userId: 'other-owner' }),
    { status: 'foreign' },
  );
  const rejection = { proposalId, action: 'reject', rejectionReason: 'Bound browser reason' };
  await withScope('reject', async () => {
    assert.deepEqual(await port.admitEventCorrectionDecision({ proposalId, action: 'reject' }), { decidedAt });
    assert.equal(await port.transitionEventCorrection(rejection), null);
    await assert.rejects(port.beginEventCorrectionAction({ proposalId }), /access_denied/);
  });
  await anchor();
  await withScope('reject', async () => {
    assert.equal(await port.transitionEventCorrection({ ...rejection, rejectionReason: 'Other reason' }), null);
    assert.equal((await port.transitionEventCorrection(rejection)).status, 'rejected');
    assert.equal(await port.transitionEventCorrection(rejection), null);
  });
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], { userId: owner, updated: await store.get(proposalId) });
});

test('F321 Native proves the canonical source and one SQLite effect before finalizing the exact proposal', async (t) => {
  const f = await fixture(t);
  await f.anchor();
  const { port, store, source, event, requests, ownerKey, emitted } = f;
  await withScope('approve', async () => {
    assert.equal((await port.transitionEventCorrection({ proposalId, action: 'claim' })).status, 'approving');
    const input = { proposalId, eventId: event.eventId, ...source };
    assert.equal(await port.correctionSourceAvailable(input), true);
    assert.equal(await port.correctionSourceAvailable({ ...input, messageId: 'unscoped-source' }), false);
    assert.equal(await port.correctionSourceAvailable({ ...input, eventId: 'different-event' }), false);
    assert.deepEqual(await port.beginEventCorrectionAction({ proposalId }), { status: 'pending' });
    assert.equal(await port.transitionEventCorrection({ proposalId, action: 'rollback' }), null);
    assert.equal(
      await port.finishEventCorrectionAction({
        proposalId,
        status: 'applied',
        revision: forgedRevision,
        eventStatus: 'active',
      }),
      false,
    );
    assert.equal(
      await port.transitionEventCorrection({ proposalId, action: 'finalize', appliedRevision: forgedRevision }),
      null,
    );

    assert.equal(await port.finishEventCorrectionAction({ proposalId, status: 'clear' }), true);
    assert.equal((await port.transitionEventCorrection({ proposalId, action: 'rollback' })).status, 'pending');
    assert.equal((await port.transitionEventCorrection({ proposalId, action: 'claim' })).status, 'approving');
    assert.deepEqual(await port.beginEventCorrectionAction({ proposalId }), { status: 'pending' });

    const applied = f.apply();
    assert.equal(await port.finishEventCorrectionAction({ proposalId, status: 'clear' }), false);
    const result = { proposalId, status: 'applied', revision: applied.revision, eventStatus: applied.status };
    assert.equal(await port.finishEventCorrectionAction(result), true);
    assert.equal(await port.finishEventCorrectionAction(result), true);
    assert.deepEqual(await port.beginEventCorrectionAction({ proposalId }), {
      status: 'applied',
      revision: applied.revision,
    });
    assert.equal((await requests.read(ownerKey)).result.revision, applied.revision);

    const transition = { proposalId, action: 'finalize', appliedRevision: applied.revision };
    assert.equal((await port.transitionEventCorrection(transition)).status, 'approved');
    assert.equal(await port.transitionEventCorrection(transition), null);
    assert.equal((await store.get(proposalId)).appliedRevision, applied.revision);
  });
  assert.equal(emitted.length, 1);
});

test('the deployed Owner action receipt digest is reused for a correction that already took effect', async (t) => {
  const f = await fixture(t);
  await f.anchor();
  const previous = new OwnerMemoryActionCoordinator({ store: f.requests, lock: f.lock });
  const applied = await previous.execute(
    { ...f.ownerKey, command: f.ownerCommand },
    {
      async run() {
        const result = f.apply();
        return { status: 'applied', receipt: { ...result, action: 'correct', memoryId: f.event.eventId } };
      },
    },
  );
  await withScope('approve', async () => {
    await f.port.transitionEventCorrection({ proposalId, action: 'claim' });
    assert.deepEqual(await f.port.beginEventCorrectionAction({ proposalId }), {
      status: 'applied',
      revision: applied.revision,
    });
    assert.equal(
      (await f.port.transitionEventCorrection({ proposalId, action: 'finalize', appliedRevision: applied.revision }))
        .status,
      'approved',
    );
  });
  assert.equal(f.emitted.length, 1);
});
