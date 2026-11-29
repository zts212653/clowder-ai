import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createModuleLogger, LOG_DIR_PATH } from '../../../infrastructure/logger.js';
import type { PreActionPriorReminderEvidence, PreActionReminderArm } from './pre-action-reminder.js';
import type { PreActionReminderLogRecord, PreActionReminderTurnObservation } from './pre-action-reminder-types.js';

const log = createModuleLogger('pre-action-reminder');

export const DEFAULT_PRE_ACTION_REMINDER_LOG_PATH = join(LOG_DIR_PATH, 'pre-action-reminder.jsonl');

interface CohortRegistration {
  readonly arm: PreActionReminderArm;
  readonly entryEvidence: PreActionPriorReminderEvidence;
}

interface SessionReminderIndex {
  readonly cohorts: Map<string, CohortRegistration>;
  readonly exposureEvidence: Map<string, PreActionPriorReminderEvidence>;
  readonly maxEpochByScope: Map<string, number>;
  readonly turnsByInvocationId: Map<string, PreActionReminderTurnObservation>;
  readonly diskUnreadable?: boolean;
}

const diskIndexCache = new Map<string, Promise<SessionReminderIndex>>();
const inMemoryDeliveryOverlay = new Map<string, SessionReminderIndex>();

function createEmptyIndex(diskUnreadable = false): SessionReminderIndex {
  return {
    cohorts: new Map(),
    exposureEvidence: new Map(),
    maxEpochByScope: new Map(),
    turnsByInvocationId: new Map(),
    ...(diskUnreadable ? { diskUnreadable: true } : {}),
  };
}

function getOrCreateOverlay(logPath: string): SessionReminderIndex {
  let overlay = inMemoryDeliveryOverlay.get(logPath);
  if (!overlay) {
    overlay = createEmptyIndex();
    inMemoryDeliveryOverlay.set(logPath, overlay);
  }
  return overlay;
}

function mergeEvidence(
  a: PreActionPriorReminderEvidence | undefined,
  b: PreActionPriorReminderEvidence | undefined,
): PreActionPriorReminderEvidence | undefined {
  if (a === 'exposed' || b === 'exposed') return 'exposed';
  if (a === 'unverified' || b === 'unverified') return 'unverified';
  if (a === 'verified_clean' || b === 'verified_clean') return 'verified_clean';
  return undefined;
}

function updateExposureMap(
  map: Map<string, PreActionPriorReminderEvidence>,
  key: string | null | undefined,
  next: PreActionPriorReminderEvidence,
): void {
  if (!key) return;
  const merged = mergeEvidence(map.get(key), next);
  if (merged) map.set(key, merged);
}

function updateMaxEpoch(map: Map<string, number>, key: string | null | undefined, epoch: number | undefined): void {
  if (!key || epoch === undefined) return;
  const current = map.get(key);
  if (current === undefined || epoch > current) map.set(key, epoch);
}

function applyDeliveryToIndex(
  index: SessionReminderIndex,
  input: {
    readonly cohortKey: string;
    readonly exposureScopeKey?: string | null;
    readonly nativeSessionKey?: string | null;
    readonly arm: PreActionReminderArm;
    readonly reminderShown: boolean;
    readonly sessionHadPriorReminder?: boolean;
    readonly priorReminderEvidence: PreActionPriorReminderEvidence;
    readonly cohortEntryEvidence?: PreActionPriorReminderEvidence;
    readonly contextEpoch?: number;
  },
): void {
  if (
    input.cohortKey &&
    (input.arm === 'treatment' || input.arm === 'control') &&
    !index.cohorts.has(input.cohortKey)
  ) {
    index.cohorts.set(input.cohortKey, {
      arm: input.arm,
      entryEvidence: input.cohortEntryEvidence ?? input.priorReminderEvidence,
    });
  }
  const resultingEvidence: PreActionPriorReminderEvidence =
    input.reminderShown || input.sessionHadPriorReminder || input.priorReminderEvidence === 'exposed'
      ? 'exposed'
      : input.priorReminderEvidence;
  updateExposureMap(index.exposureEvidence, input.exposureScopeKey, resultingEvidence);
  updateExposureMap(index.exposureEvidence, input.nativeSessionKey, resultingEvidence);
  updateMaxEpoch(index.maxEpochByScope, input.exposureScopeKey, input.contextEpoch);
  updateMaxEpoch(index.maxEpochByScope, input.nativeSessionKey, input.contextEpoch);
}

