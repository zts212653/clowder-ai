import { COMMITTED_MESSAGE_MEMORY_EVENTS } from '../../../../memory/committed-message-memory-event.js';
import { withOwnerUncertaintyIndex as withUncertaintyIndex } from './owner-uncertainty-lua.js';
import { withUserMentionIndex } from './user-mention-index-lua.js';

function withMessagePublicationIndexes(
  script: string,
  hashKey = 1,
  indexExpression?: string,
  newKeysExpression?: string,
): string {
  return withUserMentionIndex(withUncertaintyIndex(script, hashKey, indexExpression), hashKey, newKeysExpression);
}

/**
 * Lua scripts for the #1200 visibility index.
 *
 * Architecture ref: docs/architecture/1200-cursor-order-analysis.md §8.2, §8.6
 *
 * Key convention: same as redis-message-delivery-lua-scripts.ts — keyPrefix
 * passed via ARGV for building keys inside Lua. ioredis auto-prefixes KEYS[].
 *
 * Scripts:
 *   APPEND_WITH_VISIBILITY_LUA — shape (a) atomic append (replaces MULTI pipeline)
 *   DELIVER_WITH_VISIBILITY_LUA — DELIVER + visibilitySeq allocation
 *   CANCEL_WITH_VISIBILITY_LUA — CANCEL + visibility ZREM
 *   BACKFILL_VISIBILITY_LUA — one-shot rank-normalize backfill for legacy threads
 *   ENSURE_VISIBILITY_MIGRATED_LUA — read-side migration guard (§8.2 rev 6)
 */

import { QUEUE_ADMISSION_VERDICT_LUA } from '../../agents/invocation/queue-ledger/queue-ledger-redis-admission-scripts.js';

/**
 * Maximum number of members the one-shot backfill will process.
 * Threads larger than this ABORT with a distinct error (fail-visible ops event).
 * See §8.2: single-Lua atomicity is non-negotiable.
 */
export const MAX_BACKFILL_MEMBERS = 50_000;

/**
 * APPEND_WITH_VISIBILITY: shape (a) atomic append — replaces MULTI pipeline.
 *
 * All data writes (hash, ZSETs), visibility writes (visibilitySeq allocation,
 * visibility index ZADD, meta hwm update), and #1210 idempotency (claim/reclaim)
 * execute in a single Lua linearization point. This is the §8.6 shape (a)
 * guarantee: no partial-write failure window where a message exists in the
 * thread ZSET but not the visibility index, and no idempotency race.
 *
 * Queued messages get NO visibilitySeq and NO visibility ZADD. Their visibility
 * allocation is deferred to DELIVER_WITH_VISIBILITY_LUA.
 *
 * KEYS[1] = hash key (auto-prefixed by ioredis)
 * KEYS[2] = ADR-043 Queue row hash (combined admission only)
 * KEYS[3] = ADR-043 Queue order list (combined admission only)
 * KEYS[4] = ADR-043 Queue message-to-row index (combined admission only)
 * KEYS[5] = ADR-043 private_input admission receipts (private admission only)
 *
 * ARGV layout (1-indexed):
 *   [1]  keyPrefix
 *   [2]  msgId
 *   [3]  threadId
 *   [4]  score (timestamp string number)
 *   [5]  userId
 *   [6]  isQueued ('1' if deliveryStatus=queued, '' otherwise)
 *   [7]  ttlSeconds ('0' = no TTL)
 *   [8]  idemKeyRaw (idempotency key suffix, '' if none — #1210)
 *   [9]  mentionCount (string number)
 *   [10 .. 9+N]  mention catIds (N = mentionCount)
 *   [10+N]  hashFieldPairCount (string number, M pairs = 2*M values)
 *   [11+N .. 11+N+2*M-1]  hash fields as key1, val1, key2, val2, ...
 *   [tail] queueMaxUserSources, queueRowCount, ...serializedQueueRows,
 *          admissionMode ('bound' | 'private'), ...rowFingerprints (private only), memoryEventWords
 *
 * Two admission modes, because two different things can be admitted beside a message:
 *   - 'bound'   — every row carries this message's identity; the message-to-row index binds them.
 *   - 'private' — the rows are `private_input` work the message merely *announces*. A private row
 *                 may never reference a History member, so it binds nothing and its replay verdict
 *                 comes from the admission receipt instead of the message index.
 *
 * Returns:
 *   - string (existing msgId) → idempotency replay, concurrent winner
 *   - number (visibilitySeq) → new message, allocated seq (0 for queued)
 *   - {1, seq} → message written, rows admitted
 *   - {2, msgId} → message idempotency replay
 *   - {3, seq} → message written, rows were already settled (private replay)
 *   - {0, ''} → Queue full · {-1, ''} → admission identity conflict
 */
