import type {
  WorkTopic,
  WorkTopicDelivery,
  WorkTopicDirectoryBinding,
  WorkTopicDirectorySpec,
  WorkTopicStatus,
} from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type {
  IWorkTopicStore,
  MemberMutationResult,
  WorkTopicStoreListOptions,
  WorkTopicThreadCreateTicket,
} from './WorkTopicStore.js';
import { WorkTopicKeys } from './work-topic-keys.js';

/**
 * Membership, version, list score and the reverse `Thread.workTopicId`
 * projection move in one server-side change. A failure can therefore never leave
 * the member index and the conversation pointing at different topics.
 */
const MUTATE_MEMBER = `
local mode = ARGV[1]
local project = ARGV[6]
if project == '1' and redis.call('EXISTS', KEYS[4]) == 0 then return {-2, 0, 0} end
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1, 0, 0} end
if mode == 'transfer' and redis.call('EXISTS', KEYS[5]) == 0 then return {-1, 0, 0} end
if project == '1' and mode == 'add' then
  local current = redis.call('HGET', KEYS[4], 'workTopicId')
  if current and current ~= '' and current ~= ARGV[4] then return {-3, 0, 0} end
end

local function addMember(detailKey, membersKey, topicId)
  if redis.call('ZSCORE', membersKey, ARGV[2]) then
    return tonumber(redis.call('HGET', detailKey, 'membershipVersion') or '0'), 0
  end
  redis.call('ZADD', membersKey, ARGV[3], ARGV[2])
  local version = redis.call('HINCRBY', detailKey, 'membershipVersion', 1)
  redis.call('HSET', detailKey, 'updatedAt', ARGV[3])
  redis.call('ZADD', KEYS[3], ARGV[3], topicId)
  return version, 1
end

local function removeMember(detailKey, membersKey, topicId)
  if redis.call('ZREM', membersKey, ARGV[2]) == 0 then
    return tonumber(redis.call('HGET', detailKey, 'membershipVersion') or '0'), 0
  end
  local version = redis.call('HINCRBY', detailKey, 'membershipVersion', 1)
  redis.call('HSET', detailKey, 'updatedAt', ARGV[3])
  redis.call('ZADD', KEYS[3], ARGV[3], topicId)
  return version, 1
end

if mode == 'add' then
  local version = addMember(KEYS[1], KEYS[2], ARGV[4])
  if project == '1' then redis.call('HSET', KEYS[4], 'workTopicId', ARGV[4]) end
  return {1, version, 0}
end
if mode == 'remove' then
  local version = removeMember(KEYS[1], KEYS[2], ARGV[4])
  if project == '1' and redis.call('HGET', KEYS[4], 'workTopicId') == ARGV[4] then
    redis.call('HDEL', KEYS[4], 'workTopicId')
  end
  return {1, version, 0}
end
local toVersion = addMember(KEYS[1], KEYS[2], ARGV[4])
local fromVersion = removeMember(KEYS[5], KEYS[6], ARGV[5])
if project == '1' then redis.call('HSET', KEYS[4], 'workTopicId', ARGV[4]) end
return {1, toVersion, fromVersion}
`;

/** Placeholder key used when this instance does not own the thread projection. */
const NO_PROJECTION_KEY = 'wt:no-thread-projection';

