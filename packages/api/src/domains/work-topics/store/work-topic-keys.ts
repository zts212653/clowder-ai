import { createHash } from 'node:crypto';

/**
 * Redis key layout for WorkTopic storage.
 *
 * All keys follow spec §5.2 and live next to `thread:*` in the same Redis
 * database so member/thread projections never need a cross-store transaction.
 */
export const WorkTopicKeys = {
  /** Hash: WorkTopic fields (+ JSON `topicDir`). */
  detail: (topicId: string) => `wt:detail:${topicId}`,
  /** ZSet: user's topics, score = updatedAt. */
  userList: (userId: string) => `wt:user:${userId}:ids`,
  /** Hash: bindingId -> JSON(WorkTopicDirectoryBinding). */
  directories: (topicId: string) => `wt:dirs:${topicId}`,
  /** ZSet: threadId, score = joinedAt. Per-topic query is O(M). */
  members: (userId: string, topicId: string) => `wt:members:${userId}:${topicId}`,
  /** ZSet: delivery list ordered by createdAt. */
  deliveries: (topicId: string) => `wt:deliveries:${topicId}`,
  /** Hash: deliveryId -> JSON(WorkTopicDelivery). */
  deliveryRecords: (topicId: string) => `wt:delivery-records:${topicId}`,
  /** Hash: idempotencyKey -> deliveryId. */
  deliveryIdempotency: (topicId: string) => `wt:delivery-idem:${topicId}`,
  /** String (JSON): `{ threadId, workTopicId, requestedBindingId, resolvedProjectPath }`. */
  threadCreateTicket: (userId: string, idempotencyKey: string) =>
    `wt:thread-create-idem:${userId}:${createHash('sha256').update(idempotencyKey).digest('hex')}`,
} as const;
