import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createModuleLogger } from '../../../infrastructure/logger.js';
import {
  applyTurnToDiskIndex,
  DEFAULT_PRE_ACTION_REMINDER_LOG_PATH,
  findTurnByInvocation,
  getDiskIndex,
  recordTurnInOverlay,
} from './pre-action-reminder-session-index.js';
import type {
  PreActionReminderLogRecord,
  PreActionReminderOpportunityAssessment,
  PreActionReminderOrdinaryTurnGrade,
  PreActionReminderOutcomeRecord,
  PreActionReminderTurnObservation,
} from './pre-action-reminder-types.js';

export {
  clearPreActionReminderSessionCache,
  DEFAULT_PRE_ACTION_REMINDER_LOG_PATH,
  lookupPreActionReminderSessionState,
  readPreActionReminderObservations,
  recordPreActionReminderDeliveryInMemory,
} from './pre-action-reminder-session-index.js';
export {
  type BlindPreActionReminderSampleItem,
  buildBlindPreActionReminderSample,
  type PreActionReminderArmSummary,
  type PreActionReminderFamilySummary,
  type PreActionReminderLogRecord,
  type PreActionReminderOpportunityAssessment,
  type PreActionReminderOrdinaryTurnGrade,
  type PreActionReminderOutcomeRecord,
  type PreActionReminderSummary,
  type PreActionReminderTurnObservation,
  summarizePreActionReminderObservations,
} from './pre-action-reminder-summary.js';
export {
  type PreActionReminderToolSnapshot,
  PreActionReminderTurnTracker,
  type PreActionSearchQueryRecord,
} from './pre-action-reminder-tracker.js';

const log = createModuleLogger('pre-action-reminder');

async function appendJsonl(filePath: string, record: PreActionReminderLogRecord): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

export async function recordPreActionReminderTurn(
  input: Omit<PreActionReminderTurnObservation, 'schemaVersion' | 'kind' | 'timestamp'> & {
    readonly timestamp?: number;
  },
  options: { readonly logPath?: string } = {},
): Promise<PreActionReminderTurnObservation> {
  const filePath = options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH;
  const record: PreActionReminderTurnObservation = {
    schemaVersion: 1,
    kind: 'turn_observation',
    timestamp: input.timestamp ?? Date.now(),
    ...input,
  };
  recordTurnInOverlay(filePath, record);
  log.info(
    {
      invocationId: record.invocationId,
      threadId: record.threadId,
      catId: record.catId,
      family: record.family,
      arm: record.arm,
      assignmentUnit: record.assignmentUnit,
      reminderShown: record.reminderShown,
      assignmentReused: record.assignmentReused,
      sessionHadPriorReminder: record.sessionHadPriorReminder,
      priorReminderEvidence: record.priorReminderEvidence,
      cohortEntryEvidence: record.cohortEntryEvidence,
      nativeSessionId: record.nativeSessionId,
      ordinaryWorkTurn: record.ordinaryWorkTurn,
      searchEvidenceCount: record.searchEvidenceCount,
      readMemoryCount: record.readMemoryCount,
      recalledAndOpenedCount: record.recalledAndOpenedCount,
      zeroHitQueryCount: record.zeroHitQueries.length,
      contextMode: record.contextMode,
      contextEpoch: record.contextEpoch,
    },
    '[F332] pre-action reminder turn observation',
  );
  const disk = await getDiskIndex(filePath);
  await appendJsonl(filePath, record);
  applyTurnToDiskIndex(disk, record);
  return record;
}

export async function recordPreActionReminderOutcome(
  input: Omit<PreActionReminderOutcomeRecord, 'schemaVersion' | 'kind' | 'timestamp'> & { readonly timestamp?: number },
  options: { readonly logPath?: string; readonly silentLog?: boolean } = {},
): Promise<PreActionReminderOutcomeRecord> {
  const record: PreActionReminderOutcomeRecord = {
    schemaVersion: 1,
    kind: 'opportunity_outcome',
    timestamp: input.timestamp ?? Date.now(),
    ...input,
  };
  if (!options.silentLog) {
    log.info(
      {
        invocationId: record.invocationId,
        threadId: record.threadId,
        catId: record.catId,
        family: record.family,
        arm: record.arm,
        reminderShown: record.reminderShown,
        recalledAndOpened: record.recalledAndOpened,
        originalQuery: record.originalQuery,
        targetDocument: record.targetDocument,
        repo: record.repo,
      },
      '[F332] pre-action reminder opportunity outcome',
    );
  }
  await appendJsonl(options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH, record);
  return record;
}

