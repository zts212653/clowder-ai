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
if ARGV[7] ~= 'watcher' then redis.call('ZADD', KEYS[4], ARGV[8], ARGV[2]) end
return 1
`;

export const TERMINALIZE_TURN_EXECUTION_LUA = `
local current = redis.call('HGET', KEYS[1], 'status')
if not current then return -1 end
if current ~= 'running' then return 0 end

local tracked = redis.call('HGET', KEYS[1], 'providerLifecycleTracked')
local dispatched = redis.call('HGET', KEYS[1], 'providerStartedAt')
local teardown = redis.call('HGET', KEYS[1], 'providerTeardownAt')
if ARGV[1] == 'succeeded' and tracked == '1' and dispatched and dispatched ~= '' and
  (not teardown or teardown == '') and (not ARGV[5] or ARGV[5] == '') then return -2 end

local status = ARGV[1]
local reason = ARGV[3]
local endedAt = ARGV[2]
if (status == 'interrupted' and reason == 'process_restart') or (status == 'succeeded' and ARGV[8] == '1') then
  local stoppedAt = redis.call('HGET', KEYS[1], 'userStopRequestedAt')
  if stoppedAt then
    status = 'canceled'
    reason = 'user_cancel'
    endedAt = math.max(tonumber(endedAt), tonumber(stoppedAt))
  end
end
redis.call('HSET', KEYS[1],
  'status', status,
  'endedAt', endedAt,
  'terminalReason', reason)
if ARGV[5] and ARGV[5] ~= '' then redis.call('HSET', KEYS[1], 'providerTeardownAt', ARGV[5]) end
redis.call('SREM', KEYS[2], ARGV[4])
redis.call('SADD', KEYS[3], ARGV[4])
if (status == 'failed' and reason == ARGV[6]) or reason == ARGV[7] then redis.call('SADD', KEYS[4], ARGV[4]) end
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
end
if ARGV[3] then
  local proof = cjson.decode(ARGV[3])
  local providerStartedAt = redis.call('HGET', KEYS[1], 'providerStartedAt')
  local at = tonumber(ARGV[2])
  if not providerStartedAt or at < tonumber(providerStartedAt) or proof.execution.startedAt ~= tonumber(started)
    or proof.exitedAt ~= at or not (proof.carrierStartedAt <= at) then return 0 end
  for _, field in ipairs({'invocationId', 'parentInvocationId', 'threadId', 'userId', 'catId'}) do
    if redis.call('HGET', KEYS[1], field) ~= proof.execution[field] then return 0 end
  end
  local previous = redis.call('HGET', KEYS[1], ARGV[1])
  if not previous then
    redis.call('HSET', KEYS[1], ARGV[1], ARGV[2], 'providerTeardownEvidence', ARGV[3])
  elseif tonumber(previous) ~= at and redis.call('HEXISTS', KEYS[1], 'providerTeardownEvidence') == 0 then
    return 0
  end
else
  redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
end
return 1
`;
