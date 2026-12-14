import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { CatId } from '@cat-cafe/shared';
import { readRecordedRequestReview } from '../../src/infrastructure/scheduler/development-return/recorded-review-provenance.js';
import type { createDevelopmentReturnFixture } from './development-return-fixture.js';

export async function reviewedExecution(
  f: Awaited<ReturnType<typeof createDevelopmentReturnFixture>>,
  unbound = false,
) {
  const humanMessageId = f.input.sourceActionRef.slice('message:'.length);
  const tuple = {
    reviewSubjectRef: `task:work:${f.input.taskId}`,
    reviewedHeadSha: 'b'.repeat(40),
    acceptedSourceRef: `${f.actor.threadId}#${humanMessageId}`,
    acceptedRevision: humanMessageId,
  };
  const handle = 'legacy-review-receipt-handle';
  const reservationId = createHash('sha256').update(handle).digest('hex');
  const occurredAt = new Date(f.service.now()).toISOString();
  const base = { schemaVersion: 1, occurredAt, reservationId };
  const receiptRef = { ownerFeatureId: 'F100', ownerStateRef: 'receipt:legacy-review' };
  const rows: Record<string, unknown>[] = [
    {
      ...base,
      type: 'use_reserved',
      eventId: 'legacy-review-reserved',
      assetVersionRef: {
        ownerFeatureId: 'F100',
        ownerStateRef: 'skill:cat-cafe-skills/request-review/SKILL.md',
        assetKind: 'skill',
        assetId: 'cat-cafe-skills/request-review/SKILL.md',
        version: 'a'.repeat(64),
      },
      userId: f.actor.userId,
      threadId: f.actor.threadId,
      invocationId: 'author-inv',
      authorCatId: f.actor.catId,
      reviewerCatId: 'opus',
      ...tuple,
      consumerRef: receiptRef,
    },
  ];
  const ledger = { read: async () => rows, rawRows: [] as string[] };
  f.service.deps.readReviewProvenance = (query) =>
    readRecordedRequestReview(
      {
        async lrange(key, start, stop) {
          assert.deepEqual([key, start, stop], ['capability-evolution:f100:request-review-owner:events', 0, -1]);
          return [...ledger.rawRows, ...(await ledger.read()).map((row) => JSON.stringify(row))];
        },
      },
      f.messages,
      query,
    );
  const request = f.messages.append({
    userId: f.actor.userId,
    threadId: f.actor.threadId,
    from: { kind: 'agent', catId: f.actor.catId as CatId },
    content: [
      `Review-Subject-Ref: ${tuple.reviewSubjectRef}`,
      `Reviewed-Head-Sha: ${tuple.reviewedHeadSha}`,
      `Request-Review-Consumption-Handle: ${handle}`,
      `Accepted-Source-Ref: ${tuple.acceptedSourceRef}`,
      `Accepted-Revision: ${tuple.acceptedRevision}`,
    ].join('\n'),
    mentions: ['opus'],
    timestamp: f.service.now(),
    extra: { stream: { invocationId: 'author-inv' } },
  });
  const review = f.messages.append({
    userId: f.actor.userId,
    threadId: f.actor.threadId,
    from: { kind: 'agent', catId: 'opus' },
    content: 'Plan approved; execution and product acceptance remain outstanding.',
    mentions: [],
    timestamp: f.service.now(),
    extra: {
      stream: { invocationId: 'reviewer-inv' },
      localReviewVerdict: {
        ...tuple,
        verdict: 'approved',
        clientMessageId: 'independent-plan-review',
      },
    },
  });
  if (!unbound) {
    rows.push(
      {
        ...base,
        type: 'use_dispatch_bound',
        eventId: 'legacy-review-bound',
        requestMessageId: request.id,
        reviewerInvocationId: 'reviewer-inv',
        deliveryStatus: 'unconfirmed',
        deliveryProofRef: receiptRef,
      },
      {
        ...base,
        type: 'use_recorded',
        eventId: 'legacy-review-recorded',
        reviewMessageId: review.id,
        use: 'unconfirmed',
        proofRef: receiptRef,
      },
    );
  }
  const proposal = f.proposals.create({
    sourceThreadId: f.actor.threadId,
    sourceCatId: f.actor.catId,
    sourceInvocationId: 'after-review',
    sourceMessageId: review.id,
    title: 'Execute the reviewed work',
    reason: 'Original owner continues the authorized Task after plan review',
    parentThreadId: f.actor.threadId,
    preferredCats: [f.actor.catId],
    projectPath: process.cwd(),
    createdBy: f.actor.userId,
    reportingMode: 'final-only',
  });
  const child = f.threads.create(f.actor.userId, 'Execution', process.cwd(), f.actor.threadId, {
    createdFromProposalId: proposal.proposalId,
    sourceThreadId: f.actor.threadId,
    approvedBy: f.actor.userId,
    approvedAt: f.service.now(),
  });
  f.proposals.claimForApproval({ proposalId: proposal.proposalId, approvedBy: f.actor.userId });
  f.proposals.finalizeApproval({ proposalId: proposal.proposalId, createdThreadId: child.id });
  return {
    review,
    request,
    ledger,
    proposal,
    child,
    input: { ...f.input, executionThreadId: child.id, sourceActionRef: `message:${review.id}` },
  };
}
