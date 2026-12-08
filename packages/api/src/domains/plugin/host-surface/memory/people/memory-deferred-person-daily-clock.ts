import type { RedisClient } from '@cat-cafe/shared/utils';
import { getDeferredPersonDailySlot } from '@clowder-ai/plugin-memory-contract/people';
import { resolveHouseholdTimeZone } from '../../../../memory/SessionReflectionProducer.js';

export const DEFERRED_PERSON_DAILY_CONTRIBUTION_ID = 'deferred-person-memory-daily';
export const DEFERRED_PERSON_DAILY_TASK_ID = 'f276-deferred-person-memory-daily-clerk';

export function deferredPersonDailySlot(timeZone: string | undefined, now = Date.now()): string | null {
  return getDeferredPersonDailySlot(now, resolveHouseholdTimeZone(timeZone));
}

export interface DeferredPersonDailyDay {
  ownerUserId: string;
  localDay: string;
  windowStartMs: number;
  occurrenceId: string;
}

export function createDeferredPersonDailyDayAdmission(
  redis: Pick<RedisClient, 'set'>,
  options: { alreadyRan?(day: DeferredPersonDailyDay): boolean | Promise<boolean> } = {},
): (day: DeferredPersonDailyDay) => Promise<boolean> {
  return async (day) => {
    if (await options.alreadyRan?.(day)) return false;
    const key = `people:deferred-daily:${encodeURIComponent(day.ownerUserId)}:${day.localDay}`;
    return (await redis.set(key, day.occurrenceId, 'PX', 3 * 24 * 60 * 60 * 1000, 'NX')) === 'OK';
  };
}
