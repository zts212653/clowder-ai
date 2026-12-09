import type { RedisClient } from '@cat-cafe/shared/utils';
import type { PublishedSnapshotCoordinate } from '../plugin/host-surface/conversation/plugin-published-snapshot.js';
import { redisPublishedSnapshotFence } from '../plugin/host-surface/conversation/plugin-published-snapshot-redis.js';
import { checkSearchExecution, type MessageSearchExecutionContext } from './message-search-lifetime.js';

export type SelectedSourceReference = PublishedSnapshotCoordinate;
export type SelectedSourceReadFence = <T>(
  references: readonly SelectedSourceReference[],
  userId: string,
  read: () => Promise<T>,
  lifetime: MessageSearchExecutionContext,
) => Promise<T | null>;

export function redisSelectedSourceReadFence(redis: RedisClient): SelectedSourceReadFence {
  const fence = redisPublishedSnapshotFence(redis);
  return async (references, userId, read, lifetime) => {
    checkSearchExecution(lifetime);
    const { deadlineAt, signal } = lifetime;
    if (deadlineAt === undefined || !Number.isFinite(deadlineAt))
      throw new Error('Selected source witness requires a finite read deadline');
    return fence(references, userId, read, {
      deadlineAt,
      signal,
      assertCurrent: () => checkSearchExecution(lifetime),
    });
  };
}
