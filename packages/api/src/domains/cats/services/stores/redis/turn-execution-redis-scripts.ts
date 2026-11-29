export const CREATE_TURN_EXECUTION_LUA = `
local recordExists = redis.call('EXISTS', KEYS[1])
local currentIdentity = redis.call('HGET', KEYS[1], 'immutableIdentity')
if currentIdentity then
  if currentIdentity == ARGV[1] then return 2 end
  return 0
end
if recordExists == 1 then return -1 end

redis.call('HSET', KEYS[1],
  'immutableIdentity', ARGV[1],
  'invocationId', ARGV[2],
  'parentInvocationId', ARGV[3],
  'threadId', ARGV[4],
  'userId', ARGV[5],
  'catId', ARGV[6],
  'executionKind', ARGV[7],
  'startedAt', ARGV[8],
  'causal', ARGV[9],
  'queueCompletionPolicy', ARGV[11] or '',
  'providerLifecycleTracked', ARGV[12] or '',
  'status', 'running',
  'endedAt', '',
  'terminalReason', '',
  'outputFence', ARGV[10])
if ARGV[7] == 'watcher' then redis.call('HSET', KEYS[1], 'watcherModelAttempts', '{}') end
redis.call('SADD', KEYS[2], ARGV[2])
redis.call('SADD', KEYS[3], ARGV[2])
if ARGV[7] ~= 'watcher' and ARGV[7] ~= 'cache_retention' then redis.call('ZADD', KEYS[4], ARGV[8], ARGV[2]) end
return 1
`;

/**
 * F337: keep the member's last-ended work turn. Endings are ordered by (endedAt, invocationId), a total
 * order, so the kept turn is the maximum whatever order the writes arrive in: the live terminal and
 * the boot fold always agree, even on same-millisecond endings.
 */
const RECORD_MEMBER_LAST_ENDED = `
local function recordMemberLastEnded(hash, catId, endedAt, invocationId)
  local last = redis.call('HGET', hash, catId)
  if last then
    local sep = string.find(last, ':', 1, true)
    local lastEnded = tonumber(string.sub(last, 1, sep - 1))
    local ended = tonumber(endedAt)
    if lastEnded > ended or (lastEnded == ended and string.sub(last, sep + 1) >= invocationId) then return end
  end
  redis.call('HSET', hash, catId, endedAt .. ':' .. invocationId)
end
`;

export const TERMINALIZE_TURN_EXECUTION_LUA = `${RECORD_MEMBER_LAST_ENDED}
local current = redis.call('HGET', KEYS[1], 'status')
if not current then return -1 end
if current ~= 'running' then return 0 end

local tracked = redis.call('HGET', KEYS[1], 'providerLifecycleTracked')
local dispatched = redis.call('HGET', KEYS[1], 'providerStartedAt')
local teardown = redis.call('HGET', KEYS[1], 'providerTeardownAt')
if ARGV[1] == 'succeeded' and tracked == '1' and dispatched and dispatched ~= '' and
  (not teardown or teardown == '') and (not ARGV[5] or ARGV[5] == '') then return -2 end

redis.call('HSET', KEYS[1],
  'status', ARGV[1],
  'endedAt', ARGV[2],
  'terminalReason', ARGV[3])
if ARGV[5] and ARGV[5] ~= '' then redis.call('HSET', KEYS[1], 'providerTeardownAt', ARGV[5]) end
redis.call('SREM', KEYS[2], ARGV[4])
redis.call('SADD', KEYS[3], ARGV[4])
local kind = redis.call('HGET', KEYS[1], 'executionKind')
if kind ~= 'cache_retention' and
  ((ARGV[1] == 'failed' and ARGV[3] == ARGV[6]) or ARGV[3] == ARGV[7]) then redis.call('SADD', KEYS[4], ARGV[4]) end
if kind ~= 'watcher' and kind ~= 'cache_retention' then recordMemberLastEnded(KEYS[5], ARGV[8], ARGV[2], ARGV[4]) end
return 1
`;

/** F337 upgrade census: records an ending the previous release wrote without the member index. */
export const RECORD_MEMBER_LAST_ENDED_LUA = `${RECORD_MEMBER_LAST_ENDED}
recordMemberLastEnded(KEYS[1], ARGV[1], ARGV[2], ARGV[3])
return 1
`;

export const BIND_TURN_EXECUTION_COVERAGE_LUA = `
local immutableIdentity = redis.call('HGET', KEYS[1], 'immutableIdentity')
if not immutableIdentity then return -1 end
local currentCoverage = redis.call('HGET', KEYS[1], 'coveredMessageIds')
local currentCoverageIdentity = redis.call('HGET', KEYS[1], 'coveredMessageIdsIdentity')
if currentCoverage then
  if currentCoverageIdentity == ARGV[2] and currentCoverage == ARGV[1] then return 2 end
  return 0
end
if currentCoverageIdentity then return -1 end

redis.call('HSET', KEYS[1],
  'coveredMessageIds', ARGV[1],
  'coveredMessageIdsIdentity', ARGV[2])
return 1
`;

/**
 * F117 KD-21: a gated fence's verdict only moves forward (gated → allowed → rejected). An open
 * child, and a record written before the fence existed (no outputFence field), stay as they are.
 */
export const SETTLE_TURN_OUTPUT_FENCE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local current = redis.call('HGET', KEYS[1], 'outputFence')
if not current or current == 'open' then return 2 end
local rank = { gated = 0, allowed = 1, rejected = 2 }
if rank[current] == nil or rank[ARGV[1]] == nil then return -1 end
if rank[ARGV[1]] > rank[current] then
  redis.call('HSET', KEYS[1], 'outputFence', ARGV[1])
  return 1
end
return 2
`;

export const ADVANCE_TURN_PROVIDER_LUA = `
local started = redis.call('HGET', KEYS[1], 'startedAt')
if not started or tonumber(ARGV[2]) < tonumber(started) then return 0 end
if ARGV[1] == 'providerStartedAt' then
  if redis.call('HGET', KEYS[1], 'status') ~= 'running' or redis.call('HGET', KEYS[1], 'providerLifecycleTracked') ~= '1' then return 0 end
  if #KEYS == 3 and redis.call('EXISTS', KEYS[3]) == 0 then
    local sequence = redis.call('HINCRBY', KEYS[2], 'head', 1)
    redis.call('HSET', KEYS[2], tostring(sequence), ARGV[3])
    redis.call('SET', KEYS[3], tostring(sequence))
  end
end
redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
return 1
`;
