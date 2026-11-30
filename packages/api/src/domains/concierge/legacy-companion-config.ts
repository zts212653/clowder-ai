import { BALL_SIZE_MAX, BALL_SIZE_MIN } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { z } from 'zod';
import { ConciergeKeys } from './concierge-keys.js';

// v0.14.1 stored these preferences with the owner's runtime state.
const legacyPreferences = z
  .object({
    // An ID saved by v0.14.1 can outlive its roster entry.
    dutyCatProfileId: z.string().min(1),
    displayName: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[^\r\n]+$/),
    personaTone: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]+$/),
    proactivePolicy: z.enum(['ambient', 'quiet-badge']),
    behaviorEnabled: z.boolean(),
    skin: z.enum(['yarn-ball', 'ragdoll-v1', 'yanyan-codex', 'xianxian-codex']),
    ballSize: z.number().int().min(BALL_SIZE_MIN).max(BALL_SIZE_MAX),
  })
  .partial();

export async function readLegacyCompanionConfig(redis: Pick<RedisClient, 'get'>, userId: string) {
  const raw = await redis.get(ConciergeKeys.config(userId));
  const saved = legacyPreferences.safeParse(raw ? JSON.parse(raw) : undefined);
  return saved.success
    ? Object.fromEntries(Object.entries(saved.data).map(([key, value]) => [key, String(value)]))
    : {};
}
