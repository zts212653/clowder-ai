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
  MemberMutationFailureReason,
  MemberMutationResult,
  WorkTopicStoreListOptions,
  WorkTopicThreadCreateTicket,
  WorkTopicTicketCommit,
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
if project == '1' and redis.call('EXISTS', KEYS[4]) == 0 then return {-2, 0, 0, ''} end
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1, 0, 0, ''} end
if mode == 'transfer' and redis.call('EXISTS', KEYS[5]) == 0 then return {-1, 0, 0, ''} end

-- A committed ticket is final: a late request must not mutate membership again
-- (otherwise it could re-add a conversation the user already moved out).
if ARGV[7] ~= '' then
  local current = redis.call('GET', KEYS[7])
  if current then
    local parsed, decoded = pcall(cjson.decode, current)
    if parsed and type(decoded) == 'table' and decoded.state == 'committed' then
      return {2, 0, 0, ''}
    end
  end
end

local function projection()
  if project == '1' then return redis.call('HGET', KEYS[4], 'workTopicId') or '' end
  return ''
end

-- The creation ticket is committed INSIDE this change, so membership and its
-- 'committed' marker can never be observed apart.
local function commitTicket()
  if ARGV[7] ~= '' then redis.call('SET', KEYS[7], ARGV[7]) end
end

local function bumpAdd(detailKey, membersKey, topicId)
  if redis.call('ZSCORE', membersKey, ARGV[2]) then
    return tonumber(redis.call('HGET', detailKey, 'membershipVersion') or '0')
  end
  redis.call('ZADD', membersKey, ARGV[3], ARGV[2])
  local version = redis.call('HINCRBY', detailKey, 'membershipVersion', 1)
  redis.call('HSET', detailKey, 'updatedAt', ARGV[3])
  redis.call('ZADD', KEYS[3], ARGV[3], topicId)
  return version
end

local function bumpRemove(detailKey)
  local version = redis.call('HINCRBY', detailKey, 'membershipVersion', 1)
  redis.call('HSET', detailKey, 'updatedAt', ARGV[3])
  redis.call('ZADD', KEYS[3], ARGV[3], ARGV[5])
  return version
end

if mode == 'add' then
  local current = projection()
  if project == '1' and current ~= '' and current ~= ARGV[4] then return {-3, 0, 0, current} end
  local version = bumpAdd(KEYS[1], KEYS[2], ARGV[4])
  if project == '1' then redis.call('HSET', KEYS[4], 'workTopicId', ARGV[4]) end
  commitTicket()
  return {1, version, 0, ''}
end

if mode == 'remove' then
  if redis.call('ZREM', KEYS[2], ARGV[2]) == 0 then
    local version = tonumber(redis.call('HGET', KEYS[1], 'membershipVersion') or '0')
    if project == '1' and redis.call('HGET', KEYS[4], 'workTopicId') == ARGV[4] then
      redis.call('HDEL', KEYS[4], 'workTopicId')
    end
    commitTicket()
    return {1, version, 0, ''}
  end
  local version = bumpRemove(KEYS[1])
  if project == '1' and redis.call('HGET', KEYS[4], 'workTopicId') == ARGV[4] then
    redis.call('HDEL', KEYS[4], 'workTopicId')
  end
  commitTicket()
  return {1, version, 0, ''}
end

-- transfer: the claimed source must still be the current owner, otherwise two
-- concurrent transfers from the same source would leave the thread in two topics.
local current = projection()
if project == '1' and current ~= ARGV[5] then return {-4, 0, 0, current} end
if redis.call('ZREM', KEYS[6], ARGV[2]) == 0 then return {-4, 0, 0, current} end
local fromVersion = bumpRemove(KEYS[5])
local toVersion = bumpAdd(KEYS[1], KEYS[2], ARGV[4])
if project == '1' then redis.call('HSET', KEYS[4], 'workTopicId', ARGV[4]) end
commitTicket()
return {1, toVersion, fromVersion, ''}
`;

/** Placeholder key used when this instance does not own the thread projection. */
const NO_PROJECTION_KEY = 'wt:no-thread-projection';
/** Persist a ticket, refusing to regress a committed one back to pending. */
const PUT_TICKET = `
local current = redis.call('GET', KEYS[1])
if current then
  local parsed, decoded = pcall(cjson.decode, current)
  if parsed and type(decoded) == 'table' and decoded.state == 'committed' and ARGV[2] == 'pending' then
    return 0
  end
