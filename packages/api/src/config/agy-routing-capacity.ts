import { createHash } from 'node:crypto';
import type {
  CatConfig,
  ExecutionAccountSnapshot,
  RoutingAccountCapacityV1,
  RoutingCapacityWindowV1,
} from '@cat-cafe/shared';
import { type AgyQuotaOwnerOptions, resolveAgyQuotaExecutionOwner } from './agy-quota-identity.js';
import { type AgyAccountQuotaObservationView, readAgyQuota } from './agy-quota-store.js';

export type AgyCapacityPoolKind = 'agy-gemini' | 'agy-claude-gpt';

const AGY_CAPACITY_MAX_AGE_MS = 10 * 60_000;
const opaque = (prefix: string, value: unknown) =>
  `${prefix}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

export function isAgyRoutingCat(
  catId: string,
  config: Pick<CatConfig, 'clientId' | 'carrier' | 'agyProfile'>,
): boolean {
  return (
    catId !== 'gpt-pro' &&
    config.clientId === 'google' &&
    config.agyProfile?.enabled !== false &&
    config.agyProfile?.carrier === 'native' &&
    config.carrier !== 'acp'
  );
}

export function classifyAgyModelPool(model?: string): AgyCapacityPoolKind | undefined {
  const normalized = model?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized.startsWith('gemini') || /(?:^|[^a-z0-9])gemini(?:[^a-z0-9]|$)/.test(normalized)) {
    return 'agy-gemini';
  }
  if (
    normalized.startsWith('claude') ||
    normalized.startsWith('gpt') ||
    /(?:^|[^a-z0-9])(?:claude|gpt|codex|o[134])(?:[^a-z0-9]|$)/.test(normalized)
  ) {
    return 'agy-claude-gpt';
  }
  return undefined;
}

export function resolveAgyCatPool(
  config: Pick<CatConfig, 'defaultModel' | 'agyProfile'>,
): AgyCapacityPoolKind | undefined {
  return classifyAgyModelPool(config.agyProfile?.model?.trim() || config.defaultModel?.trim());
}

/** Resolve AGY pool strictly from frozen execution evidence; fail closed when missing or contradictory. */
export function resolveAgyExecutionPool(proof: {
  readonly agyPool?: AgyCapacityPoolKind;
  readonly model?: string;
}): AgyCapacityPoolKind | undefined {
  const fromModel = proof.model ? classifyAgyModelPool(proof.model) : undefined;
  if (proof.agyPool && proof.model) {
    return fromModel === proof.agyPool ? proof.agyPool : undefined;
  }
  return proof.agyPool ?? fromModel;
}

function agyWindowKind(label: string): RoutingCapacityWindowV1['kind'] {
  if (label.endsWith('每周使用限额') || /\bweekly\b/i.test(label)) return 'seven_day';
  if (label.endsWith('5小时使用限额') || /(?:5小时|\b5\s*h(?:our)?\b|\bfive\s+hour\b)/i.test(label)) {
    return 'five_hour';
  }
  if (label.endsWith('每月使用限额') || /\bmonthly\b/i.test(label)) return 'monthly';
  return 'unknown';
}

function agyCompactWindowKey(label: string): string {
  const trimmed = label.replace(/^[^·]+·\s*/, '').trim();
  return trimmed || label.trim();
}

export interface AgyRoutingAccountReading {
  readonly ref: string;
  readonly owner: ExecutionAccountSnapshot;
  readonly displayName?: string;
  readonly quota?: AgyAccountQuotaObservationView;
}

export async function readAgyRoutingAccount(
  ref: string,
  root: string,
  displayName?: string,
  options?: AgyQuotaOwnerOptions,
): Promise<AgyRoutingAccountReading | null> {
  const resolved = await resolveAgyQuotaExecutionOwner(root, ref, options);
  if (!resolved) return null;
  const quota = resolved.snapshot.credentialVersion
    ? readAgyQuota(root, ref, resolved.snapshot.credentialVersion)
    : undefined;
  return {
    ref,
    owner: resolved.snapshot,
    displayName: displayName ?? resolved.snapshot.displayName,
    ...(quota ? { quota } : {}),
  };
}

function projectAgyWindow(
  item: AgyAccountQuotaObservationView['items'][number],
  owner: ExecutionAccountSnapshot,
  targetPool: AgyCapacityPoolKind,
  observationFresh: boolean,
  now: number,
): RoutingCapacityWindowV1 | 'skip' | 'invalid' {
  if (!item.poolId || !item.percentKind) return 'invalid';
  const resetAt = item.resetsAt === undefined ? undefined : Date.parse(item.resetsAt);
  if (resetAt !== undefined && (!Number.isFinite(resetAt) || resetAt < 0)) return 'invalid';
  if (item.poolId !== targetPool) return 'skip';

  const kind = agyWindowKind(item.label);
  const remainingPercent =
    item.percentKind === 'remaining'
      ? Math.round(item.usedPercent * 100) / 100
      : Math.round((100 - item.usedPercent) * 100) / 100;
  return {
    poolId: opaque('quota-pool', ['google', owner.accountRef, owner.credentialVersion, item.poolId]),
    poolKind: targetPool,
    ...(kind === 'unknown' ? { windowKey: agyCompactWindowKey(item.label) } : {}),
    applicability: 'unknown',
    freshness: observationFresh && (resetAt === undefined || now < resetAt) ? 'fresh' : 'stale',
    kind,
    remainingPercent,
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

function safeAccountLabel(displayName: string | undefined, ref: string): string | undefined {
  const label = displayName?.trim();
  return label && label.length <= 80 && label !== ref && !label.includes('@') ? label : undefined;
}

/** Project one AGY account observation onto a single model-matched pool without claiming applicability. */
export function projectAgyPoolCapacity(
  reading: AgyRoutingAccountReading,
  targetPool: AgyCapacityPoolKind,
  now: number,
): RoutingAccountCapacityV1 {
  const unknown = (reason: RoutingAccountCapacityV1['reason']): RoutingAccountCapacityV1 => ({
    state: 'unknown',
    reason,
    windows: [],
    bindingRevision: reading.owner.accountRevision,
  });
  if (!reading.owner.credentialVersion) return unknown('principal_unverified');
  const quota = reading.quota;
  if (!quota) return unknown('observation_missing');
  if (quota.items.length === 0 || quota.items.length > 16) return unknown('no_supported_pool');

  const validUntil = quota.observedAt + AGY_CAPACITY_MAX_AGE_MS;
  const observationFresh = quota.observedAt <= now && now < validUntil;
  const windows: RoutingCapacityWindowV1[] = [];

  for (const item of quota.items) {
    // Reject incomplete/malformed constraints rather than silently dropping limiting windows.
    const projected = projectAgyWindow(item, reading.owner, targetPool, observationFresh, now);
    if (projected === 'invalid') return unknown('no_supported_pool');
    if (projected !== 'skip') windows.push(projected);
  }

  if (windows.length === 0) return unknown('no_supported_pool');
  const elapsed = windows.some((window) => window.resetAt !== undefined && now >= window.resetAt);
  const fresh = windows.every((window) => window.freshness === 'fresh');
  const accountLabel = safeAccountLabel(reading.displayName, reading.ref);
  return {
    state: fresh ? 'fresh' : 'stale',
    ...(!fresh ? { reason: elapsed ? ('reset_elapsed' as const) : ('observation_stale' as const) } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    bindingRevision: reading.owner.accountRevision,
    evidenceRef: opaque('account-capacity', [reading.owner.accountRevision, targetPool, quota]),
    observedAt: quota.observedAt,
    validUntil,
    windows,
  };
}