export const APPEND_WITH_VISIBILITY_LUA = withMessagePublicationIndexes(
  `${QUEUE_ADMISSION_VERDICT_LUA}
local hash = KEYS[1]
local kp = ARGV[1]
local msgId = ARGV[2]
local threadId = ARGV[3]
local score = tonumber(ARGV[4])
local userId = ARGV[5]
local isQueued = ARGV[6] == '1'
local ttlSec = tonumber(ARGV[7])
local idemKeyRaw = ARGV[8]
local mentionCount = tonumber(ARGV[9])

-- Collect mention catIds
local mentions = {}
for i = 1, mentionCount do
  mentions[i] = ARGV[9 + i]
end

-- Collect hash field pairs (variable-length tail of ARGV)
local hfCountIdx = 10 + mentionCount
local hfPairCount = tonumber(ARGV[hfCountIdx])
local hfStart = hfCountIdx + 1
local hsetArgs = {}
for i = 0, hfPairCount * 2 - 1 do
  hsetArgs[i + 1] = ARGV[hfStart + i]
end
local queueMaxIdx = hfStart + hfPairCount * 2
local queueMaxUserSources = tonumber(ARGV[queueMaxIdx] or '-1')
local queueRowCount = tonumber(ARGV[queueMaxIdx + 1] or '0')
local queueRows = {}
local queueEntryIds = {}
for i = 1, queueRowCount do
  local raw = ARGV[queueMaxIdx + 1 + i]
  local row = cjson.decode(raw)
  queueRows[i] = { id = row.id, raw = raw, row = row }
  queueEntryIds[i] = row.id
end
-- Fingerprints travel beside the rows so Lua and TypeScript can never disagree about envelope
-- identity through a serialization difference; both compare the exact string TypeScript computed.
local admissionTailIdx = queueMaxIdx + 1 + queueRowCount
local privateAdmission = ARGV[admissionTailIdx + 1] == 'private'
if privateAdmission then
  for i = 1, queueRowCount do
    queueRows[i].fingerprint = ARGV[admissionTailIdx + 1 + i]
  end
end
local memoryEventWords = nil
-- The words tail sits after the admission mode plus any private fingerprints, in the same position
-- the TypeScript argv builder appends it for both admission shapes.
local memoryEventWordsIdx = admissionTailIdx + 1 + (privateAdmission and queueRowCount or 0) + 1
if queueRowCount > 0 and ARGV[memoryEventWordsIdx] and ARGV[memoryEventWordsIdx] ~= '' then
  memoryEventWords = cjson.decode(ARGV[memoryEventWordsIdx])
end
local settledRows = 0

-- #1210 idempotency: if key points to a live hash, replay (return winner ID).
-- If key exists but hash vanished, fall through to reclaim atomically.
local idemKey = (idemKeyRaw ~= '' and idemKeyRaw ~= nil) and (kp .. idemKeyRaw) or nil
if idemKey then
  local existingId = redis.call('GET', idemKey)
  if existingId then
    if redis.call('EXISTS', kp .. 'msg:' .. existingId) == 1 then
      if queueRowCount > 0 then return {2, existingId} end
      return existingId
    end
  end
end

-- ADR-043 Queue preflight. Every rejection happens before the first message
-- or queue write so Queue-full and identity conflicts cannot create ghosts.
if queueRowCount > 0 then
  if #KEYS < 4 or not KEYS[2] or not KEYS[3] or not KEYS[4] then
    return redis.error_reply('QUEUE_ADMISSION_KEYS_MISSING')
  end
  if privateAdmission and (#KEYS < 5 or not KEYS[5]) then
    return redis.error_reply('QUEUE_ADMISSION_KEYS_MISSING')
  end
  local incomingIds = {}
  local incomingUserSources = {}
  for i = 1, queueRowCount do
    local item = queueRows[i]
    local row = item.row
    if not row.id or not row.threadId or row.threadId ~= threadId or row.status ~= 'queued' or
       not row.payload then
      return redis.error_reply('QUEUE_ENQUEUE_INVALID_ROW')
    end
    if privateAdmission then
      -- This message only announces the work. A private row owns no History member, so binding it
      -- to the notice would be the one thing a private_input row may never do.
      if row.kind ~= 'private_input' or row.payload.messageId ~= nil then
        return redis.error_reply('QUEUE_ENQUEUE_INVALID_ROW')
      end
      if not item.fingerprint or item.fingerprint == '' then
        return redis.error_reply('QUEUE_ENQUEUE_MISSING_FINGERPRINT')
      end
    elseif row.payload.sourceRecordId ~= msgId or row.payload.messageId ~= msgId then
      return redis.error_reply('QUEUE_ENQUEUE_INVALID_ROW')
    end
    if incomingIds[row.id] then return redis.error_reply('QUEUE_ENQUEUE_DUPLICATE_ID') end
    incomingIds[row.id] = true
    local verdict = queueAdmissionVerdict(KEYS[2], KEYS[5], row, item.fingerprint)
    if verdict == 'conflict' then return {-1, ''} end
    if verdict == 'settled' then settledRows = settledRows + 1 end
    if row.from and row.from.kind == 'user' then incomingUserSources[row.payload.sourceRecordId] = true end
  end
  -- A bound row that already exists is a reused id, never a replay. A private admission replays
  -- only when every identity is settled; a partial match cannot be told from a reused id.
  if settledRows > 0 and (not privateAdmission or settledRows ~= queueRowCount) then return {-1, ''} end
  if not privateAdmission and redis.call('HEXISTS', KEYS[4], msgId) == 1 then return {-1, ''} end
  -- A settled identity is already admitted work, so capacity cannot refuse it after the fact;
  -- both the in-memory store and the ledger-only script answer replay ahead of the full check.
  if settledRows == 0 and queueMaxUserSources and queueMaxUserSources >= 0 then
    local queuedUserSources = {}
    local activeIds = redis.call('LRANGE', KEYS[3], 0, -1)
    for i = 1, #activeIds do
      local currentRaw = redis.call('HGET', KEYS[2], activeIds[i])
      if not currentRaw then return redis.error_reply('QUEUE_ORDER_ROW_MISSING') end
      local row = cjson.decode(currentRaw)
      if row.status == 'queued' and row.from and row.from.kind == 'user' then
        queuedUserSources[row.payload.sourceRecordId] = true
      end
    end
    for sourceId, _ in pairs(incomingUserSources) do queuedUserSources[sourceId] = true end
    local queuedUserCount = 0
    for _, _ in pairs(queuedUserSources) do queuedUserCount = queuedUserCount + 1 end
    if queuedUserCount > queueMaxUserSources then return {0, ''} end
  end
end

-- 1. Pre-mutation guard: compute visibilitySeq and check exhaustion BEFORE
--    any writes. Redis Lua error_reply does NOT rollback prior mutations, so
--    all fail-closed checks must precede the first write. (#1200 P1-2 fix)
if redis.call('EXISTS', hash) == 1 then
  return redis.error_reply('MESSAGE_ID_COLLISION')
end
local seq = 0
local metaKey = kp .. 'msg:visibility-meta:' .. threadId
local visKey = kp .. 'msg:visibility:' .. threadId
if not isQueued then
  local hwmRaw = redis.call('HGET', metaKey, 'hwm')
  local hwm
  if hwmRaw == false then
    hwm = 0  -- field genuinely missing (fresh thread)
  else
    hwm = tonumber(hwmRaw)
    -- #1200 Sol R1+R2: fail-closed for ALL non-integer states, not just NaN.
    -- tonumber('garbage')→nil, tonumber('nan')→nan, tonumber('1.5')→1.5
    if hwm == nil then
      return redis.error_reply('VISIBILITY_HWM_UNPARSEABLE: raw=' .. tostring(hwmRaw) .. ' metaKey=' .. metaKey)
    end
    if hwm ~= hwm then
      return redis.error_reply('VISIBILITY_HWM_NAN: metaKey=' .. metaKey)
    end
    if hwm ~= math.floor(hwm) or hwm < 0 then
      return redis.error_reply('VISIBILITY_HWM_INVALID: hwm=' .. tostring(hwm) .. ' metaKey=' .. metaKey)
    end
  end

  local t = redis.call('TIME')
  local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  seq = math.max(hwm + 1, now_ms)

  if seq > 9007199254730991 then
    return redis.error_reply('VISIBILITY_SEQ_EXHAUSTED: seq=' .. tostring(seq))
  end
end

local memoryEventKey = kp .. '${COMMITTED_MESSAGE_MEMORY_EVENTS}'
if settledRows == 0 and memoryEventWords and #memoryEventWords > 0 then
  local keyType = redis.call('TYPE', memoryEventKey).ok
  if keyType ~= 'none' and keyType ~= 'zset' then
    return redis.error_reply('MEMORY_EVENT_OUTBOX_INVALID')
  end
end

-- 2. Write message hash (all fields at once)
redis.call('HSET', hash, unpack(hsetArgs))

-- 3. ZADDs: timeline, user, thread
redis.call('ZADD', kp .. 'msg:timeline', score, msgId)
redis.call('ZADD', kp .. 'msg:user:' .. userId, score, msgId)
redis.call('ZADD', kp .. 'msg:thread:' .. threadId, score, msgId)

-- 4. Mention ZADDs
for i = 1, mentionCount do
  redis.call('ZADD', kp .. 'msg:mentions:' .. mentions[i], score, msgId)
end

-- 5. Visibility: write pre-validated seq (exhaustion already checked above)
if not isQueued then
  redis.call('ZADD', visKey, seq, msgId)
  redis.call('HSET', metaKey, 'hwm', tostring(seq))
  redis.call('HSETNX', metaKey, 'migrated', '1')
  redis.call('HSET', hash, 'visibilitySeq', tostring(seq))
end

-- 6. Idempotency claim (#1210): unconditional SET reclaims stale keys
--    and claims fresh ones. At this point idemKey either doesn't exist or
--    points to a missing hash, so SET is safe.
if idemKey then
  redis.call('SET', idemKey, msgId)
  if ttlSec > 0 then
    redis.call('EXPIRE', idemKey, ttlSec)
  end
end

-- 7. Queue fan-out commits at the same linearization point as Message.
if queueRowCount > 0 and settledRows == 0 then
  for i = 1, queueRowCount do
    redis.call('HSET', KEYS[2], queueRows[i].id, queueRows[i].raw)
    redis.call('RPUSH', KEYS[3], queueRows[i].id)
    if privateAdmission then
      -- The receipt outlives the row it was written beside, which is the only reason a retired
      -- private identity can still refuse a different envelope reusing its key.
      redis.call('HSET', KEYS[5], queueRows[i].id, queueRows[i].fingerprint)
    end
  end
  if not privateAdmission then
    redis.call('HSET', KEYS[4], msgId, cjson.encode(queueEntryIds))
  end
  -- Memory-event words belong to the admitted message content, not to the admission shape. Private
  -- rows must not silently lose them: the atomic path is the only detection channel once
  -- atomicMemoryEvents is on, and messages.ts suppresses the legacy fallback for private too.
  -- The argv slot is always present on queue admissions — sometimes empty — so guard on actual
  -- decoded content, not mere truthiness, or an empty decode would ZADD a wordless row.
  if memoryEventWords and #memoryEventWords > 0 then
    local targets = queueRows[1].row.targets
    redis.call('ZADD', memoryEventKey, score, cjson.encode({
      owner = userId, threadId = threadId, messageId = msgId, timestamp = score,
      catId = (targets and targets[1]) or 'unknown', words = memoryEventWords
    }))
  end
end

-- 8. TTL management (does NOT apply to visibility index, meta, or Queue)
if ttlSec > 0 then
  -- EXPIRE on hash
  redis.call('EXPIRE', hash, ttlSec)

  -- Server time for TTL cutoff (visibility uses message timestamp, TTL uses server time)
  local timeArr = redis.call('TIME')
  local nowMs = tonumber(timeArr[1]) * 1000 + math.floor(tonumber(timeArr[2]) / 1000)
  local cutoff = nowMs - ttlSec * 1000
  redis.call('ZREMRANGEBYSCORE', kp .. 'msg:timeline', '-inf', cutoff)
  redis.call('ZREMRANGEBYSCORE', kp .. 'msg:user:' .. userId, '-inf', cutoff)
  redis.call('ZREMRANGEBYSCORE', kp .. 'msg:thread:' .. threadId, '-inf', cutoff)
  for i = 1, mentionCount do
    redis.call('ZREMRANGEBYSCORE', kp .. 'msg:mentions:' .. mentions[i], '-inf', cutoff)
  end

  -- EXPIRE on index zsets
  redis.call('EXPIRE', kp .. 'msg:timeline', ttlSec)
  redis.call('EXPIRE', kp .. 'msg:user:' .. userId, ttlSec)
  redis.call('EXPIRE', kp .. 'msg:thread:' .. threadId, ttlSec)
  for i = 1, mentionCount do
    redis.call('EXPIRE', kp .. 'msg:mentions:' .. mentions[i], ttlSec)
  end
end

if queueRowCount > 0 then
  if settledRows > 0 then return {3, tostring(seq)} end
  return {1, tostring(seq)}
end
return seq
`,
  1,
  "ARGV[1] .. 'msg:owner-uncertainty:' .. ARGV[3]",
  "{ARGV[1] .. 'msg:user-requests:latest:' .. ARGV[5], ARGV[1] .. 'msg:user-requests:pending:' .. ARGV[5], ARGV[1] .. 'msg:user-requests:closed:' .. ARGV[5], ARGV[1] .. 'msg:user-request-signals:' .. ARGV[5] .. ':' .. ARGV[3]}",
);

