import type {
  WorkTopic,
  WorkTopicDelivery,
  WorkTopicDirectoryBinding,
  WorkTopicDirectorySpec,
  WorkTopicStatus,
} from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type { IWorkTopicStore, WorkTopicStoreListOptions, WorkTopicThreadCreateTicket } from './WorkTopicStore.js';
import { WorkTopicKeys } from './work-topic-keys.js';

/**
 * Mutations of members + membershipVersion + topic updatedAt + user index score
 * happen in one server-side transaction, so a membership change can never leave
 * a dangling `Thread.workTopicId` projection or a stale list score.
 */
const MUTATE_MEMBER = `
local description = redis.call('EXISTS', KEYS[1])
if description == 0 then return -1 end
if ARGV[4] == 'add' then
  if redis.call('ZSCORE', KEYS[2], ARGV[1]) then
    return tonumber(redis.call('HGET', KEYS[1], 'membershipVersion') or '0')
  end
  redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
else
  if redis.call('ZREM', KEYS[2], ARGV[1]) == 0 then
    return tonumber(redis.call('HGET', KEYS[1], 'membershipVersion') or '0')
  end
end
local version = redis.call('HINCRBY', KEYS[1], 'membershipVersion', 1)
redis.call('HSET', KEYS[1], 'updatedAt', ARGV[3])
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[5])
return version
`;

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function numberOrZero(raw: string | null | undefined): number {
  const parsed = Number.parseInt(raw ?? '0', 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Production store; joined to the same Redis database as `IThreadStore`. */
export class RedisWorkTopicStore implements IWorkTopicStore {
  private readonly redis: RedisClient;

  constructor(redis: RedisClient) {
    this.redis = redis;
  }

  private serializeTopic(topic: WorkTopic): Record<string, string> {
    return {
      id: topic.id,
      ownerUserId: topic.ownerUserId,
      title: topic.title,
      objective: topic.objective ?? '',
      status: topic.status,
      defaultBindingId: topic.defaultBindingId ?? '',
      membershipVersion: String(topic.membershipVersion),
      createdAt: String(topic.createdAt),
      updatedAt: String(topic.updatedAt),
      archivedAt: topic.archivedAt ? String(topic.archivedAt) : '',
      ...(topic.topicDir ? { topicDir: JSON.stringify(topic.topicDir) } : {}),
    };
  }

  private hydrateTopic(data: Record<string, string>): WorkTopic | null {
    if (!data.id || !data.ownerUserId) return null;
    const topicDir = parseJson<WorkTopicDirectorySpec>(data.topicDir);
    const archivedAt = numberOrZero(data.archivedAt);
    return {
      id: data.id,
      ownerUserId: data.ownerUserId,
      title: data.title ?? '',
      ...(data.objective ? { objective: data.objective } : {}),
      status: (data.status === 'archived' ? 'archived' : 'active') as WorkTopicStatus,
      ...(topicDir ? { topicDir } : {}),
      ...(data.defaultBindingId ? { defaultBindingId: data.defaultBindingId } : {}),
      membershipVersion: numberOrZero(data.membershipVersion),
      createdAt: numberOrZero(data.createdAt),
      updatedAt: numberOrZero(data.updatedAt),
      ...(archivedAt > 0 ? { archivedAt } : {}),
    };
  }

  async createTopic(topic: WorkTopic): Promise<void> {
    await this.redis
      .multi()
      .hset(WorkTopicKeys.detail(topic.id), this.serializeTopic(topic))
      .zadd(WorkTopicKeys.userList(topic.ownerUserId), topic.updatedAt, topic.id)
      .exec();
  }

  async getTopic(topicId: string): Promise<WorkTopic | null> {
    return this.hydrateTopic(await this.redis.hgetall(WorkTopicKeys.detail(topicId)));
  }

  async listTopics(userId: string, options?: WorkTopicStoreListOptions): Promise<WorkTopic[]> {
    const ids = await this.redis.zrevrange(WorkTopicKeys.userList(userId), 0, -1);
    if (ids.length === 0) return [];
    const topics: WorkTopic[] = [];
    const status = options?.status ?? 'active';
    for (const id of ids) {
      const topic = await this.getTopic(id);
      if (!topic) continue;
      if (status !== 'all' && topic.status !== status) continue;
      topics.push(topic);
    }
    return topics;
  }

  async saveTopic(topic: WorkTopic): Promise<void> {
    await this.redis
      .multi()
      .hset(WorkTopicKeys.detail(topic.id), this.serializeTopic(topic))
      .zadd(WorkTopicKeys.userList(topic.ownerUserId), topic.updatedAt, topic.id)
      .exec();
  }

  async listDirectories(topicId: string): Promise<WorkTopicDirectoryBinding[]> {
    const raw = await this.redis.hgetall(WorkTopicKeys.directories(topicId));
    return Object.values(raw)
      .map((value) => parseJson<WorkTopicDirectoryBinding>(value))
      .filter((binding): binding is WorkTopicDirectoryBinding => binding !== null)
      .sort((left, right) => left.createdAt - right.createdAt || left.bindingId.localeCompare(right.bindingId));
  }

  async getDirectory(topicId: string, bindingId: string): Promise<WorkTopicDirectoryBinding | null> {
    return parseJson<WorkTopicDirectoryBinding>(await this.redis.hget(WorkTopicKeys.directories(topicId), bindingId));
  }

  async putDirectory(binding: WorkTopicDirectoryBinding): Promise<void> {
    await this.redis.hset(WorkTopicKeys.directories(binding.topicId), binding.bindingId, JSON.stringify(binding));
  }

  async deleteDirectory(topicId: string, bindingId: string): Promise<boolean> {
    return (await this.redis.hdel(WorkTopicKeys.directories(topicId), bindingId)) > 0;
  }

  private async mutateMember(
    input: { userId: string; topicId: string; threadId: string; at: number },
    mode: 'add' | 'remove',
  ): Promise<number> {
    const result = await this.redis.eval(
      MUTATE_MEMBER,
      3,
      WorkTopicKeys.detail(input.topicId),
      WorkTopicKeys.members(input.userId, input.topicId),
      WorkTopicKeys.userList(input.userId),
      input.threadId,
      String(input.at),
      String(input.at),
      mode,
      input.topicId,
    );
    return typeof result === 'number' ? result : Number(result);
  }

  async addMember(input: { userId: string; topicId: string; threadId: string; joinedAt: number }): Promise<number> {
    return this.mutateMember({ ...input, at: input.joinedAt }, 'add');
  }

  async removeMember(input: { userId: string; topicId: string; threadId: string }): Promise<number> {
    return this.mutateMember({ ...input, at: Date.now() }, 'remove');
  }

  async listMembers(userId: string, topicId: string): Promise<string[]> {
    return this.redis.zrange(WorkTopicKeys.members(userId, topicId), 0, -1);
  }

  async getMembershipVersion(topicId: string): Promise<number> {
    return numberOrZero(await this.redis.hget(WorkTopicKeys.detail(topicId), 'membershipVersion'));
  }

  async listDeliveries(topicId: string): Promise<WorkTopicDelivery[]> {
    const ids = await this.redis.zrevrange(WorkTopicKeys.deliveries(topicId), 0, -1);
    if (ids.length === 0) return [];
    const raw = await this.redis.hmget(WorkTopicKeys.deliveryRecords(topicId), ...ids);
    return raw
      .map((value) => parseJson<WorkTopicDelivery>(value))
      .filter((delivery): delivery is WorkTopicDelivery => delivery !== null);
  }

  async getDeliveryByIdempotencyKey(topicId: string, idempotencyKey: string): Promise<WorkTopicDelivery | null> {
    const deliveryId = await this.redis.hget(WorkTopicKeys.deliveryIdempotency(topicId), idempotencyKey);
    if (!deliveryId) return null;
    return parseJson<WorkTopicDelivery>(await this.redis.hget(WorkTopicKeys.deliveryRecords(topicId), deliveryId));
  }

  async putDelivery(delivery: WorkTopicDelivery): Promise<void> {
    const pipeline = this.redis
      .multi()
      .hset(WorkTopicKeys.deliveryRecords(delivery.topicId), delivery.deliveryId, JSON.stringify(delivery))
      .zadd(WorkTopicKeys.deliveries(delivery.topicId), delivery.createdAt, delivery.deliveryId);
    if (delivery.idempotencyKey) {
      pipeline.hset(WorkTopicKeys.deliveryIdempotency(delivery.topicId), delivery.idempotencyKey, delivery.deliveryId);
    }
    await pipeline.exec();
  }

  async getThreadCreateTicket(userId: string, idempotencyKey: string): Promise<WorkTopicThreadCreateTicket | null> {
    return parseJson<WorkTopicThreadCreateTicket>(
      await this.redis.get(WorkTopicKeys.threadCreateTicket(userId, idempotencyKey)),
    );
  }

  async putThreadCreateTicket(
    userId: string,
    idempotencyKey: string,
    ticket: WorkTopicThreadCreateTicket,
  ): Promise<void> {
    await this.redis.set(WorkTopicKeys.threadCreateTicket(userId, idempotencyKey), JSON.stringify(ticket));
  }
}
