import type { RedisClient } from '@cat-cafe/shared/utils';
import { MessageKeys } from '../redis-keys/message-keys.js';

/**
 * A single bounded owner-index slice. Field probes only skip obvious
 * non-publications. Homepage message works require cat attribution. Receipts
 * have their own admission path. Original message hydration and the Works
 * projector still decide admission.
 */
const READ_CANDIDATES = `
local time, before, limit, owner = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4]
local threads = {}
for i = 5, #ARGV do threads[ARGV[i]] = true end
local rows
if before == '' then
  rows = redis.call('ZREVRANGEBYSCORE', KEYS[1], '(' .. time, '-inf', 'WITHSCORES', 'LIMIT', 0, limit)
else
  local rank = redis.call('ZREVRANK', KEYS[1], before)
  local score = redis.call('ZSCORE', KEYS[1], before)
  if not rank or not score or tonumber(score) ~= tonumber(time) then
    return {0, '', '', 0, 0, {}}
  end
  rows = redis.call('ZREVRANGE', KEYS[1], rank + 1, rank + limit, 'WITHSCORES')
end
if #rows == 0 then return {0, '', '', 1, 1, {}} end
local candidates = {}
for i = 1, #rows, 2 do
  local fields = redis.call('HMGET', KEYS[2] .. rows[i], 'threadId', 'userId', 'contentBlocks', 'extra', 'catId')
  local thread = fields[1]
  if not thread or thread == '' then thread = 'default' end
  if threads[thread] and fields[2] == owner then
    local blocks, extra = fields[3] or '', fields[4] or ''
    local cat = fields[5] and fields[5] ~= ''
    if string.find(extra, '"systemKind"%s*:%s*"content_modification_receipt"')
      or (cat and (string.find(blocks, '"type"%s*:%s*"file"') or string.find(blocks, '"type"%s*:%s*"image"')
        or string.find(extra, '"kind"%s*:%s*"file"') or string.find(extra, '"kind"%s*:%s*"media_gallery"')
        or string.find(extra, '"kind"%s*:%s*"html_widget"'))) then
      candidates[#candidates + 1] = rows[i]
    end
  end
end
local id, score = rows[#rows - 1], rows[#rows]
local oldest = redis.call('ZRANK', KEYS[1], id)
local older = redis.call('ZCOUNT', KEYS[1], '-inf', '(' .. score)
return {#rows / 2, id, score, oldest == 0 and 1 or 0, oldest == older and 1 or 0, candidates}
`;

export async function readRedisRecentWorkCandidates(
  redis: RedisClient,
  owner: string,
  beforeTime: number,
  beforeId: string | undefined,
  limit: number,
  threadIds: readonly string[],
) {
  const [scannedCount, id, timestamp, exhausted, completeGroup, ids] = (await redis.eval(
    READ_CANDIDATES,
    2,
    MessageKeys.user(owner),
    MessageKeys.detail(''),
    beforeTime,
    beforeId ?? '',
    limit,
    owner,
    ...threadIds,
  )) as [number, string, string, 0 | 1, 0 | 1, string[]];
  return {
    ids,
    scannedCount,
    exhausted: exhausted === 1,
    oldestTimelineGroupComplete: completeGroup === 1,
    ...(id ? { nextCursor: { id, timestamp: Number(timestamp) } } : {}),
  };
}
