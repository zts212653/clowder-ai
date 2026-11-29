import type { RedisClient } from '@cat-cafe/shared/utils';
import type { WatcherShadowCase, WatcherShadowState } from './watcher-shadow-policy.js';

export interface WatcherShadowStore {
  read(userId: string): Promise<WatcherShadowState | null>;
  compareAndSwap(
    userId: string,
    expected: number,
    state: WatcherShadowState,
    first?: WatcherShadowCase,
  ): Promise<boolean>;
  readCase(userId: string, caseId: string): Promise<WatcherShadowCase | null>;
}

export class MemoryWatcherShadowStore implements WatcherShadowStore {
  private readonly states = new Map<string, WatcherShadowState>();
  private readonly cases = new Map<string, WatcherShadowCase>();
  async read(userId: string): Promise<WatcherShadowState | null> {
    return structuredClone(this.states.get(userId) ?? null);
  }
  async compareAndSwap(
    userId: string,
    expected: number,
    state: WatcherShadowState,
    first?: WatcherShadowCase,
  ): Promise<boolean> {
    if ((this.states.get(userId)?.revision ?? 0) !== expected) return false;
    if (state.userId !== userId || state.revision !== expected + 1) throw new Error('Invalid shadow state transition');
    if (first) this.cases.set(`${userId}:${first.caseId}`, structuredClone(first));
    this.states.set(userId, structuredClone(state));
    return true;
  }
  async readCase(userId: string, caseId: string): Promise<WatcherShadowCase | null> {
    return structuredClone(this.cases.get(`${userId}:${caseId}`) ?? null);
  }
}

// State and its first-case evidence become visible together. SET has no EX: archives never expire.
const CAPTURE_LUA = `
local raw = redis.call('GET', KEYS[1])
local current = raw and cjson.decode(raw).revision or 0
if current ~= tonumber(ARGV[1]) then return 0 end
if ARGV[3] ~= '' then redis.call('SET', KEYS[2], ARGV[3]) end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

export class RedisWatcherShadowStore implements WatcherShadowStore {
  constructor(private readonly redis: RedisClient) {}
  private key(userId: string): string {
    return `watcher:shadow:${encodeURIComponent(userId)}`;
  }
  async read(userId: string): Promise<WatcherShadowState | null> {
    const raw = await this.redis.get(this.key(userId));
    if (raw === null) return null;
    const state = JSON.parse(raw) as WatcherShadowState;
    if (state.v !== 1 || state.userId !== userId || !Number.isSafeInteger(state.revision) || !state.assignments)
      throw new Error('Corrupt shadow archive; refusing to reset it');
    return state;
  }
  async compareAndSwap(
    userId: string,
    expected: number,
    state: WatcherShadowState,
    first?: WatcherShadowCase,
  ): Promise<boolean> {
    if (state.userId !== userId || state.revision !== expected + 1) throw new Error('Invalid shadow state transition');
    return (
      (await this.redis.eval(
        CAPTURE_LUA,
        2,
        this.key(userId),
        `${this.key(userId)}:case:${first?.caseId ?? '_'}`,
        expected,
        JSON.stringify(state),
        first ? JSON.stringify(first) : '',
      )) === 1
    );
  }
  async readCase(userId: string, caseId: string): Promise<WatcherShadowCase | null> {
    const raw = await this.redis.get(`${this.key(userId)}:case:${caseId}`);
    return raw === null ? null : (JSON.parse(raw) as WatcherShadowCase);
  }
}
