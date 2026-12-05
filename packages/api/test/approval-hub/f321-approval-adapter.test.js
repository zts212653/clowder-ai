import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { F321ApprovalAdapter } from '../../dist/domains/approval-hub/adapters/F321ApprovalAdapter.js';
import { InMemoryEventMemoryCorrectionProposalStore } from '../../dist/domains/memory/event/InMemoryEventMemoryCorrectionProposalStore.js';

describe('F321ApprovalAdapter', () => {
  it('computes staleAt as createdAt + 7 days and leaves hard expiresAt unset', async () => {
    const store = new InMemoryEventMemoryCorrectionProposalStore();
    const proposal = await store.create({
      proposalId: 'prop-f321-stale',
      eventId: 'evt-original',
      expectedRevision: `sha256:${'a'.repeat(64)}`,
      reason: 'unsupported_by_source',
      suggestedPatch: { summary: 'A narrower source-supported summary.' },
      ownerUserId: 'user-1',
      sourceCatId: 'codex-sol',
      sourceThreadId: 'thread-suggestion',
      sourceInvocationId: 'invocation-suggestion',
      source: { threadId: 'thread-original', messageId: 'message-original' },
      clientRequestId: 'event-correction:018f2d5e-9f45-7d8c-a829-88f6440a4f16',
      approvalOriginRef: { kind: 'message', threadId: 'thread-suggestion', messageId: 'message-suggestion' },
    });
    await store.commitEnvelope(proposal.proposalId, {
      canonicalProposalId: proposal.proposalId,
      sourceFeatureId: 'F321',
      ownerUserId: 'user-1',
      requesterCatId: 'codex-sol',
      originRef: { kind: 'message', threadId: 'thread-suggestion', messageId: 'message-suggestion' },
      approvalCardRef: { threadId: 'thread-suggestion', messageId: 'message-card' },
      createdAt: proposal.createdAt,
    });

    const adapter = new F321ApprovalAdapter(store);
    const [item] = await adapter.listPending('user-1');
    assert.equal(item.staleAt, proposal.createdAt + 7 * 24 * 60 * 60 * 1000);
    assert.equal(item.expiresAt, undefined);
  });
});
