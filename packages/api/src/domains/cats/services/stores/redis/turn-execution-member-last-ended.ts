import type { RedisClient } from '@cat-cafe/shared/utils';
import { prefixedScanPattern, TurnExecutionKeys } from '../redis-keys/turn-execution-keys.js';
import { RECORD_MEMBER_LAST_ENDED_LUA } from './turn-execution-redis-scripts.js';

/** The start index holds member work only: observers and cache maintenance never enter it. */
const FIELDS = ['userId', 'threadId', 'catId', 'status', 'endedAt'] as const;

export interface MemberLastEndingsCensus {
  readonly startKeys: number;
  readonly endedTurns: number;
  readonly elapsedMs: number;
}

/**
 * F337: a release without this index (the one before it, or a rollback to it) ends turns without
 * recording each member's last ending, and its terminal never revisits an ended record. So on every
 * boot, before the API serves, each ended work turn in the member start index is folded in with the
 * same keep-the-later rule the terminal uses. The fold is idempotent; a past census proves nothing
 * about endings written since, so there is no "already done" marker. Concurrent terminals are safe:
 * both sides keep the later ending.
 */
export async function initializeMemberLastEndings(
  redis: RedisClient,
  now: () => number = Date.now,
): Promise<MemberLastEndingsCensus> {
  const startedAt = now();
  const prefix = (redis.options as { keyPrefix?: string }).keyPrefix ?? '';
  let startKeys = 0;
  let endedTurns = 0;
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      prefixedScanPattern(prefix, TurnExecutionKeys.memberStartedPattern),
      'COUNT',
      1000,
    );
    cursor = next;
    for (const rawKey of keys) {
      startKeys += 1;
      const ids = await redis.zrange(prefix && rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : rawKey, 0, -1);
      if (ids.length === 0) continue;
      const read = redis.pipeline();
      for (const id of ids) read.hmget(TurnExecutionKeys.record(id), ...FIELDS);
      const write = redis.pipeline();
      for (const [index, [error, value]] of ((await read.exec()) ?? []).entries()) {
        if (error) throw error;
        const [userId, threadId, catId, status, endedAt] = value as (string | null)[];
        if (!userId || !threadId || !catId || !endedAt || status === 'running') continue;
        endedTurns += 1;
        write.eval(
          RECORD_MEMBER_LAST_ENDED_LUA,
          1,
          TurnExecutionKeys.memberLastEnded(userId, threadId),
          catId,
          endedAt,
          ids[index] as string,
        );
      }
      for (const [error] of (await write.exec()) ?? []) if (error) throw error;
    }
  } while (cursor !== '0');
  return { startKeys, endedTurns, elapsedMs: now() - startedAt };
}
