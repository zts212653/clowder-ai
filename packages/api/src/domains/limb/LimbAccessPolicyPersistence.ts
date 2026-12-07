import type { LimbAccessEntry } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';

const ACCESS_POLICY_KEY = 'limb:access-policy:v1';

export interface LimbAccessPolicyPersistence {
  list(): Promise<LimbAccessEntry[]>;
  put(entry: LimbAccessEntry): Promise<void>;
  remove(catId: string, nodeId: string, capability: string): Promise<void>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isLimbAccessEntry(value: unknown): value is LimbAccessEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isNonEmptyString(candidate.catId) &&
    isNonEmptyString(candidate.nodeId) &&
    isNonEmptyString(candidate.capability) &&
    (candidate.authLevel === 'free' || candidate.authLevel === 'leased' || candidate.authLevel === 'gated')
  );
}

export function limbAccessEntryKey(catId: string, nodeId: string, capability: string): string {
  return JSON.stringify([catId, nodeId, capability]);
}

function clone(entry: LimbAccessEntry): LimbAccessEntry {
  return {
    catId: entry.catId,
    nodeId: entry.nodeId,
    capability: entry.capability,
    authLevel: entry.authLevel,
  };
}

function assertLimbAccessEntry(entry: LimbAccessEntry): void {
  if (!isLimbAccessEntry(entry)) {
    throw new TypeError('Invalid limb access policy record');
  }
}

export class MemoryLimbAccessPolicyPersistence implements LimbAccessPolicyPersistence {
  private readonly entries = new Map<string, LimbAccessEntry>();

  async list(): Promise<LimbAccessEntry[]> {
    return [...this.entries.values()].map(clone);
  }

  async put(entry: LimbAccessEntry): Promise<void> {
    assertLimbAccessEntry(entry);
    this.entries.set(limbAccessEntryKey(entry.catId, entry.nodeId, entry.capability), clone(entry));
  }

  async remove(catId: string, nodeId: string, capability: string): Promise<void> {
    this.entries.delete(limbAccessEntryKey(catId, nodeId, capability));
  }
}

export class RedisLimbAccessPolicyPersistence implements LimbAccessPolicyPersistence {
  constructor(private readonly redis: Pick<RedisClient, 'hvals' | 'hset' | 'hdel'>) {}

  async list(): Promise<LimbAccessEntry[]> {
    const records = await this.redis.hvals(ACCESS_POLICY_KEY);
    return records.map((raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new TypeError('Corrupt limb access policy record');
      }
      if (!isLimbAccessEntry(parsed)) {
        throw new TypeError('Corrupt limb access policy record');
      }
      return clone(parsed);
    });
  }

  async put(entry: LimbAccessEntry): Promise<void> {
    assertLimbAccessEntry(entry);
    // Explicit access policy overrides are user-configured persistent state: no EX/PX.
    const field = limbAccessEntryKey(entry.catId, entry.nodeId, entry.capability);
    await this.redis.hset(ACCESS_POLICY_KEY, field, JSON.stringify(clone(entry)));
  }

  async remove(catId: string, nodeId: string, capability: string): Promise<void> {
    const field = limbAccessEntryKey(catId, nodeId, capability);
    await this.redis.hdel(ACCESS_POLICY_KEY, field);
  }
}

export const LimbAccessPolicyRedisKeys = {
  policies: ACCESS_POLICY_KEY,
} as const;
