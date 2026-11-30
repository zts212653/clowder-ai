import type { WorkTopic, WorkTopicDelivery, WorkTopicDirectoryBinding, WorkTopicStatus } from '@cat-cafe/shared';
import type { IWorkTopicStore, WorkTopicStoreListOptions, WorkTopicThreadCreateTicket } from './WorkTopicStore.js';

/** In-memory port for unit tests; mirrors Redis semantics (including monotonic membership). */
export class MemoryWorkTopicStore implements IWorkTopicStore {
  private readonly topics = new Map<string, WorkTopic>();
  private readonly directories = new Map<string, Map<string, WorkTopicDirectoryBinding>>();
  private readonly members = new Map<string, Map<string, number>>();
  private readonly deliveries = new Map<string, WorkTopicDelivery[]>();
  private readonly deliveryIdempotency = new Map<string, Map<string, string>>();
  private readonly threadCreateTickets = new Map<string, WorkTopicThreadCreateTicket>();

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

  private topicCloned(topicId: string): WorkTopic | null {
    const topic = this.topics.get(topicId);
    return topic ? this.clone(topic) : null;
  }

  private bumpMembership(topicId: string, updatedAt: number): number {
    const topic = this.topics.get(topicId);
    if (!topic) return -1;
    const next: WorkTopic = { ...topic, membershipVersion: topic.membershipVersion + 1, updatedAt };
    this.topics.set(topicId, next);
    return next.membershipVersion;
  }

  async createTopic(topic: WorkTopic): Promise<void> {
    if (this.topics.has(topic.id)) throw new Error(`WorkTopic ${topic.id} already exists`);
    this.topics.set(topic.id, this.clone(topic));
  }

  async getTopic(topicId: string): Promise<WorkTopic | null> {
    return this.topicCloned(topicId);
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
    if (!this.topics.has(topic.id)) throw new Error(`WorkTopic ${topic.id} does not exist`);
    this.topics.set(topic.id, this.clone(topic));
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

  async addMember(input: { userId: string; topicId: string; threadId: string; joinedAt: number }): Promise<number> {
    if (!this.topics.has(input.topicId)) return -1;
    const map = this.memberMap(input.userId, input.topicId);
    if (map.has(input.threadId)) return this.topics.get(input.topicId)?.membershipVersion ?? 0;
    map.set(input.threadId, input.joinedAt);
    return this.bumpMembership(input.topicId, Date.now());
  }

  async removeMember(input: { userId: string; topicId: string; threadId: string }): Promise<number> {
    const topic = this.topics.get(input.topicId);
    if (!topic) return -1;
    const map = this.memberMap(input.userId, input.topicId);
    if (!map.delete(input.threadId)) return topic.membershipVersion;
    return this.bumpMembership(input.topicId, Date.now());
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

  async putDelivery(delivery: WorkTopicDelivery): Promise<void> {
    const list = this.deliveries.get(delivery.topicId) ?? [];
    if (!list.some((candidate) => candidate.deliveryId === delivery.deliveryId)) {
      list.push(this.clone(delivery));
      this.deliveries.set(delivery.topicId, list);
    }
    if (delivery.idempotencyKey) {
      let index = this.deliveryIdempotency.get(delivery.topicId);
      if (!index) {
        index = new Map<string, string>();
        this.deliveryIdempotency.set(delivery.topicId, index);
      }
      index.set(delivery.idempotencyKey, delivery.deliveryId);
    }
  }

  async getThreadCreateTicket(userId: string, idempotencyKey: string): Promise<WorkTopicThreadCreateTicket | null> {
    const ticket = this.threadCreateTickets.get(`${userId}:${idempotencyKey}`);
    return ticket ? this.clone(ticket) : null;
  }

  async putThreadCreateTicket(
    userId: string,
    idempotencyKey: string,
    ticket: WorkTopicThreadCreateTicket,
  ): Promise<void> {
    this.threadCreateTickets.set(`${userId}:${idempotencyKey}`, this.clone(ticket));
  }
}
