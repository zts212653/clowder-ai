import type { WorkTopic, WorkTopicDelivery, WorkTopicDirectoryBinding, WorkTopicStatus } from '@cat-cafe/shared';

/** Idempotent conversation-creation ticket for `POST /api/threads`. */
export interface WorkTopicThreadCreateTicket {
  readonly threadId: string;
  readonly workTopicId: string;
  /** Explicitly requested binding; `null` means "resolved from topic defaults". */
  readonly requestedBindingId: string | null;
  readonly resolvedProjectPath: string;
}

export interface WorkTopicStoreListOptions {
  readonly status?: WorkTopicStatus | 'all';
}

export type MemberMutationFailureReason = 'topic_missing' | 'thread_missing' | 'thread_conflict';

/**
 * Membership result. `changed:false` means the write was an idempotent no-op
 * (same version returned); the projection is still guaranteed to be current.
 */
export type MemberMutationResult =
  | { readonly ok: true; readonly version: number; readonly changed: boolean; readonly fromVersion?: number }
  | { readonly ok: false; readonly reason: MemberMutationFailureReason };

/**
 * Persistence port for WorkTopic records.
 *
 * Membership, `membershipVersion`, the topic list score and (when the store
 * declares `ownsThreadProjection`) `Thread.workTopicId` must move as one change;
 * there is no window in which the member index and the reverse projection
 * disagree.
 */
export interface IWorkTopicStore {
  /** True when `mutateMember`/`transferMember` also write `Thread.workTopicId` atomically. */
  readonly ownsThreadProjection?: boolean;

  createTopic(topic: WorkTopic): Promise<void>;
  getTopic(topicId: string): Promise<WorkTopic | null>;
  listTopics(userId: string, options?: WorkTopicStoreListOptions): Promise<WorkTopic[]>;
  /** Full record replace; the service owns field merging and timestamps. */
  saveTopic(topic: WorkTopic): Promise<void>;

  listDirectories(topicId: string): Promise<WorkTopicDirectoryBinding[]>;
  getDirectory(topicId: string, bindingId: string): Promise<WorkTopicDirectoryBinding | null>;
  putDirectory(binding: WorkTopicDirectoryBinding): Promise<void>;
  deleteDirectory(topicId: string, bindingId: string): Promise<boolean>;

  mutateMember(input: {
    userId: string;
    topicId: string;
    threadId: string;
    at: number;
    mode: 'add' | 'remove';
  }): Promise<MemberMutationResult>;

  transferMember(input: {
    userId: string;
    threadId: string;
    fromTopicId: string;
    toTopicId: string;
    at: number;
  }): Promise<MemberMutationResult>;

  listMembers(userId: string, topicId: string): Promise<string[]>;
  getMembershipVersion(topicId: string): Promise<number>;

  listDeliveries(topicId: string): Promise<WorkTopicDelivery[]>;
  getDeliveryByIdempotencyKey(topicId: string, idempotencyKey: string): Promise<WorkTopicDelivery | null>;
  /** Atomic insert; the same idempotency key always resolves one delivery. */
  claimDelivery(
    delivery: WorkTopicDelivery,
  ): Promise<{ readonly delivery: WorkTopicDelivery; readonly created: boolean }>;

  getThreadCreateTicket(userId: string, idempotencyKey: string): Promise<WorkTopicThreadCreateTicket | null>;
  putThreadCreateTicket(userId: string, idempotencyKey: string, ticket: WorkTopicThreadCreateTicket): Promise<void>;
}
