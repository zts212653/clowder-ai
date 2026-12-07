import { createHash } from 'node:crypto';
import { exactAssetVersionRefV1Schema, ownerTruthRefV1Schema, reviewSubjectRefSchema } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { z } from 'zod';
import { readDurableLocalReviewFact } from '../../../domains/cats/services/local-review-artifact.js';
import {
  canonicalGrowingSourceJson,
  deriveGrowingSourceMessageRevision,
  type IMessageStore,
  type StoredMessage,
} from '../../../domains/cats/services/stores/ports/MessageStore.js';

const nonEmpty = z.string().trim().min(1).max(2_000);
const timestamp = z.string().datetime({ offset: true });
const gitCommit = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u);

const base = {
  schemaVersion: z.literal(1),
  eventId: nonEmpty,
  occurredAt: timestamp,
};

const useReserved = z
  .object({
    ...base,
    type: z.literal('use_reserved'),
    reservationId: nonEmpty,
    assetVersionRef: exactAssetVersionRefV1Schema,
    userId: nonEmpty,
    invocationId: nonEmpty,
    threadId: nonEmpty,
    authorCatId: nonEmpty,
    reviewerCatId: nonEmpty,
    reviewSubjectRef: reviewSubjectRefSchema,
    reviewedHeadSha: gitCommit,
    acceptedSourceRef: nonEmpty,
    acceptedRevision: nonEmpty,
    consumerRef: ownerTruthRefV1Schema,
  })
  .strict();

const useDispatchBound = z
  .object({
    ...base,
    type: z.literal('use_dispatch_bound'),
    reservationId: nonEmpty,
    requestMessageId: nonEmpty,
    reviewerInvocationId: nonEmpty,
    deliveryStatus: z.enum(['attested', 'unconfirmed']),
    deliveredAssetVersionRef: exactAssetVersionRefV1Schema.optional(),
    deliveredPackageRevision: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .optional(),
    deliveryProofRef: ownerTruthRefV1Schema,
  })
  .strict();

const useRecorded = z
  .object({
    ...base,
    type: z.literal('use_recorded'),
    reservationId: nonEmpty,
    reviewMessageId: nonEmpty.optional(),
    dismissalReason: z.enum(['outside_local_review_scope', 'request_not_reviewable', 'route_replaced']).optional(),
    use: z.enum(['applied', 'dismissed', 'unconfirmed']),
    proofRef: ownerTruthRefV1Schema,
  })
  .strict();

const historicalReviewReceiptEvent = z
  .discriminatedUnion('type', [useReserved, useDispatchBound, useRecorded])
  .superRefine((event, context) => {
    if (event.type === 'use_dispatch_bound') {
      const hasVersion = event.deliveredAssetVersionRef !== undefined;
      const hasPackage = event.deliveredPackageRevision !== undefined;
      if (hasVersion !== hasPackage || (event.deliveryStatus === 'attested' && !hasVersion)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'attested delivery requires exact asset/package revisions; optional unconfirmed delivery refs move together',
        });
      }
      return;
    }
    if (event.type === 'use_recorded') {
      const validDismissal = event.use === 'dismissed' && event.dismissalReason && !event.reviewMessageId;
      const validReview = event.use !== 'dismissed' && event.reviewMessageId && !event.dismissalReason;
      if (validDismissal || validReview) return;
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'dismissed use requires only dismissalReason; applied/unconfirmed use requires only reviewMessageId',
      });
    }
  });

type RequestReviewUseReservationEvent = z.infer<typeof useReserved>;

const receiptEventTypes = new Set(['use_reserved', 'use_dispatch_bound', 'use_recorded']);

export interface RecordedReviewQuery {
  userId: string;
  threadId: string;
  authorCatId: string;
  reviewMessageId: string;
}
export interface RecordedReviewProof {
  revision: string;
  recordedAt: number;
}

function original(message: StoredMessage | null, query: RecordedReviewQuery): message is StoredMessage {
  return (
    !!message &&
    message.userId === query.userId &&
    message.threadId === query.threadId &&
    !message.deletedAt &&
    !message._tombstone &&
    !message.source
  );
}

function invocation(message: StoredMessage) {
  return message.extra?.stream?.turnInvocationId ?? message.extra?.stream?.invocationId;
}

