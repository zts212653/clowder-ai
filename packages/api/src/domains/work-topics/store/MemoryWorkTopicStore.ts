import type { WorkTopic, WorkTopicDelivery, WorkTopicDirectoryBinding, WorkTopicStatus } from '@cat-cafe/shared';
import type {
  IWorkTopicStore,
  MemberMutationResult,
  WorkTopicStoreListOptions,
  WorkTopicThreadCreateTicket,
  WorkTopicTicketCommit,
} from './WorkTopicStore.js';

/**
 * Test-only options. When `project`/`readProjection` are supplied the store owns
 * the reverse `Thread.workTopicId` projection (production parity: the projection
 * and the member index move as one change).
 */
export interface MemoryWorkTopicStoreOptions {
  readonly project?: (threadId: string, workTopicId: string | null) => void;
  readonly readProjection?: (threadId: string) => string | null;
}

/**
 * In-memory port for unit tests; mirrors Redis semantics.
 *
 * Single-threaded, so applying the projection first and then the member sets is
 * atomic for tests. Without a `project` hook the service applies the projection
 * itself after the mutation (Redis-less dev path).
 */
export class MemoryWorkTopicStore implements IWorkTopicStore {
  readonly ownsThreadProjection: boolean;

  private readonly topics = new Map<string, WorkTopic>();
  private readonly directories = new Map<string, Map<string, WorkTopicDirectoryBinding>>();
  private readonly members = new Map<string, Map<string, number>>();
  private readonly deliveries = new Map<string, WorkTopicDelivery[]>();
  private readonly deliveryIdempotency = new Map<string, Map<string, string>>();
  private readonly threadCreateTickets = new Map<string, WorkTopicThreadCreateTicket>();
  private readonly project: ((threadId: string, workTopicId: string | null) => void) | undefined;
  private readonly readProjection: ((threadId: string) => string | null) | undefined;

  constructor(options?: MemoryWorkTopicStoreOptions) {
    this.project = options?.project;
    this.readProjection = options?.readProjection;
    this.ownsThreadProjection = options?.project !== undefined;
  }

  private clone<T>(value: T): T {
    return structuredClone(value);
  }

  private memberMap(userId: string, topicId: string): Map<string, number> {
    const key = `${userId}:${topicId}`;
    let map = this.members.get(key);
    if (!map) {
      map = new Map<string, number>();
      this.members.set(key, map);
    }
    return map;
  }

  private bumpMembership(topicId: string, at: number): number {
    const topic = this.topics.get(topicId);
    if (!topic) return -1;
    const next: WorkTopic = { ...topic, membershipVersion: topic.membershipVersion + 1, updatedAt: at };
    this.topics.set(topicId, next);
    return next.membershipVersion;
  }

  async createTopic(topic: WorkTopic): Promise<void> {
    if (this.topics.has(topic.id)) throw new Error(`WorkTopic ${topic.id} already exists`);
    this.topics.set(topic.id, this.clone(topic));
  }

  async getTopic(topicId: string): Promise<WorkTopic | null> {
    const topic = this.topics.get(topicId);
    return topic ? this.clone(topic) : null;
  }

  async listTopics(userId: string, options?: WorkTopicStoreListOptions): Promise<WorkTopic[]> {
    const status = options?.status ?? 'active';
    return [...this.topics.values()]
      .filter((topic) => topic.ownerUserId === userId)
      .filter((topic) => status === 'all' || topic.status === (status as WorkTopicStatus))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
      .map((topic) => this.clone(topic));
  }

  async saveTopic(topic: WorkTopic): Promise<void> {
    const existing = this.topics.get(topic.id);
    if (!existing) throw new Error(`WorkTopic ${topic.id} does not exist`);
    // membershipVersion is store-owned; a stale snapshot must not roll it back.
    this.topics.set(topic.id, this.clone({ ...topic, membershipVersion: existing.membershipVersion }));
  }

