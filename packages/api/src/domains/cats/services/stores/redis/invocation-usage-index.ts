import type { RedisClient } from '@cat-cafe/shared/utils';
import { InvocationKeys } from '../redis-keys/invocation-keys.js';
import { decodeInvocationHash } from './invocation-record-redis-codec.js';

export const USAGE_INDEX_PREFIX = 'invoc-usage:v1:';
const COMPLETE = `${USAGE_INDEX_PREFIX}complete`;

// All members score 0. The timestamp and row identity together give an exclusive lexicographic cursor.
export const INVOCATION_USAGE_INDEX_LUA = `
local function usageObject(value)
  if not value or value:sub(1,1) ~= '{' then return {} end
  local ok, fields = pcall(cjson.decode, value)
  if ok then return fields end
  return {}
end

local function usageEntries(key, indexPrefix, command)
  local fields = redis.call('HMGET', key, 'status', 'id', 'userId', 'threadId',
    'usageByCat', 'toolCounts', 'usageRecordedAt', 'usageIndexAt', 'updatedAt')
  local status, id, user, thread = fields[1], fields[2], fields[3], fields[4]
  if (status ~= 'succeeded' and status ~= 'failed' and status ~= 'canceled') or not id or not user or not thread then
    return
  end
  local cats = usageObject(fields[5])
  for cat, counts in pairs(usageObject(fields[6])) do cats[cat] = counts end
  if next(cats) == nil then return end
  local time = tonumber(fields[7]) or tonumber(fields[8]) or tonumber(fields[9])
  if not time or time < 0 or time > 9007199254740991 or time % 1 ~= 0 then return end
  if command == 'ZADD' and not fields[7] and not fields[8] then
    redis.call('HSET', key, 'usageIndexAt', string.format('%.0f', time))
  end
  local prefix = indexPrefix .. #user .. ':' .. user .. ':'
  for cat, fact in pairs(cats) do
    if type(cat) == 'string' and type(fact) == 'table' then
      local member = string.format('%016.0f', time) .. '|' .. id .. '|' .. cat
      local keys = {prefix .. 'all', prefix .. 'thread:' .. thread, prefix .. 'cat:' .. cat}
      for _, index in ipairs(keys) do
        if command == 'ZADD' then
          redis.call('ZADD', index, 0, member)
        else
          redis.call('ZREM', index, member)
        end
      end
    end
  end
end
`;

const BACKFILL = `${INVOCATION_USAGE_INDEX_LUA}
usageEntries(KEYS[1], KEYS[2], 'ZADD')
return 1
`;

export interface InvocationUsageIndexQuery {
  userId: string;
  threadId?: string;
  catId?: string;
  sinceMs: number;
  untilMs: number;
}

export class InvocationUsageIndex {
  // The durable marker is checked once per Host process. Failed passes can be retried.
  private ready: Promise<void> | undefined;

  constructor(private readonly redis: RedisClient) {}

  backfill(): Promise<void> {
    this.ready ??= this.populate().catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private async populate(): Promise<void> {
    if ((await this.redis.get(COMPLETE)) === '1') return;
    const prefix = this.redis.options.keyPrefix ?? '';
    let cursor = '0';
    do {
      const [next, rawKeys] = await this.redis.scan(cursor, 'MATCH', `${prefix}invoc:*`, 'COUNT', 200);
      cursor = next;
      const keys = rawKeys
        .map((key) => key.slice(prefix.length))
        .filter((key) => !key.startsWith('invoc:running:') && !key.startsWith('invoc:running-threads:'));
      if (keys.length === 0) continue;
      const pipeline = this.redis.pipeline();
      for (const key of keys) pipeline.eval(BACKFILL, 2, key, USAGE_INDEX_PREFIX);
      const replies = await pipeline.exec();
      if (replies?.length !== keys.length) throw new Error('Incomplete invocation usage backfill');
      for (const [error] of replies) if (error) throw error;
    } while (cursor !== '0');
    await this.redis.set(COMPLETE, '1');
  }

  async read(query: InvocationUsageIndexQuery, after: string | undefined, limit: number) {
    const { userId, threadId, catId, sinceMs, untilMs } = query;
    const scope = threadId !== undefined ? `thread:${threadId}` : catId !== undefined ? `cat:${catId}` : 'all';
    const key = `${USAGE_INDEX_PREFIX}${Buffer.byteLength(userId)}:${userId}:${scope}`;
    const since = String(sinceMs).padStart(16, '0');
    const until = String(untilMs).padStart(16, '0');
    const min = after && after >= since ? `(${after}` : `[${since}`;
    const members = await this.redis.zrangebylex(key, min, `[${until}}`, 'LIMIT', 0, limit);
    if (!members.length) return [];
    const candidates = members.map((member) => {
      const first = member.indexOf('|');
      const second = member.indexOf('|', first + 1);
      return {
        member,
        recordedAt: Number(member.slice(0, first)),
        invocationId: member.slice(first + 1, second),
        catId: member.slice(second + 1),
      };
    });
    const pipeline = this.redis.pipeline();
    for (const candidate of candidates) pipeline.hgetall(InvocationKeys.detail(candidate.invocationId));
    const replies = await pipeline.exec();
    return candidates.map((candidate, index) => {
      const decoded = decodeInvocationHash(replies?.[index], candidate.invocationId, 'invocation usage index');
      return { ...candidate, record: decoded.kind === 'not_running' ? decoded.record : null };
    });
  }
}
