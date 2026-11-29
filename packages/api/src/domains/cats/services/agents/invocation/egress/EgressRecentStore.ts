import type { RedisClient } from '@cat-cafe/shared/utils';

/** How many of a cat's recent observed turns "平时一轮" is the median of. */
export const EGRESS_RECENT_TURNS = 50;
/** Fewer observed turns than this and there is no "usual" to compare against yet. */
export const EGRESS_TYPICAL_MIN_TURNS = 5;

/**
 * v2: samples from the meter that read a turn's processes and every reading correctly (11-26). The
 * first meter's samples (`egress:recent-tx:<cat>`) read far low (AGY 0, Claude 3KB) and are left where
 * they are, unread, so "平时一轮" is never a median of numbers known to be wrong.
 */
export const egressRecentKey = (catId: string) => `egress:recent-tx:v2:${Buffer.from(catId).toString('base64url')}`;

/** txBytes of a cat's recent observed turns, newest last. */
export interface EgressRecentStorePort {
  recent(catId: string): Promise<number[]>;
  record(catId: string, txBytes: number): Promise<void>;
}

/** No expiry: an API restart (several a day here) must not forget what a usual turn looks like. */
export class RedisEgressRecentStore implements EgressRecentStorePort {
  constructor(private readonly redis: RedisClient) {}

  async recent(catId: string): Promise<number[]> {
    const raw = await this.redis.lrange(egressRecentKey(catId), 0, -1);
    return raw.map(Number).filter((value) => Number.isFinite(value) && value >= 0);
  }

  async record(catId: string, txBytes: number): Promise<void> {
    const key = egressRecentKey(catId);
    await this.redis
      .multi()
      .rpush(key, String(Math.round(txBytes)))
      .ltrim(key, -EGRESS_RECENT_TURNS, -1)
      .exec();
  }
}

export class MemoryEgressRecentStore implements EgressRecentStorePort {
  private readonly byCat = new Map<string, number[]>();

  async recent(catId: string): Promise<number[]> {
    return [...(this.byCat.get(catId) ?? [])];
  }

  async record(catId: string, txBytes: number): Promise<void> {
    const values = [...(this.byCat.get(catId) ?? []), Math.round(txBytes)];
    this.byCat.set(catId, values.slice(-EGRESS_RECENT_TURNS));
  }
}

export function typicalTxBytes(recent: readonly number[]): number | undefined {
  if (recent.length < EGRESS_TYPICAL_MIN_TURNS) return undefined;
  const sorted = [...recent].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}