end
redis.call('SET', KEYS[1], ARGV[1])
return 1
`;

/** Placeholder key used when this change does not commit a creation ticket. */
const NO_TICKET_KEY = 'wt:no-thread-ticket';

const FAILURE_BY_STATUS: Readonly<Record<number, MemberMutationFailureReason>> = {
  [-1]: 'topic_missing',
  [-2]: 'thread_missing',
  [-3]: 'thread_conflict',
  [-4]: 'transfer_stale',
};

/** Translate the Lua status tuple; `undefined` means "the change applied". */
function mapMemberScriptResult(
  status: number,
  version: number,
  fromVersion: number,
  current: unknown,
  mode: 'add' | 'remove' | 'transfer',
): MemberMutationResult {
  if (status === 2) return { ok: true, version, changed: false, ticketAlreadyCommitted: true };
  const failure = FAILURE_BY_STATUS[status];
  if (failure) {
    const currentTopicId = typeof current === 'string' && current.length > 0 ? current : null;
    return { ok: false, reason: failure, currentTopicId };
  }
  return {
    ok: true,
    version,
    changed: true,
    ...(mode === 'transfer' ? { fromVersion } : {}),
  };
}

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

  private serializeTopic(topic: WorkTopic, options?: { includeVersion?: boolean }): Record<string, string> {
    return {
      id: topic.id,
      ownerUserId: topic.ownerUserId,
      title: topic.title,
      objective: topic.objective ?? '',
      status: topic.status,
      defaultBindingId: topic.defaultBindingId ?? '',
      // membershipVersion is deliberately absent from ordinary saves: only a
      // membership Lua change may advance it, so a stale snapshot cannot roll it back.
      ...(options?.includeVersion ? { membershipVersion: String(topic.membershipVersion) } : {}),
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
      .hset(WorkTopicKeys.detail(topic.id), this.serializeTopic(topic, { includeVersion: true }))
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
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult> {
    const project = this.ownsThreadProjection;
    const threadKey = project ? (this.threadDetailKey?.(input.threadId) ?? NO_PROJECTION_KEY) : NO_PROJECTION_KEY;
    const ticketKey = input.commitTicket
      ? WorkTopicKeys.threadCreateTicket(input.commitTicket.userId, input.commitTicket.idempotencyKey)
      : NO_TICKET_KEY;
    const result = await this.redis.eval(
      MUTATE_MEMBER,
      7,
      WorkTopicKeys.detail(input.topicId),
      WorkTopicKeys.members(input.userId, input.topicId),
      WorkTopicKeys.userList(input.userId),
      threadKey,
      WorkTopicKeys.detail(input.fromTopicId ?? input.topicId),
      WorkTopicKeys.members(input.userId, input.fromTopicId ?? input.topicId),
      ticketKey,
      input.mode,
      input.threadId,
      String(input.at),
      input.topicId,
      input.fromTopicId ?? '',
      project ? '1' : '0',
      input.commitTicket ? JSON.stringify(input.commitTicket.ticket) : '',
    );
    const [status, version, fromVersion, current] = Array.isArray(result) ? (result as unknown[]) : [];
    return mapMemberScriptResult(toNumber(status), toNumber(version), toNumber(fromVersion), current, input.mode);
  }

  async mutateMember(input: {
    userId: string;
    topicId: string;
    threadId: string;
    at: number;
    mode: 'add' | 'remove';
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult> {
    return this.runMemberScript({ ...input, fromTopicId: input.topicId });
  }

  async transferMember(input: {
    userId: string;
    threadId: string;
    fromTopicId: string;
    toTopicId: string;
    at: number;
    commitTicket?: WorkTopicTicketCommit;
  }): Promise<MemberMutationResult> {
    return this.runMemberScript({
      userId: input.userId,
      topicId: input.toTopicId,
      threadId: input.threadId,
      at: input.at,
      mode: 'transfer',
      fromTopicId: input.fromTopicId,
      ...(input.commitTicket ? { commitTicket: input.commitTicket } : {}),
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
  ): Promise<boolean> {
    const written = await this.redis.eval(
      PUT_TICKET,
      1,
      WorkTopicKeys.threadCreateTicket(userId, idempotencyKey),
      JSON.stringify(ticket),
      ticket.state ?? 'committed',
    );
    return toNumber(written) === 1;
  }
}
