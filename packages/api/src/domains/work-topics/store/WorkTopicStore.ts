import type { WorkTopic, WorkTopicDelivery, WorkTopicDirectoryBinding, WorkTopicStatus } from '@cat-cafe/shared';

/** Idempotent conversation-creation ticket for `POST /api/threads`. */
export interface WorkTopicThreadCreateTicket {
  readonly threadId: string;
  readonly workTopicId: string;
  /** Explicitly requested binding; `null` means "resolved from topic defaults". */
  readonly requestedBindingId: string | null;
  readonly resolvedProjectPath: string;
  /**
   * `pending` until membership+projection committed. A committed ticket replays
   * read-only so a later user action (e.g. moving the conversation out) is never
   * undone; a pending ticket may repair its own partial commit. Absent = legacy
   * ticket, treated as committed.
   */
  readonly state?: 'pending' | 'committed';
  /** Original request title, persisted so a retry can explain what it replays. */
  readonly requestedTitle?: string | null;
}

/**
 * Ticket commit carried BY the membership change.
 *
 * Membership + the `committed` marker must land together: a crash between the two
 * would leave a `pending` ticket whose replay could re-add a conversation the user
 * has already moved out.
 */
export interface WorkTopicTicketCommit {
  readonly userId: string;
  readonly idempotencyKey: string;
  readonly ticket: WorkTopicThreadCreateTicket;
}

export interface WorkTopicStoreListOptions {
  readonly status?: WorkTopicStatus | 'all';
}

export type MemberMutationFailureReason =
  | 'topic_missing'
  | 'thread_missing'
  | 'thread_conflict'
  /** The conversation is no longer in the claimed source topic (stale transfer). */
  | 'transfer_stale';

/**
 * Membership result. `changed:false` means the write was an idempotent no-op
 * (same version returned); the projection is still guaranteed to be current.
 */
export type MemberMutationResult =
  | {
      readonly ok: true;
      readonly version: number;
      readonly changed: boolean;
      readonly fromVersion?: number;
      /** The ticket was already committed: membership was NOT mutated (late request). */
      readonly ticketAlreadyCommitted?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: MemberMutationFailureReason;
      /** Current owning topic when known (stale transfer / projection conflict). */
      readonly currentTopicId?: string | null;
    };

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
  /**
   * Update topic fields. `membershipVersion` is store-owned: it only changes with
   * membership mutations, so a stale topic snapshot can never roll it back.
   */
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
    /** Committed together with this membership change, never as a second write. */
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult>;

  transferMember(input: {
    userId: string;
    threadId: string;
    fromTopicId: string;
    toTopicId: string;
    at: number;
    commitTicket?: WorkTopicTicketCommit;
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
  /**
   * Persist the creation ticket.
   *
   * Returns alse when the write would regress a committed ticket to pending`n   * (a late request after a completed one must never reopen the decision).
   */
  putThreadCreateTicket(userId: string, idempotencyKey: string, ticket: WorkTopicThreadCreateTicket): Promise<boolean>;
}