/** 盲判按 invocationId 自动揭盲回填机会/自然漏找结果；多条不同检索词时要求显式指定 originalQuery 或 queryIndex。 */
export async function recordPreActionReminderOutcomeByInvocation(
  input: {
    readonly invocationId: string;
    readonly recalledAndOpened: boolean;
    readonly targetDocument: string;
    readonly originalQuery?: string | null;
    readonly queryIndex?: number;
    readonly repo?: string;
    readonly note?: string;
    readonly timestamp?: number;
  },
  options: { readonly logPath?: string; readonly silentLog?: boolean } = {},
): Promise<PreActionReminderOutcomeRecord> {
  const filePath = options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH;
  const turn = await findTurnByInvocation(filePath, input.invocationId);
  if (!turn) throw new Error(`pre_action_reminder_turn_not_found:${input.invocationId}`);

  if (input.originalQuery !== undefined && input.queryIndex !== undefined) {
    throw new Error('pre_action_reminder_conflicting_query_selector');
  }

  let resolvedQuery: string | null;
  if (input.originalQuery !== undefined) {
    resolvedQuery = input.originalQuery;
  } else if (input.queryIndex !== undefined) {
    if (!Number.isInteger(input.queryIndex) || input.queryIndex < 0 || input.queryIndex >= turn.searchQueries.length) {
      throw new Error(`pre_action_reminder_invalid_query_index:${input.queryIndex}`);
    }
    const selected = turn.searchQueries[input.queryIndex]?.query.trim() ?? '';
    resolvedQuery = selected.length > 0 ? selected : null;
  } else {
    const distinctQueries = [...new Set(turn.searchQueries.map((q) => q.query.trim()).filter((q) => q.length > 0))];
    if (distinctQueries.length === 0) {
      resolvedQuery = null;
    } else if (distinctQueries.length === 1) {
      resolvedQuery = distinctQueries[0] ?? null;
    } else {
      throw new Error(`pre_action_reminder_ambiguous_original_query:${input.invocationId}:${distinctQueries.length}`);
    }
  }

  return recordPreActionReminderOutcome(
    {
      invocationId: turn.invocationId,
      threadId: turn.threadId,
      catId: turn.catId,
      family: turn.family,
      arm: turn.arm,
      reminderShown: turn.reminderShown,
      sessionHadPriorReminder: turn.sessionHadPriorReminder,
      priorReminderEvidence: turn.priorReminderEvidence,
      ...(turn.cohortEntryEvidence ? { cohortEntryEvidence: turn.cohortEntryEvidence } : {}),
      recalledAndOpened: input.recalledAndOpened,
      originalQuery: resolvedQuery,
      targetDocument: input.targetDocument,
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
    },
    { logPath: filePath, ...(options.silentLog ? { silentLog: true } : {}) },
  );
}

/** 盲判按 invocationId 记录「本轮无记忆召回机会」，使抽样队列推进到下一条待判样本。 */
export async function recordPreActionReminderNoOpportunityByInvocation(
  input: {
    readonly invocationId: string;
    readonly note?: string;
    readonly timestamp?: number;
  },
  options: { readonly logPath?: string } = {},
): Promise<PreActionReminderOpportunityAssessment> {
  const filePath = options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH;
  const turn = await findTurnByInvocation(filePath, input.invocationId);
  if (!turn) throw new Error(`pre_action_reminder_turn_not_found:${input.invocationId}`);
  const record: PreActionReminderOpportunityAssessment = {
    schemaVersion: 1,
    kind: 'opportunity_assessment',
    timestamp: input.timestamp ?? Date.now(),
    invocationId: turn.invocationId,
    hasOpportunity: false,
    ...(input.note ? { note: input.note } : {}),
  };
  await appendJsonl(filePath, record);
  return record;
}

/** 盲判按 invocationId 核定该轮是否属于「本来无需搜索的普通开工消息」（成本分母）。 */
export async function recordPreActionReminderTurnGradeByInvocation(
  input: {
    readonly invocationId: string;
    readonly ordinaryNoSearchNeeded: boolean;
    readonly note?: string;
    readonly timestamp?: number;
  },
  options: { readonly logPath?: string } = {},
): Promise<PreActionReminderOrdinaryTurnGrade> {
  const filePath = options.logPath ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH;
  const turn = await findTurnByInvocation(filePath, input.invocationId);
  if (!turn) throw new Error(`pre_action_reminder_turn_not_found:${input.invocationId}`);
  const record: PreActionReminderOrdinaryTurnGrade = {
    schemaVersion: 1,
    kind: 'ordinary_turn_grade',
    timestamp: input.timestamp ?? Date.now(),
    invocationId: turn.invocationId,
    threadId: turn.threadId,
    catId: turn.catId,
    family: turn.family,
    arm: turn.arm,
    reminderShown: turn.reminderShown,
    sessionHadPriorReminder: turn.sessionHadPriorReminder,
    priorReminderEvidence: turn.priorReminderEvidence,
    ...(turn.cohortEntryEvidence ? { cohortEntryEvidence: turn.cohortEntryEvidence } : {}),
    ordinaryNoSearchNeeded: input.ordinaryNoSearchNeeded,
    searchEvidenceCount: turn.searchEvidenceCount,
    ...(input.note ? { note: input.note } : {}),
  };
  await appendJsonl(filePath, record);
  return record;
}
