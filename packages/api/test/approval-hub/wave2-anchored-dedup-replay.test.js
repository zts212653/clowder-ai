import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { anchorApproval, createTestApprovalIngress, proposedTaskAction } from './helpers.js';

describe('Wave 2 anchored dedup fanout replay', () => {
  let callbacksRoutes;
  let InMemoryDispatchProposalStore;
  let InvocationRegistry;
  let MessageStore;
  let ThreadStore;
  const apps = [];

  beforeEach(async () => {
    ({ callbacksRoutes } = await import('../../dist/routes/callbacks.js'));
    ({ InMemoryDispatchProposalStore } = await import(
      '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'
    ));
    ({ InvocationRegistry } = await import('../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'));
    ({ MessageStore } = await import('../../dist/domains/cats/services/stores/ports/MessageStore.js'));
    ({ ThreadStore } = await import('../../dist/domains/cats/services/stores/ports/ThreadStore.js'));
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it('F193 routes an anchored clientMessageId hit back through ApprovalIngress', async () => {
    const registry = new InvocationRegistry();
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const source = await threadStore.create('user-1', 'Source');
    const target = await threadStore.create('user-1', 'Target');
    await threadStore.addParticipants(source.id, ['opus']);
    await threadStore.addParticipants(target.id, ['sonnet']);
    const auth = await registry.create('user-1', 'opus', source.id);
    const store = new InMemoryDispatchProposalStore();
    const created = await store.create({
      proposalId: 'dispatch-proposal',
      sourceThreadId: source.id,
      targetThreadId: target.id,
      senderCatId: 'opus',
      ownerUserId: 'user-1',
      content: '@sonnet\nPlease take this work',
      targetCats: ['sonnet'],
      clientMessageId: 'dispatch-replay',
      approvalOriginRef: { kind: 'event', threadId: source.id, anchor: 'dispatch:first', summary: 'dispatch' },
      createdAt: Date.now(),
    });
    await anchorApproval(store, {
      proposalId: created.proposal.proposalId,
      sourceFeatureId: 'F193',
      ownerUserId: 'user-1',
      requesterCatId: 'opus',
      threadId: source.id,
      createdAt: created.proposal.createdAt,
    });
    const drafts = [];
    const app = Fastify();
    apps.push(app);
    await app.register(callbacksRoutes, {
      actionSuccessorAdmissionService: { async preflightStructuredTransferStanding() {} },
      registry,
      messageStore,
      threadStore,
      socketManager: { broadcastAgentMessage() {}, broadcastToRoom() {}, emitToUser() {} },
      router: { async *routeExecution() {}, getExecutions: () => [] },
      invocationRecordStore: { create: () => ({ outcome: 'created' }), update() {}, get: () => null },
      dispatchProposalStore: store,
      approvalIngress: { ...createTestApprovalIngress(), publish: async (draft) => drafts.push(draft) },
    });
    await app.ready();

    const response = await app.inject({
      method: 'POST',
      url: '/api/callbacks/post-message',
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      payload: {
        threadId: target.id,
        content: '@sonnet\nPlease take this work',
        targetCats: ['sonnet'],
        effectClass: 'assign_work',
        proposedAction: proposedTaskAction(),
        clientMessageId: 'dispatch-replay',
      },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().proposalId, created.proposal.proposalId);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].canonicalProposalId, created.proposal.proposalId);
  });
});
