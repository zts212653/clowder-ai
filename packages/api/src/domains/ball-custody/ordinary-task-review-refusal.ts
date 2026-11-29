import { readDurableLocalReviewFact } from '../cats/services/local-review-artifact.js';
import { isWithdrawnMessageSource } from '../cats/services/stores/admitted-system-source.js';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import type { OrdinaryTaskReviewRefusal } from './OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffService } from './OrdinaryTaskHandoffService.js';
import { prepareTaskReviewReturn, type ReviewParticipant } from './ordinary-task-review-continuation.js';

/** Revalidate source corrections before showing them to a participant of the exact review exchange. */
export async function readTaskReviewRefusal(
  service: OrdinaryTaskHandoffService | undefined,
  message: StoredMessage,
  viewer: Omit<ReviewParticipant, 'threadId'> & { threadId?: string },
): Promise<OrdinaryTaskReviewRefusal | undefined> {
  const stored = message.extra?.taskReviewRefusal;
  if (stored?.reason !== 'task_review_accepted_source_mismatch') return stored;
  if (!service || message.threadId !== viewer.threadId || message.userId !== viewer.userId) return;
  const source = await service.deps.messages.getById(message.id);
  if (
    !source ||
    isWithdrawnMessageSource(source) ||
    source.deliveryStatus === 'canceled' ||
    source.origin !== 'callback'
  )
    return;
  const refusal = source.extra?.taskReviewRefusal;
  const fact = readDurableLocalReviewFact(source);
  const author = source.mentions[0];
  if (
    refusal?.reason !== 'task_review_accepted_source_mismatch' ||
    source.extra?.taskHandoff ||
    source.extra?.taskReviewReturn ||
    source.extra?.crossPost ||
    source.extra?.taskHandoffInvalid ||
    source.threadId !== viewer.threadId ||
    source.userId !== viewer.userId ||
    !fact ||
    fact.verdict === 'commented' ||
    source.from?.kind !== 'agent' ||
    source.from.catId !== fact.reviewerCatId ||
    !author ||
    source.mentions.length !== 1 ||
    (viewer.catId !== fact.reviewerCatId && viewer.catId !== author) ||
    source.replyTo !== refusal.requestMessageId ||
    source.extra?.causal?.triggerMessageId !== refusal.requestMessageId
  )
    return;
  const request = await service.deps.messages.getById(refusal.requestMessageId);
  if (!request) return;
  const current = await prepareTaskReviewReturn(
    service,
    { userId: viewer.userId, threadId: source.threadId, catId: fact.reviewerCatId },
    author,
    request,
    fact.acceptedSourceRef,
  );
  const confirmed = current && 'taskReviewRefusal' in current ? current.taskReviewRefusal : undefined;
  if (
    confirmed?.reason === 'task_review_accepted_source_mismatch' &&
    confirmed.taskId === refusal.taskId &&
    confirmed.handoffMessageId === refusal.handoffMessageId &&
    confirmed.requestMessageId === refusal.requestMessageId &&
    confirmed.predecessorInvocationId === refusal.predecessorInvocationId &&
    confirmed.expectedAcceptedSource.acceptedSourceRef === refusal.expectedAcceptedSource.acceptedSourceRef &&
    confirmed.expectedAcceptedSource.acceptedRevision === refusal.expectedAcceptedSource.acceptedRevision
  )
    return confirmed;
}
