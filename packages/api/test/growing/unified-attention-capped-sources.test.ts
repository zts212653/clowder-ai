import assert from 'node:assert/strict';
import { test } from 'node:test';
import { F128ApprovalAdapter } from '../../src/domains/approval-hub/adapters/F128ApprovalAdapter.js';
import { F225ApprovalAdapter } from '../../src/domains/approval-hub/adapters/F225ApprovalAdapter.js';

test('all capped approval adapters read the whole owner snapshot rather than a default source page', async () => {
  const rows = Array.from({ length: 125 }, (_, index) => ({
    proposalId: `proposal-${index}`,
    id: `proposal-${index}`,
    candidateId: `proposal-${index}`,
    ownerUserId: 'owner',
    userId: 'owner',
    createdBy: 'owner',
    sourceCatId: 'codex61-sol',
    catId: 'codex61-sol',
    requesterCatId: 'codex61-sol',
    sourceThreadId: 'source',
    threadId: 'source',
    createdAt: index + 1,
    status: 'pending',
    title: 'Thread',
    quote: 'Taste',
    dimension: 'code',
    rationale: 'Profile',
    signalProvenance: { kind: 'explicit_request' },
    note: { done: 'Session complete' },
    personDraft: { displayName: 'Person' },
    claimDrafts: [],
    remainingDraftIds: [],
  }));
  const read = (_owner: string, limit = 100) => rows.slice(0, limit);
  const cases = [
    new F128ApprovalAdapter({ listPending: read } as unknown as ConstructorParameters<typeof F128ApprovalAdapter>[0]),
    new F225ApprovalAdapter({ listPendingByUser: read } as unknown as ConstructorParameters<
      typeof F225ApprovalAdapter
    >[0]),
  ];
  for (const adapter of cases) {
    const items = await adapter.listPending('owner');
    assert.equal(items.length, 125, adapter.featureId);
    assert.equal(new Set(items.map((item) => item.proposalId)).size, 125, adapter.featureId);
    assert(
      items.every((item) => item.ownerUserId === 'owner'),
      adapter.featureId,
    );
  }
});
