import { randomUUID } from 'node:crypto';
import type { RedisClient } from '@cat-cafe/shared/utils';

// An acknowledgement for an older read must never consume a concurrent edit.
const ACK = `
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
  return redis.call('HDEL', KEYS[1], ARGV[1])
end
return 0
`;

/** The Host's timeline remains canonical. Only retain the latest unread revision per thread. */
export function createTimelineChanges(ownerId: string, redis?: Pick<RedisClient, 'hset' | 'hscan' | 'eval'>) {
  const key = `timeline:changes:v1:${encodeURIComponent(ownerId)}`;
  const local = new Map<string, string>();
  return {
    async mark(threadId: string) {
      const revision = randomUUID();
      if (redis) await redis.hset(key, threadId, revision);
      else local.set(threadId, revision);
      return revision;
    },
    async *pending(): AsyncGenerator<[string, string]> {
      if (!redis) {
        yield* local;
        return;
      }
      let cursor = '0';
      do {
        const [next, pairs] = await redis.hscan(key, cursor, 'COUNT', 64);
        for (let i = 0; i < pairs.length; i += 2) yield [pairs[i], pairs[i + 1]];
        cursor = next;
      } while (cursor !== '0');
    },
    async acknowledge(threadId: string, revision: string) {
      if (redis) await redis.eval(ACK, 1, key, threadId, revision);
      else if (local.get(threadId) === revision) local.delete(threadId);
    },
  };
}