/** One idempotency key always resolves to one delivery, even under parallel retries. */
const CLAIM_DELIVERY = `
if ARGV[4] ~= '' then
  local existing = redis.call('HGET', KEYS[3], ARGV[4])
  if existing then return {existing, 0} end
end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
if ARGV[4] ~= '' then redis.call('HSET', KEYS[3], ARGV[4], ARGV[1]) end
return {ARGV[1], 1}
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

function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

export interface RedisWorkTopicStoreOptions {
  /**
   * Thread detail key formatter. Supplying it lets the store include the reverse
   * `Thread.workTopicId` projection inside the same atomic membership change.
   */
  readonly threadDetailKey?: (threadId: string) => string;
}

/** Production store; joined to the same Redis database as `IThreadStore`. */
export class RedisWorkTopicStore implements IWorkTopicStore {
  readonly ownsThreadProjection: boolean;
  private readonly redis: RedisClient;
  private readonly threadDetailKey: ((threadId: string) => string) | undefined;

  constructor(redis: RedisClient, options?: RedisWorkTopicStoreOptions) {
    this.redis = redis;
    this.threadDetailKey = options?.threadDetailKey;
    this.ownsThreadProjection = this.threadDetailKey !== undefined;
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

  private async runMemberScript(input: {
    userId: string;
    topicId: string;
    threadId: string;
    at: number;
    mode: 'add' | 'remove' | 'transfer';
    fromTopicId?: string;
  }): Promise<MemberMutationResult> {
    const project = this.ownsThreadProjection;
    const threadKey = project ? (this.threadDetailKey?.(input.threadId) ?? NO_PROJECTION_KEY) : NO_PROJECTION_KEY;
    const result = await this.redis.eval(
      MUTATE_MEMBER,
      6,
      WorkTopicKeys.detail(input.topicId),
      WorkTopicKeys.members(input.userId, input.topicId),
      WorkTopicKeys.userList(input.userId),
      threadKey,
      WorkTopicKeys.detail(input.fromTopicId ?? input.topicId),
      WorkTopicKeys.members(input.userId, input.fromTopicId ?? input.topicId),
      input.mode,
      input.threadId,
      String(input.at),
      input.topicId,
      input.fromTopicId ?? '',
      project ? '1' : '0',
    );
    const [status, version, fromVersion] = Array.isArray(result) ? (result as unknown[]) : [];
    const code = toNumber(status);
    if (code === -1) return { ok: false, reason: 'topic_missing' };
    if (code === -2) return { ok: false, reason: 'thread_missing' };
    if (code === -3) return { ok: false, reason: 'thread_conflict' };
    return {
      ok: true,
      version: toNumber(version),
      changed: true,
      ...(input.mode === 'transfer' ? { fromVersion: toNumber(fromVersion) } : {}),
    };
  }

  async mutateMember(input: {
    userId: string;
    topicId: string;
    threadId: string;
    at: number;
    mode: 'add' | 'remove';
  }): Promise<MemberMutationResult> {
    return this.runMemberScript({ ...input, fromTopicId: input.topicId });
  }

  async transferMember(input: {
    userId: string;
    threadId: string;
    fromTopicId: string;
    toTopicId: string;
    at: number;
  }): Promise<MemberMutationResult> {
    return this.runMemberScript({
      userId: input.userId,
      topicId: input.toTopicId,
      threadId: input.threadId,
      at: input.at,
      mode: 'transfer',
      fromTopicId: input.fromTopicId,
    });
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

  async claimDelivery(
    delivery: WorkTopicDelivery,
  ): Promise<{ readonly delivery: WorkTopicDelivery; readonly created: boolean }> {
    const claimed = await this.redis.eval(
      CLAIM_DELIVERY,
      3,
      WorkTopicKeys.deliveries(delivery.topicId),
      WorkTopicKeys.deliveryRecords(delivery.topicId),
      WorkTopicKeys.deliveryIdempotency(delivery.topicId),
      delivery.deliveryId,
      String(delivery.createdAt),
      JSON.stringify(delivery),
      delivery.idempotencyKey ?? '',
    );
    const [rawId, rawCreated] = Array.isArray(claimed) ? (claimed as unknown[]) : [];
    const deliveryId = typeof rawId === 'string' ? rawId : String(rawId);
    const created = toNumber(rawCreated) === 1;
    if (created && deliveryId === delivery.deliveryId) return { delivery, created: true };
    const existing = parseJson<WorkTopicDelivery>(
      await this.redis.hget(WorkTopicKeys.deliveryRecords(delivery.topicId), deliveryId),
    );
    return existing ? { delivery: existing, created: false } : { delivery, created: true };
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