  async listDirectories(topicId: string): Promise<WorkTopicDirectoryBinding[]> {
    const map = this.directories.get(topicId);
    if (!map) return [];
    return [...map.values()]
      .sort((left, right) => left.createdAt - right.createdAt || left.bindingId.localeCompare(right.bindingId))
      .map((binding) => this.clone(binding));
  }

  async getDirectory(topicId: string, bindingId: string): Promise<WorkTopicDirectoryBinding | null> {
    const binding = this.directories.get(topicId)?.get(bindingId);
    return binding ? this.clone(binding) : null;
  }

  async putDirectory(binding: WorkTopicDirectoryBinding): Promise<void> {
    let map = this.directories.get(binding.topicId);
    if (!map) {
      map = new Map<string, WorkTopicDirectoryBinding>();
      this.directories.set(binding.topicId, map);
    }
    map.set(binding.bindingId, this.clone(binding));
  }

  async deleteDirectory(topicId: string, bindingId: string): Promise<boolean> {
    return this.directories.get(topicId)?.delete(bindingId) ?? false;
  }

  /** A committed ticket is final: a late request must not mutate membership again. */
  private ticketAlreadyCommitted(commit: WorkTopicTicketCommit | undefined): boolean {
    if (!commit) return false;
    const current = this.threadCreateTickets.get(`${commit.userId}:${commit.idempotencyKey}`);
    return current?.state === 'committed';
  }

  /** Commit the ticket inside the same synchronous change (test parity with Lua). */
  private commitTicket(input: { commitTicket?: WorkTopicTicketCommit }): void {
    const commit = input.commitTicket;
    if (!commit) return;
    this.threadCreateTickets.set(`${commit.userId}:${commit.idempotencyKey}`, this.clone(commit.ticket));
  }