function matchesRequestPacket(request: StoredMessage, reservation: RequestReviewUseReservationEvent): boolean {
  const lines = new Set(request.content.split('\n').map((line) => line.trim()));
  const handles = [...lines].filter((line) => line.startsWith('Request-Review-Consumption-Handle: '));
  const [handleLine] = handles;
  return (
    handles.length === 1 &&
    handleLine !== undefined &&
    createHash('sha256').update(handleLine.slice('Request-Review-Consumption-Handle: '.length)).digest('hex') ===
      reservation.reservationId &&
    lines.has(`Review-Subject-Ref: ${reservation.reviewSubjectRef}`) &&
    lines.has(`Reviewed-Head-Sha: ${reservation.reviewedHeadSha}`) &&
    lines.has(`Accepted-Source-Ref: ${reservation.acceptedSourceRef}`) &&
    lines.has(`Accepted-Revision: ${reservation.acceptedRevision}`)
  );
}

/** Read only server-written reservation/binding/receipt events; a verdict alone is not provenance. */
export async function readRecordedRequestReview(
  redis: Pick<RedisClient, 'lrange'>,
  messages: Pick<IMessageStore, 'getById'>,
  query: RecordedReviewQuery,
): Promise<RecordedReviewProof | null> {
  const review = await messages.getById(query.reviewMessageId);
  if (!original(review, query)) return null;
  const fact = readDurableLocalReviewFact(review);
  if (!fact) return null;
  // The historical receipt events share the old list with retired event families.
  // Only review reservation, binding and terminal receipt events are decoded here.
  const rows = await redis.lrange('capability-evolution:f100:request-review-owner:events', 0, -1);
  const events = rows.flatMap((row) => {
    const event: unknown = JSON.parse(row);
    return event &&
      typeof event === 'object' &&
      'type' in event &&
      typeof event.type === 'string' &&
      receiptEventTypes.has(event.type)
      ? [historicalReviewReceiptEvent.parse(event)]
      : [];
  });
  for (const recorded of events) {
    if (recorded.type !== 'use_recorded' || recorded.use === 'dismissed' || recorded.reviewMessageId !== review.id)
      continue;
    const reservation = events.find(
      (event): event is RequestReviewUseReservationEvent =>
        event.type === 'use_reserved' && event.reservationId === recorded.reservationId,
    );
    const binding = events.find(
      (event): event is z.infer<typeof useDispatchBound> =>
        event.type === 'use_dispatch_bound' && event.reservationId === recorded.reservationId,
    );
    if (
      !reservation ||
      !binding ||
      reservation.userId !== query.userId ||
      reservation.threadId !== query.threadId ||
      reservation.authorCatId !== query.authorCatId ||
      reservation.reviewerCatId === query.authorCatId ||
      reservation.reviewerCatId !== fact.reviewerCatId ||
      reservation.reviewSubjectRef !== fact.reviewSubjectRef ||
      reservation.reviewedHeadSha !== fact.reviewedHeadSha ||
      reservation.acceptedSourceRef !== fact.acceptedSourceRef ||
      reservation.acceptedRevision !== fact.acceptedRevision ||
      invocation(review) !== binding.reviewerInvocationId
    )
      continue;
    const request = await messages.getById(binding.requestMessageId);
    if (
      !original(request, query) ||
      request.catId !== query.authorCatId ||
      invocation(request) !== reservation.invocationId ||
      ![...request.mentions, ...(request.extra?.targetCats ?? [])].includes(reservation.reviewerCatId)
    )
      continue;
    if (!matchesRequestPacket(request, reservation)) continue;
    const order = [
      Date.parse(reservation.occurredAt),
      request.timestamp,
      Date.parse(binding.occurredAt),
      review.timestamp,
      Date.parse(recorded.occurredAt),
    ];
    if (order.some((value, index) => !Number.isFinite(value) || value < (order[index - 1] ?? Number.NEGATIVE_INFINITY)))
      continue;
    return {
      recordedAt: Date.parse(recorded.occurredAt),
      revision: `sha256:${createHash('sha256')
        .update(
          canonicalGrowingSourceJson({
            reservation,
            binding,
            recorded,
            requestRevision: deriveGrowingSourceMessageRevision(request),
          }),
        )
        .digest('hex')}`,
    };
  }
  return null;
}