/**
 * DELIVER_LUA extension: allocates visibilitySeq on delivery of a queued message.
 *
 * This is the FULL replacement DELIVER_LUA — not a fragment. Integrates:
 *   - CAS guard (queued → delivered only)
 *   - Publication-order preservation (real-cat speech / user receipts keep authored timestamp)
 *   - Visibility position guard: already-positioned messages (timeline-published at append)
 *     preserve their immutable canonical position — only allocate when no position exists
 *   - Uses Redis TIME() (not deliveredAt) for visibility hwm (#1200 P1-A fix)
 *
 * KEYS[1] = detail hash key (auto-prefixed by ioredis)
 * ARGV[1] = message id
 * ARGV[2] = deliveredAt (string number)
 * ARGV[3] = keyPrefix
 *
 * Returns: 0 on CAS no-op, or HGETALL flat array on CAS win.
 */
export const DELIVER_WITH_VISIBILITY_LUA = withMessagePublicationIndexes(
  `
local hash = KEYS[1]
local msgId = ARGV[1]
local deliveredAt = ARGV[2]
local kp = ARGV[3]

-- CAS guard: only queued → delivered transition
local status = redis.call('HGET', hash, 'deliveryStatus')
if status ~= 'queued' then
  return 0
end


local userId = redis.call('HGET', hash, 'userId')
local threadId = redis.call('HGET', hash, 'threadId')
local timestamp = redis.call('HGET', hash, 'timestamp')
local catId = redis.call('HGET', hash, 'catId')
local origin = redis.call('HGET', hash, 'origin')

-- Publication order: already-published real-cat speech keeps its authored
-- timestamp. Undelivered owner work enters History only at actual delivery.
local isRealCatSpeech = catId and catId ~= '' and catId ~= 'system'
  and userId ~= 'system' and userId ~= 'scheduler' and origin ~= 'briefing'
local timelineScore = deliveredAt
if isRealCatSpeech then
  timelineScore = timestamp
end

-- #1269: Check if already positioned (timeline-published at append has visibilitySeq).
-- If so, preserve the immutable canonical position — only update delivery fields.
local existingVis = redis.call('HGET', hash, 'visibilitySeq')
if existingVis ~= false then
  redis.call('HSET', hash, 'deliveredAt', deliveredAt, 'timelineOrderAt', timelineScore, 'deliveryStatus', 'delivered')
  return redis.call('HGETALL', hash)
end

-- Not yet positioned: full visibility allocation (legacy/hidden queued work)
local metaKey = kp .. 'msg:visibility-meta:' .. threadId
local visKey = kp .. 'msg:visibility:' .. threadId

-- Pre-mutation guard: compute visibilitySeq and check exhaustion BEFORE
-- any writes. Redis Lua error_reply does NOT rollback prior mutations.
-- (#1200 P1-2 fix)
local hwmRaw = redis.call('HGET', metaKey, 'hwm')
local hwm
if hwmRaw == false then
  hwm = 0  -- field genuinely missing (fresh thread)
else
  hwm = tonumber(hwmRaw)
  if hwm == nil then
    return redis.error_reply('VISIBILITY_HWM_UNPARSEABLE: raw=' .. tostring(hwmRaw) .. ' metaKey=' .. metaKey)
  end
  if hwm ~= hwm then
    return redis.error_reply('VISIBILITY_HWM_NAN: metaKey=' .. metaKey)
  end
  if hwm ~= math.floor(hwm) or hwm < 0 then
    return redis.error_reply('VISIBILITY_HWM_INVALID: hwm=' .. tostring(hwm) .. ' metaKey=' .. metaKey)
  end
end

local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local seq = math.max(hwm + 1, now_ms)

if seq > 9007199254730991 then
  return redis.error_reply('VISIBILITY_SEQ_EXHAUSTED: seq=' .. tostring(seq))
end

-- All guards passed — write delivery + timeline + visibility atomically
redis.call('HSET', hash, 'deliveredAt', deliveredAt, 'timelineOrderAt', timelineScore, 'deliveryStatus', 'delivered')
redis.call('ZADD', kp .. 'msg:thread:' .. threadId, tonumber(timelineScore), msgId)
redis.call('ZADD', kp .. 'msg:timeline', tonumber(timelineScore), msgId)
redis.call('ZADD', kp .. 'msg:user:' .. userId, tonumber(timelineScore), msgId)

-- Visibility: write pre-validated seq
redis.call('ZADD', visKey, seq, msgId)
redis.call('HSET', metaKey, 'hwm', tostring(seq))
redis.call('HSETNX', metaKey, 'migrated', '1')
redis.call('HSET', hash, 'visibilitySeq', tostring(seq))

return redis.call('HGETALL', hash)
`,
  1,
);

