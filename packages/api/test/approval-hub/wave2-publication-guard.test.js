/**
 * F246 Phase I Wave 2: Publication guard integration tests.
 *
 * Proves that decision routes for F193/F260/F221 reject staged/tombstoned
 * proposals with 409 APPROVAL_PUBLICATION_NOT_ANCHORED, and accept anchored
 * proposals normally.
 *
 * RED snapshot: staged proposals created without ingress cannot be approved/rejected.
 * GREEN: after anchorApproval(), the normal CAS flow proceeds.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { anchorApproval } from './helpers.js';

// ── F193: Dispatch Proposal ──

describe('F193 dispatch proposal publication guard', () => {
  let InMemoryDispatchProposalStore;
  let dispatchProposalRoutes;
  let app;
  let store;

  beforeEach(async () => {
    ({ InMemoryDispatchProposalStore } = await import(
      '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js'
    ));
    ({ dispatchProposalRoutes } = await import('../../dist/routes/dispatch-proposal-routes.js'));

    store = new InMemoryDispatchProposalStore();
    app = Fastify();
    await app.register(dispatchProposalRoutes, {
      store,
      deliverMessage: async () => 'msg-delivered',
      notifyUpdate: () => {},
    });
    await app.ready();
  });

  afterEach(() => app?.close());

  const createProposal = async (id = 'dp-guard-1') => {
    const { proposal } = await store.create({
      proposalId: id,
      sourceThreadId: 'thread-1',
      targetThreadId: 'thread-2',
      senderCatId: 'opus',
      ownerUserId: 'user-1',
      content: 'Fix the bug',
      targetCats: ['sonnet'],
      createdAt: Date.now(),
    });
    return proposal;
  };

  it('approve rejects staged proposal with 409 APPROVAL_PUBLICATION_NOT_ANCHORED', async () => {
    await createProposal();
    const res = await app.inject({
      method: 'POST',
      url: '/api/dispatch-proposals/dp-guard-1/approve',
      headers: { 'x-cat-cafe-user': 'user-1' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, 'APPROVAL_PUBLICATION_NOT_ANCHORED');
  });

  it('reject rejects staged proposal with 409 APPROVAL_PUBLICATION_NOT_ANCHORED', async () => {
    await createProposal();
    const res = await app.inject({
      method: 'POST',
      url: '/api/dispatch-proposals/dp-guard-1/reject',
      headers: { 'x-cat-cafe-user': 'user-1' },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().code, 'APPROVAL_PUBLICATION_NOT_ANCHORED');
  });

  it('approve succeeds after anchorApproval()', async () => {
    const proposal = await createProposal();
    await anchorApproval(store, {
      proposalId: proposal.proposalId,
      sourceFeatureId: 'F193',
      ownerUserId: proposal.ownerUserId,
      requesterCatId: proposal.senderCatId,
      threadId: proposal.sourceThreadId,
      createdAt: proposal.createdAt,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/dispatch-proposals/dp-guard-1/approve',
      headers: { 'x-cat-cafe-user': 'user-1' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().proposal.status, 'approved');
  });

  it('reject succeeds after anchorApproval()', async () => {
    const proposal = await createProposal();
    await anchorApproval(store, {
      proposalId: proposal.proposalId,
      sourceFeatureId: 'F193',
      ownerUserId: proposal.ownerUserId,
      requesterCatId: proposal.senderCatId,
      threadId: proposal.sourceThreadId,
      createdAt: proposal.createdAt,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/dispatch-proposals/dp-guard-1/reject',
      headers: { 'x-cat-cafe-user': 'user-1' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().proposal.status, 'rejected');
  });
});

// ── F260: Entity Proposal ──