  async mutateMember(input: {
    userId: string;
    topicId: string;
    threadId: string;
    at: number;
    mode: 'add' | 'remove';
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult> {
    const topic = this.topics.get(input.topicId);
    if (!topic) return { ok: false, reason: 'topic_missing' };
    if (this.ticketAlreadyCommitted(input.commitTicket)) {
      return { ok: true, version: topic.membershipVersion, changed: false, ticketAlreadyCommitted: true };
    }
    if (input.mode === 'add') {
      const current = this.readProjection?.(input.threadId);
      if (current && current !== input.topicId) return { ok: false, reason: 'thread_conflict' };
    }
    // Projection first: if it throws, no member mutation has happened yet.
    this.project?.(input.threadId, input.mode === 'remove' ? null : input.topicId);
    const map = this.memberMap(input.userId, input.topicId);
    if (input.mode === 'add') {
      if (map.has(input.threadId)) {
        this.commitTicket(input);
        return { ok: true, version: topic.membershipVersion, changed: false };
      }
      map.set(input.threadId, input.at);
      const version = this.bumpMembership(input.topicId, input.at);
      this.commitTicket(input);
      return { ok: true, version, changed: true };
    }
    if (!map.delete(input.threadId)) {
      this.commitTicket(input);
      return { ok: true, version: topic.membershipVersion, changed: false };
    }
    const version = this.bumpMembership(input.topicId, input.at);
    this.commitTicket(input);
    return { ok: true, version, changed: true };
  }

  async transferMember(input: {
    userId: string;
    threadId: string;
    fromTopicId: string;
    toTopicId: string;
    at: number;
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult> {
    const target = this.topics.get(input.toTopicId);
    if (!target) return { ok: false, reason: 'topic_missing' };
    const from = this.topics.get(input.fromTopicId);
    if (!from) return { ok: false, reason: 'topic_missing' };
    if (this.ticketAlreadyCommitted(input.commitTicket)) {
      return { ok: true, version: target.membershipVersion, changed: false, ticketAlreadyCommitted: true };
    }
    // The claimed source must still own the conversation: two stale transfers must
    // not both succeed and leave it in two topics.
    const current = this.readProjection?.(input.threadId);
    if (this.readProjection && current !== input.fromTopicId) {
      return { ok: false, reason: 'transfer_stale', currentTopicId: current ?? null };
    }
    const fromMembers = this.memberMap(input.userId, input.fromTopicId);
    if (!fromMembers.has(input.threadId)) {
      return { ok: false, reason: 'transfer_stale', currentTopicId: current ?? null };
    }
    // Projection first: a projection failure leaves every member set untouched, so
    // the conversation can never be owned by two topics.
    this.project?.(input.threadId, input.toTopicId);
    fromMembers.delete(input.threadId);
    const fromVersion = this.bumpMembership(input.fromTopicId, input.at);
    this.memberMap(input.userId, input.toTopicId).set(input.threadId, input.at);
    const toVersion = this.bumpMembership(input.toTopicId, input.at);
    this.commitTicket(input);
    return { ok: true, version: toVersion, changed: true, fromVersion };
  }

  async listMembers(userId: string, topicId: string): Promise<string[]> {
    return [...this.memberMap(userId, topicId).entries()]
      .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]))
      .map(([threadId]) => threadId);
  }

  async getMembershipVersion(topicId: string): Promise<number> {
    return this.topics.get(topicId)?.membershipVersion ?? 0;
  }

  async listDeliveries(topicId: string): Promise<WorkTopicDelivery[]> {
    return (this.deliveries.get(topicId) ?? [])
      .slice()
      .sort((left, right) => right.createdAt - left.createdAt || right.deliveryId.localeCompare(left.deliveryId))
      .map((delivery) => this.clone(delivery));
  }

  async getDeliveryByIdempotencyKey(topicId: string, idempotencyKey: string): Promise<WorkTopicDelivery | null> {
    const deliveryId = this.deliveryIdempotency.get(topicId)?.get(idempotencyKey);
    if (!deliveryId) return null;
    const delivery = (this.deliveries.get(topicId) ?? []).find((candidate) => candidate.deliveryId === deliveryId);
    return delivery ? this.clone(delivery) : null;
  }

  async claimDelivery(
    delivery: WorkTopicDelivery,
  ): Promise<{ readonly delivery: WorkTopicDelivery; readonly created: boolean }> {
    const key = delivery.idempotencyKey;
    if (key) {
      const existingId = this.deliveryIdempotency.get(delivery.topicId)?.get(key);
      const existing = existingId
        ? (this.deliveries.get(delivery.topicId) ?? []).find((candidate) => candidate.deliveryId === existingId)
        : undefined;
      if (existing) return { delivery: this.clone(existing), created: false };
    }
    const list = this.deliveries.get(delivery.topicId) ?? [];
    if (!list.some((candidate) => candidate.deliveryId === delivery.deliveryId)) {
      list.push(this.clone(delivery));
      this.deliveries.set(delivery.topicId, list);
    }
    if (key) {
      let index = this.deliveryIdempotency.get(delivery.topicId);
      if (!index) {
        index = new Map<string, string>();
        this.deliveryIdempotency.set(delivery.topicId, index);
      }
      index.set(key, delivery.deliveryId);
    }
    return { delivery: this.clone(delivery), created: true };
  }

  async getThreadCreateTicket(userId: string, idempotencyKey: string): Promise<WorkTopicThreadCreateTicket | null> {
    const ticket = this.threadCreateTickets.get(`${userId}:${idempotencyKey}`);
    return ticket ? this.clone(ticket) : null;
  }

  async putThreadCreateTicket(
    userId: string,
    idempotencyKey: string,
    ticket: WorkTopicThreadCreateTicket,
  ): Promise<boolean> {
    const key = `${userId}:${idempotencyKey}`;
    const current = this.threadCreateTickets.get(key);
    if (current?.state === 'committed' && ticket.state === 'pending') return false;
    this.threadCreateTickets.set(key, this.clone(ticket));
    return true;
  }
}
