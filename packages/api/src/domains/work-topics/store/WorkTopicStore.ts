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

/**
 * Persistence port for WorkTopic records.
 *
 * Member mutations and the owning `Thread.workTopicId` projection must stay
 * consistent: implementations return the new `membershipVersion` so callers
 * can persist the reverse projection in the same logical step.
 */
export interface IWorkTopicStore {
  createTopic(topic: WorkTopic): Promise<void>;
  getTopic(topicId: string): Promise<WorkTopic | null>;
  listTopics(userId: string, options?: WorkTopicStoreListOptions): Promise<WorkTopic[]>;
  /** Full record replace; the service owns field merging and timestamps. */
  saveTopic(topic: WorkTopic): Promise<void>;

  listDirectories(topicId: string): Promise<WorkTopicDirectoryBinding[]>;
  getDirectory(topicId: string, bindingId: string): Promise<WorkTopicDirectoryBinding | null>;
  putDirectory(binding: WorkTopicDirectoryBinding): Promise<void>;
  deleteDirectory(topicId: string, bindingId: string): Promise<boolean>;

  /** Returns the new membership version after the add. */
  addMember(input: { userId: string; topicId: string; threadId: string; joinedAt: number }): Promise<number>;
  /** Returns the new membership version after the removal (unchanged when absent). */
  removeMember(input: { userId: string; topicId: string; threadId: string }): Promise<number>;
  listMembers(userId: string, topicId: string): Promise<string[]>;
  getMembershipVersion(topicId: string): Promise<number>;

  listDeliveries(topicId: string): Promise<WorkTopicDelivery[]>;
  getDeliveryByIdempotencyKey(topicId: string, idempotencyKey: string): Promise<WorkTopicDelivery | null>;
  putDelivery(delivery: WorkTopicDelivery): Promise<void>;

  getThreadCreateTicket(userId: string, idempotencyKey: string): Promise<WorkTopicThreadCreateTicket | null>;
  putThreadCreateTicket(userId: string, idempotencyKey: string, ticket: WorkTopicThreadCreateTicket): Promise<void>;
}
