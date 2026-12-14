import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { F193ApprovalAdapter } from '../../dist/domains/approval-hub/adapters/F193ApprovalAdapter.js';
import { InMemoryDispatchProposalStore } from '../../dist/domains/approval-hub/stores/ports/IDispatchProposalStore.js';
import { anchorApproval, createTestApprovalRegistry } from './helpers.js';

it('F193 cold history proves delivery only after the durable recordDelivery checkpoint', async () => {
  const store = new InMemoryDispatchProposalStore();
  await store.create({
    proposalId: 'dispatch',
    sourceThreadId: 'source',
    targetThreadId: 'target',
    senderCatId: 'opus',
    ownerUserId: 'owner',
    content: 'Deliver',
    targetCats: ['sonnet'],
    createdAt: 1000,
  });
  await anchorApproval(store, {
    proposalId: 'dispatch',
    sourceFeatureId: 'F193',
    ownerUserId: 'owner',
    requesterCatId: 'opus',
    threadId: 'source',
    createdAt: 1000,
  });
  await store.approve('dispatch', 'owner', 'strict');
  const registry = await createTestApprovalRegistry([new F193ApprovalAdapter(store)]);
  const [unknown] = await registry.listSettled('owner');
  assert.equal(unknown.materialization.state, 'outcome_unknown');
  await store.recordDelivery('dispatch', 'delivery-message');
  const [delivered] = await registry.listSettled('owner');
  assert.equal(delivered.materialization.state, 'succeeded');
  assert.match(delivered.materialization.effectProofRef, /delivery-message/);
  assert.deepEqual(await registry.listSettled('foreign'), []);
});
