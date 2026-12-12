import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { proposedTaskAction } from './helpers.js';

// ── R3 P1-1: Retry recovery — staged proposal retries commitEnvelope ──────
// First request: card persisted, commitEnvelope fails → proposal staged.
// Second request (same dedup key): detects staged state, retries publish() →
// ingress finds existing card, commitEnvelope succeeds → proposal anchored.
// No new card, no new proposal, same canonicalProposalId.
//
// RED snapshot: tests FAIL because current dedup checks return proposal_exists
// without checking publication state — retry never reaches publish().
//
// [宪宪/Claude Opus 4.6🐾]

describe('P1-1 R3: retry recovery — commitEnvelope failure, then successful retry', () => {
  it('F193: retry anchors same proposal, no duplicate card', async () => {
    const { ApprovalIngress } = await import('../../dist/domains/approval-hub/ApprovalIngress.js');
    const { InvocationRegistry } = await import(
      '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    const { MessageStore } = await import('../../dist/domains/cats/services/stores/ports/MessageStore.js');
    const { ThreadStore } = await import('../../dist/domains/cats/services/stores/ports/ThreadStore.js');
    const { InMemoryDispatchProposalStore: Store } = await import(
      '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'
    );
    const { callbacksRoutes } = await import('../../dist/routes/callbacks.js');

    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();

    const source = await threadStore.create('user-1', 'Source');
    const target = await threadStore.create('user-1', 'Target');
    await threadStore.addParticipants(source.id, ['opus']);
    await threadStore.addParticipants(target.id, ['sonnet']);

    const store = new Store();
    let commitCount = 0;
    const origCommit = store.commitEnvelope.bind(store);
    store.commitEnvelope = (...args) => {
      commitCount++;
      if (commitCount === 1) throw new Error('simulated commitEnvelope failure');
      return origCommit(...args);
    };

    const ingress = new ApprovalIngress({
      messageStore,
      socketManager: { broadcastToRoom() {}, emitToUser() {} },
    });

    const app = Fastify();
    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      threadStore,
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      router: {
        async *routeExecution() {
          yield* [];
        },
        getExecutions: () => [],
      },
      invocationRecordStore: {
        create: () => ({ outcome: 'created', invocationId: 'inv-0' }),
        update() {},
        get: () => null,
      },
      dispatchProposalStore: store,
      approvalIngress: ingress,
    });
    await app.ready();
    const auth = await registry.create('user-1', 'opus', source.id);

    const payload = {
      threadId: target.id,
      content: '@sonnet\nPlease fix the bug',
      targetCats: ['sonnet'],
      effectClass: 'assign_work',
      proposedAction: proposedTaskAction(),
      clientMessageId: 'retry-test-f193',
    };

    try {
      // First call: commitEnvelope fails after card persisted
      const r1 = await app.inject({
        method: 'POST',
        url: '/api/callbacks/post-message',
        headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
        payload,
      });
      assert.ok(r1.statusCode >= 500, 'first call must fail');
      const proposals = await store.listPendingByUser('user-1');
      const stagedProposal = proposals[0];
      assert.ok(stagedProposal, 'proposal must exist after first call');
      const pubBefore = await store.getPublication(stagedProposal.proposalId);
      assert.equal(pubBefore?.state, 'staged', 'proposal must be staged after first call');

      // Count cards before retry
      const cardsBefore = await messageStore.getByThread(source.id, 100, 'user-1');
      const cardCountBefore = cardsBefore.length;

      // Second call: same clientMessageId → detects staged, retries publish
      const r2 = await app.inject({
        method: 'POST',
        url: '/api/callbacks/post-message',
        headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
        payload,
      });
      assert.equal(r2.statusCode, 200, 'retry must succeed');
      const body = r2.json();
      assert.equal(body.proposalId, stagedProposal.proposalId, 'must use same proposalId');
      assert.equal(body.status, 'proposal_recovered', 'must indicate recovery');

      // Publication must be anchored
      const pubAfter = await store.getPublication(stagedProposal.proposalId);
      assert.equal(pubAfter?.state, 'anchored', 'proposal must be anchored after retry');

      // No duplicate card
      const cardsAfter = await messageStore.getByThread(source.id, 100, 'user-1');
      assert.equal(cardsAfter.length, cardCountBefore, 'retry must not create duplicate card');

      // commitEnvelope called exactly twice (first fail + second succeed)
      assert.equal(commitCount, 2, 'commitEnvelope must be called exactly twice');
    } finally {
      await app.close();
    }
  });
});