/**
 * CANCEL_LUA extension: extends CANCEL_LUA to ZREM from visibility index
 * if the message was backfilled (legacy queued that got into the index via
 * rank-normalize backfill).
 *
 * KEYS[1] = detail hash key (auto-prefixed by ioredis)
 * ARGV[1] = keyPrefix
 *
 * Returns: 0 on CAS no-op, or HGETALL flat array on CAS win.
 */
export const CANCEL_WITH_VISIBILITY_LUA = withMessagePublicationIndexes(
  `
local hash = KEYS[1]
local kp = ARGV[1]

local status = redis.call('HGET', hash, 'deliveryStatus')
if status ~= 'queued' then
  return 0
end

local threadId = redis.call('HGET', hash, 'threadId')
local msgId = redis.call('HGET', hash, 'id')
local lifecycleRaw = redis.call('HGET', hash, 'lifecycle')
local keepVisible = false
if lifecycleRaw and lifecycleRaw ~= '' then
  local decoded, lifecycle = pcall(cjson.decode, lifecycleRaw)
  keepVisible = decoded and lifecycle and lifecycle.kind == 'response'
end

redis.call('HSET', hash, 'deliveryStatus', 'canceled')

-- Canceled response rows remain visible as the member-owned terminal surface.
-- Other queued work is withdrawn from History visibility as before.
if not keepVisible and threadId and msgId then
  local visKey = kp .. 'msg:visibility:' .. threadId
  redis.call('ZREM', visKey, msgId)
end

return redis.call('HGETALL', hash)
`,
  1,
);

