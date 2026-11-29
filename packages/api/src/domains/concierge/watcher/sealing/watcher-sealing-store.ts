import { type WatcherSealingState, watcherSealingStateSchema } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';

export interface WatcherSealingStore {
  read(userId: string): Promise<WatcherSealingState | null>;
  compareAndSwap(userId: string, expected: number, state: WatcherSealingState): Promise<boolean>;
}
const validate = (userId: string, expected: number, state: WatcherSealingState) => {
  const parsed = watcherSealingStateSchema.parse(state);
  if (parsed.userId !== userId || parsed.revision !== expected + 1) throw new Error('Invalid sealing transition');
};
export class MemoryWatcherSealingStore implements WatcherSealingStore {
  private states = new Map<string, WatcherSealingState>();
  async read(userId: string): Promise<WatcherSealingState | null> {
    return structuredClone(this.states.get(userId) ?? null);
  }
  async compareAndSwap(userId: string, expected: number, state: WatcherSealingState): Promise<boolean> {
    validate(userId, expected, state);
    if ((this.states.get(userId)?.revision ?? 0) !== expected) return false;
    this.states.set(userId, structuredClone(state));
    return true;
  }
}
const SAVE = `
local raw = redis.call('GET', KEYS[1])
local revision = raw and cjson.decode(raw).revision or 0
if revision ~= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;
/** Independent namespace; SET without EX preserves trial and assignment history. */
export class RedisWatcherSealingStore implements WatcherSealingStore {
  constructor(private readonly redis: RedisClient) {}
  private key(userId: string): string {
    return `watcher:sealing:${encodeURIComponent(userId)}`;
  }
  async read(userId: string): Promise<WatcherSealingState | null> {
    const raw = await this.redis.get(this.key(userId));
    if (raw === null) return null;
    const state = watcherSealingStateSchema.parse(JSON.parse(raw));
    if (state.userId !== userId) throw new Error('Sealing archive owner mismatch');
    return state;
  }
  async compareAndSwap(userId: string, expected: number, state: WatcherSealingState): Promise<boolean> {
    validate(userId, expected, state);
    return (await this.redis.eval(SAVE, 1, this.key(userId), expected, JSON.stringify(state))) === 1;
  }
}
