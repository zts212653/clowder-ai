import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ThreadProposal } from '@cat-cafe/shared';
import {
  ApprovalProducerRegistry,
  bindLegacyApprovalProducer,
} from '../../src/domains/approval-hub/ApprovalProducerRegistry.js';
import { F128ApprovalAdapter } from '../../src/domains/approval-hub/adapters/F128ApprovalAdapter.js';
import type { IProposalStore } from '../../src/domains/cats/services/stores/ports/ProposalStore.js';

test('history preserves the producer finalized thread binding instead of generic unknown', async () => {
  const thread = {
    proposalId: 'thread-proposal',
    createdBy: 'owner',
    sourceCatId: 'codex61-sol',
    sourceThreadId: 'source',
    parentThreadId: 'source',
    createdAt: 1,
    status: 'approved',
    title: 'Already created',
    reason: 'A discussion',
    preferredCats: [],
    projectPath: '/isolated',
    approvedAt: 2,
    approvedBy: 'owner',
    createdThreadId: 'actual-child',
  } as unknown as ThreadProposal;
  const threads = { listSettledByUser: async () => [thread] } as unknown as IProposalStore;
  const registry = new ApprovalProducerRegistry({
    F128: bindLegacyApprovalProducer(new F128ApprovalAdapter(threads)),
  });
  const [created] = await registry.listSettledFor('F128', 'owner', 30);
  assert.equal(created.detail.createdThreadId, 'actual-child');
  assert.equal(created.materialization.state, 'succeeded');
});