function applyTurnToIndex(index: SessionReminderIndex, record: PreActionReminderTurnObservation): void {
  index.turnsByInvocationId.set(record.invocationId, record);
  applyDeliveryToIndex(index, {
    cohortKey: record.cohortKey,
    exposureScopeKey: record.exposureScopeKey ?? record.nativeSessionKey,
    nativeSessionKey: record.nativeSessionKey,
    arm: record.arm,
    reminderShown: record.reminderShown,
    sessionHadPriorReminder: record.sessionHadPriorReminder,
    priorReminderEvidence: record.priorReminderEvidence,
    cohortEntryEvidence: record.cohortEntryEvidence ?? record.priorReminderEvidence,
    contextEpoch: record.contextEpoch,
  });
}

/**
 * 在 provider 确认送达（presentationDelivery.confirm）边界立即登记内存态分组与曝光，
 * 确保即使后续 JSONL 追加失败，同进程内续接或压缩重抽也绝不会把已曝光会话放进纯净对照。
 */
export function recordPreActionReminderDeliveryInMemory(
  input: {
    readonly cohortKey: string;
    readonly exposureScopeKey: string;
    readonly nativeSessionKey?: string | null;
    readonly arm: PreActionReminderArm;
    readonly reminderShown: boolean;
    readonly priorReminderEvidence: PreActionPriorReminderEvidence;
    readonly cohortEntryEvidence: PreActionPriorReminderEvidence;
    readonly contextEpoch?: number;
  },
  options: { readonly logPath?: string } = {},
): void {
  applyDeliveryToIndex(getOrCreateOverlay(options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH), input);
}

export function recordTurnInOverlay(filePath: string, record: PreActionReminderTurnObservation): void {
  applyTurnToIndex(getOrCreateOverlay(filePath), record);
}

export async function readPreActionReminderObservations(
  logPath: string = DEFAULT_PRE_ACTION_REMINDER_LOG_PATH,
): Promise<PreActionReminderLogRecord[]> {
  try {
    const raw = await readFile(logPath, 'utf8');
    const records: PreActionReminderLogRecord[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as PreActionReminderLogRecord;
        if (
          parsed &&
          parsed.schemaVersion === 1 &&
          (parsed.kind === 'turn_observation' ||
            parsed.kind === 'opportunity_outcome' ||
            parsed.kind === 'opportunity_assessment' ||
            parsed.kind === 'ordinary_turn_grade')
        ) {
          records.push(parsed);
        }
      } catch {
        // Ignore partial or malformed lines defensively.
      }
    }
    return records;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return [];
    throw err;
  }
}

export async function getDiskIndex(logPath: string): Promise<SessionReminderIndex> {
  const existing = diskIndexCache.get(logPath);
  if (existing) return existing;
  const loader = (async (): Promise<SessionReminderIndex> => {
    try {
      const index = createEmptyIndex(false);
      const records = await readPreActionReminderObservations(logPath);
      for (const record of records) {
        if (record.kind === 'turn_observation') applyTurnToIndex(index, record);
      }
      return index;
    } catch (err) {
      diskIndexCache.delete(logPath);
      log.warn({ err, logPath }, '[F332] failed to read pre-action reminder log; failing closed for uncached sessions');
      return createEmptyIndex(true);
    }
  })();
  diskIndexCache.set(logPath, loader);
  return loader;
}

export function applyTurnToDiskIndex(disk: SessionReminderIndex, record: PreActionReminderTurnObservation): void {
  if (!disk.diskUnreadable) applyTurnToIndex(disk, record);
}

/** 清除内存会话索引与送达叠加层（供测试模拟重启恢复使用）。 */
export function clearPreActionReminderSessionCache(logPath?: string): void {
  if (logPath) {
    diskIndexCache.delete(logPath);
    inMemoryDeliveryOverlay.delete(logPath);
  } else {
    diskIndexCache.clear();
    inMemoryDeliveryOverlay.clear();
  }
}

