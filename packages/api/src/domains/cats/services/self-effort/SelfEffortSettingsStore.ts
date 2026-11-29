import type { RedisClient } from '@cat-cafe/shared/utils';
import { z } from 'zod';

const preferenceSchema = z
  .object({
    userId: z.string().min(1),
    catId: z.string().min(1),
    enabled: z.boolean(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();

const part = (userId: string, catId: string) => Buffer.from(JSON.stringify([userId, catId])).toString('base64url');
export const selfEffortPreferenceKey = (userId: string, catId: string) =>
  `self-effort:preference:${part(userId, catId)}`;

export interface SelfEffortSettingsStorePort {
  /** The owner's explicit choice, or undefined when they never touched the switch. */
  get(userId: string, catId: string): Promise<boolean | undefined>;
  set(userId: string, catId: string, enabled: boolean): Promise<void>;
}

/** Owner opt-in/out per member. SET has no expiry: an API restart must not reverse the owner's choice. */
export class SelfEffortSettingsStore implements SelfEffortSettingsStorePort {
  constructor(private readonly redis: RedisClient) {}

  async get(userId: string, catId: string): Promise<boolean | undefined> {
    const raw = await this.redis.get(selfEffortPreferenceKey(userId, catId));
    if (!raw) return undefined;
    const value = preferenceSchema.parse(JSON.parse(raw));
    if (value.userId !== userId || value.catId !== catId) throw new Error('self_effort_preference_scope');
    return value.enabled;
  }

  async set(userId: string, catId: string, enabled: boolean): Promise<void> {
    await this.redis.set(
      selfEffortPreferenceKey(userId, catId),
      JSON.stringify({ userId, catId, enabled, updatedAt: Date.now() }),
    );
  }
}
