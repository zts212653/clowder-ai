import type { WatcherUsage } from '@cat-cafe/shared';
import { asCodexAppServerRecord } from './CodexAppServerEventMapper.js';

/** Preserve only nonsecret, explicitly reported account counters from this carrier. */
export function codexUsageQuota(params: unknown): NonNullable<WatcherUsage['quotaSnapshots']>['first'] | undefined {
  const limits = asCodexAppServerRecord(asCodexAppServerRecord(params)?.rateLimits);
  if (!limits || (limits.limitId !== undefined && limits.limitId !== 'codex')) return;
  const primary = asCodexAppServerRecord(limits.primary);
  const secondary = asCodexAppServerRecord(limits.secondary);
  const credits = asCodexAppServerRecord(limits.credits);
  const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const result: NonNullable<WatcherUsage['quotaSnapshots']>['first'] = {
    observedAt: Date.now(),
    ...(number(primary?.usedPercent) ? { primaryUsedPercent: primary.usedPercent } : {}),
    ...(number(secondary?.usedPercent) ? { secondaryUsedPercent: secondary.usedPercent } : {}),
    ...(number(primary?.windowDurationMins) ? { primaryWindowMinutes: primary.windowDurationMins } : {}),
    ...(number(secondary?.windowDurationMins) ? { secondaryWindowMinutes: secondary.windowDurationMins } : {}),
    ...(number(primary?.resetsAt) ? { primaryResetsAt: primary.resetsAt } : {}),
    ...(number(secondary?.resetsAt) ? { secondaryResetsAt: secondary.resetsAt } : {}),
    ...(primary?.windowDurationMins === 10080 && number(primary.usedPercent)
      ? { weeklyUsedPercent: primary.usedPercent }
      : {}),
    ...(secondary?.windowDurationMins === 10080 && number(secondary.usedPercent)
      ? { weeklyUsedPercent: secondary.usedPercent }
      : {}),
    ...(typeof credits?.balance === 'string' &&
    /^-?\d+(?:\.\d+)?$/.test(credits.balance) &&
    credits.balance.length <= 100
      ? { creditsBalance: credits.balance }
      : {}),
  };
  return Object.keys(result).length > 1 ? result : undefined;
}