export async function lookupPreActionReminderSessionState(
  keys: {
    readonly cohortKey: string;
    readonly exposureScopeKey?: string | null;
    readonly nativeSessionKey: string | null;
    readonly hasPreexistingNativeSession?: boolean;
    readonly currentCohortAlreadyDelivered?: boolean;
    readonly tracksCompactionEpochs?: boolean;
    readonly contextEpoch?: number;
  },
  options: { readonly logPath?: string } = {},
): Promise<{
  readonly existingArm?: PreActionReminderArm;
  readonly existingCohortEntryEvidence?: PreActionPriorReminderEvidence;
  readonly sessionHadPriorReminder: boolean;
  readonly priorReminderEvidence: PreActionPriorReminderEvidence;
}> {
  const filePath = options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH;
  const disk = await getDiskIndex(filePath);
  const overlay = inMemoryDeliveryOverlay.get(filePath);

  const cohortReg = overlay?.cohorts.get(keys.cohortKey) ?? disk.cohorts.get(keys.cohortKey);
  const scopeKey = keys.exposureScopeKey ?? keys.nativeSessionKey;
  let recordedEvidence = mergeEvidence(
    mergeEvidence(
      scopeKey ? overlay?.exposureEvidence.get(scopeKey) : undefined,
      keys.nativeSessionKey ? overlay?.exposureEvidence.get(keys.nativeSessionKey) : undefined,
    ),
    mergeEvidence(
      scopeKey ? disk.exposureEvidence.get(scopeKey) : undefined,
      keys.nativeSessionKey ? disk.exposureEvidence.get(keys.nativeSessionKey) : undefined,
    ),
  );

  // If the current epoch/cohort already had a confirmed cold delivery (contextMode='hot')
  // yet neither the in-memory overlay nor disk has a cohort record for it, an earlier turn in
  // this exact cohort failed to persist before restart -> fail closed to unverified.
  if (keys.currentCohortAlreadyDelivered && !cohortReg && recordedEvidence !== 'exposed') {
    recordedEvidence = 'unverified';
  }

  // If an intermediate compaction epoch was lost on disk before a process restart, fail closed to unverified.
  if (keys.tracksCompactionEpochs && keys.contextEpoch !== undefined && recordedEvidence !== 'exposed') {
    const epochs = [
      scopeKey ? overlay?.maxEpochByScope.get(scopeKey) : undefined,
      keys.nativeSessionKey ? overlay?.maxEpochByScope.get(keys.nativeSessionKey) : undefined,
      scopeKey ? disk.maxEpochByScope.get(scopeKey) : undefined,
      keys.nativeSessionKey ? disk.maxEpochByScope.get(keys.nativeSessionKey) : undefined,
    ].filter((v): v is number => v !== undefined);
    const maxKnownEpoch = epochs.length > 0 ? Math.max(...epochs) : undefined;
    if (maxKnownEpoch !== undefined && keys.contextEpoch > maxKnownEpoch + 1) {
      recordedEvidence = 'unverified';
    }
  }

  const priorReminderEvidence: PreActionPriorReminderEvidence =
    recordedEvidence ?? (keys.hasPreexistingNativeSession || disk.diskUnreadable ? 'unverified' : 'verified_clean');
  return {
    ...(cohortReg ? { existingArm: cohortReg.arm, existingCohortEntryEvidence: cohortReg.entryEvidence } : {}),
    sessionHadPriorReminder: priorReminderEvidence === 'exposed',
    priorReminderEvidence,
  };
}

export async function findTurnByInvocation(
  filePath: string,
  invocationId: string,
): Promise<PreActionReminderTurnObservation | undefined> {
  const overlayTurn = inMemoryDeliveryOverlay.get(filePath)?.turnsByInvocationId.get(invocationId);
  if (overlayTurn) return overlayTurn;
  const disk = await getDiskIndex(filePath);
  return disk.turnsByInvocationId.get(invocationId);
}