/**
 * BACKFILL_VISIBILITY: one-shot atomic rank-normalize backfill for a legacy thread.
 *
 * KEYS[1] = thread ZSET key (auto-prefixed by ioredis)
 * ARGV[1] = keyPrefix
 * ARGV[2] = threadId
 * ARGV[3] = max backfill members (string number)
 *
 * Guard: HGET meta migrated → set → no-op (returns 0).
 * If thread ZSET is empty → marks migrated, returns 0.
 * If member count > max → ABORTS (returns error).
 *
 * Process: ZRANGE 0 -1 (rank order preserves legacy (score, id) order,
 * with ±inf correctly at extremes) → ZADD visibility (BASE + i) member
 * → HSET meta migrated 1, hwm BASE+N-1.
 *
 * Returns: number of members backfilled, or 0 for no-op.
 */
export const BACKFILL_VISIBILITY_LUA = `
local threadKey = KEYS[1]
local kp = ARGV[1]
local threadId = ARGV[2]
local maxMembers = tonumber(ARGV[3])

local metaKey = kp .. 'msg:visibility-meta:' .. threadId
local visKey = kp .. 'msg:visibility:' .. threadId

-- ADR-043 follow-up: the first single-ledger build terminalized processing
-- response placeholders without publishing them to the visibility index. Run
-- this bounded, one-shot repair even for threads that already completed the
-- original #1200 migration. Repaired responses are appended after the current
-- HWM so no previously issued cursor changes meaning.
local migrated = redis.call('HGET', metaKey, 'migrated')
local terminalRepair = redis.call('HGET', metaKey, 'terminalResponseRepair')
if migrated and terminalRepair then return 0 end

if migrated then
  local count = redis.call('ZCARD', threadKey)
  if count > maxMembers then
    return redis.error_reply(
      'VISIBILITY_REPAIR_TOO_LARGE: threadId=' .. threadId ..
      ' members=' .. tostring(count) ..
      ' max=' .. tostring(maxMembers)
    )
  end

  local hwmRaw = redis.call('HGET', metaKey, 'hwm')
  local hwm = 0
  if hwmRaw ~= false then
    hwm = tonumber(hwmRaw)
    if hwm == nil or hwm ~= hwm or hwm ~= math.floor(hwm) or hwm < 0 then
      return redis.error_reply('VISIBILITY_HWM_INVALID: raw=' .. tostring(hwmRaw) .. ' metaKey=' .. metaKey)
    end
  end

  local repairIds = {}
  local members = redis.call('ZRANGE', threadKey, 0, -1)
  for i = 1, #members do
    local messageId = members[i]
    local messageKey = kp .. 'msg:' .. messageId
    local existingSeq = redis.call('HGET', messageKey, 'visibilitySeq')
    local lifecycleRaw = redis.call('HGET', messageKey, 'lifecycle')
    local lifecycle = nil
    if lifecycleRaw and lifecycleRaw ~= '' then
      local okLifecycle, decodedLifecycle = pcall(cjson.decode, lifecycleRaw)
      if okLifecycle and type(decodedLifecycle) == 'table' then lifecycle = decodedLifecycle end
    end
    local deliveryStatus = redis.call('HGET', messageKey, 'deliveryStatus')
    local publishableDelivery = not deliveryStatus or deliveryStatus == '' or
      deliveryStatus == 'delivered' or deliveryStatus == 'canceled'
    if (not existingSeq or existingSeq == '') and
       not redis.call('HGET', messageKey, 'recall') and
       not redis.call('HGET', messageKey, '_tombstone') and
       lifecycle and lifecycle.kind == 'response' and lifecycle.status ~= 'processing' and
       publishableDelivery then
      table.insert(repairIds, messageId)
    end
  end

  local firstSeq = nil
  if #repairIds > 0 then
    local timeArr = redis.call('TIME')
    local nowMs = tonumber(timeArr[1]) * 1000 + math.floor(tonumber(timeArr[2]) / 1000)
    firstSeq = math.max(hwm + 1, nowMs)
    local lastSeq = firstSeq + #repairIds - 1
    if lastSeq > 9007199254730991 then
      return redis.error_reply('VISIBILITY_SEQ_EXHAUSTED: seq=' .. tostring(lastSeq))
    end
  end

  for i = 1, #repairIds do
    local seq = firstSeq + i - 1
    redis.call('ZADD', visKey, seq, repairIds[i])
    redis.call('HSET', kp .. 'msg:' .. repairIds[i], 'visibilitySeq', tostring(seq))
    hwm = seq
  end
  redis.call('HSET', metaKey, 'hwm', tostring(hwm), 'terminalResponseRepair', '1')
  return #repairIds
end

-- #1200 Sol R1 P2: ZCARD first to avoid materializing huge thread in Lua memory
local count = redis.call('ZCARD', threadKey)

-- Empty thread → mark migrated, no backfill needed
if count == 0 then
  redis.call('HSET', metaKey, 'migrated', '1', 'hwm', '0', 'terminalResponseRepair', '1')
  return 0
end

-- Bound check: fail-visible BEFORE materializing members
if count > maxMembers then
  return redis.error_reply(
    'VISIBILITY_BACKFILL_TOO_LARGE: threadId=' .. threadId ..
    ' members=' .. tostring(count) ..
    ' max=' .. tostring(maxMembers)
  )
end

-- Get all members in rank order (legacy (score, id) total order)
local members = redis.call('ZRANGE', threadKey, 0, -1)

-- Rank-normalize: assign seq = BASE + rank_index
-- BASE = 1 (smallest positive integer, leaves 0 as sentinel)
local BASE = 1
for i = 1, count do
  redis.call('ZADD', visKey, BASE + i - 1, members[i])
end

-- Set meta atomically: migrated + hwm = last assigned seq
local hwm = BASE + count - 1
redis.call('HSET', metaKey, 'migrated', '1', 'hwm', tostring(hwm), 'terminalResponseRepair', '1')

-- Log-friendly return: count of backfilled members
return count
`;

/**
 * ENSURE_VISIBILITY_MIGRATED: read-side migration guard (§8.2 rev 6).
 * Same body as BACKFILL — separate export for read-path call sites.
 * Cheap no-op when already migrated (single HGET). Triggers backfill when not.
 * Same KEYS/ARGV contract as BACKFILL_VISIBILITY_LUA.
 */
export const ENSURE_VISIBILITY_MIGRATED_LUA = BACKFILL_VISIBILITY_LUA;
