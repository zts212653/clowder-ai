import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tasteDecisionSnapshot } from '../dist/domains/taste/services/taste-decision-snapshot.js';
import { watcherMemoryOriginFixture } from './helpers/watcher-memory-origin-fixture.js';

for (const ordinary of [false, true]) {
  for (const target of ['profile', 'taste']) {
    for (const action of ['approve', 'reject']) {
      test(`${ordinary ? 'ordinary' : 'watcher'} ${target} ${action} uses the real receipt hooks with intervening chat`, async (t) => {
        const f = await watcherMemoryOriginFixture(t, { ordinary, humanOrigin: true });
        const submitted = await f.post(f.draft(target, f.human.id));
        assert.equal(submitted.json().results[0].statusCode, 200, submitted.body);
        const [proposal] = await f.pending(target);
        const id = target === 'profile' ? proposal.proposalId : proposal.id;
        const pendingView = (await f.approvalRegistry.listPending('alice')).find((item) => item.proposalId === id);
        assert.equal(
          pendingView.detail.sourceRole,
          ordinary ? undefined : 'watcher',
          'pending projection carries the authenticated role',
        );
        const cardId = proposal.publication.envelope.approvalCardRef.messageId;
        await f.source({
          content: 'An unrelated message between the approval card and its outcome',
          timestamp: Date.now(),
        });
        const session = await f.app.inject({ method: 'GET', url: '/api/session' });
        const response = await f.app.inject({
          method: 'POST',
          url: `/api/${target === 'profile' ? 'profile-updates' : 'taste-proposals'}/${id}/${action}`,
          headers: {
            cookie: session.headers['set-cookie'].split(';', 1)[0],
            origin: 'http://localhost:3003',
            'x-csrf-token': session.json().csrfToken,
          },
          payload:
            action === 'approve' && target === 'taste'
              ? { decisionDigest: tasteDecisionSnapshot(proposal).digest }
              : action === 'reject'
                ? { rejectionReason: 'Please keep the original' }
                : {},
        });
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(response.headers['x-approval-receipt-status'], 'complete');
        const decided = target === 'profile' ? await f.profiles.get(id) : await f.tastes.get(id);
        assert.equal(decided.status, action === 'approve' ? 'approved' : 'rejected');
        assert.equal(decided.publication.envelope.requesterCatId, 'codex62-sol');
        const card = await f.messages.getById(cardId);
        assert.ok(card && !card.deletedAt, 'the original approval card remains the result entry');
        if (!ordinary) assert.equal(card.from.kind, 'system');
        const receipts = (await f.messages.getByThread('thread', 100)).filter(
          (m) => m.source?.meta?.approvalDecisionReceipt,
        );
        assert.equal(
          receipts.length,
          ordinary ? 1 : 0,
          'watcher memory must not add a publicly signed decision result',
        );
        if (ordinary) assert.equal(receipts[0].source.meta.approvalDecisionReceipt.requesterCatId, 'codex62-sol');
        assert.deepEqual(f.receiptOutbox.list(), []);
        assert.deepEqual(f.receiptWarnings, []);
        f.receiptService.prepare({
          ownerUserId: 'alice',
          producerId: target === 'profile' ? 'F231' : 'F221',
          canonicalProposalId: id,
        });
        assert.equal(f.receiptOutbox.list().length, 1);
        assert.equal(await f.receiptService.recover(), true);
        assert.equal(
          (await f.messages.getByThread('thread', 100)).filter((m) => m.source?.meta?.approvalDecisionReceipt).length,
          ordinary ? 1 : 0,
        );
      });
    }
  }
}
