import type {
  PreActionPriorReminderEvidence,
  PreActionReminderArm,
  PreActionReminderFamily,
} from './pre-action-reminder.js';
import type {
  BlindPreActionReminderSampleItem,
  PreActionReminderArmSummary,
  PreActionReminderFamilySummary,
  PreActionReminderLogRecord,
  PreActionReminderOrdinaryTurnGrade,
  PreActionReminderOutcomeRecord,
  PreActionReminderSummary,
  PreActionReminderTurnObservation,
} from './pre-action-reminder-types.js';

export type {
  BlindPreActionReminderSampleItem,
  PreActionReminderArmSummary,
  PreActionReminderFamilySummary,
  PreActionReminderLogRecord,
  PreActionReminderOpportunityAssessment,
  PreActionReminderOrdinaryTurnGrade,
  PreActionReminderOutcomeRecord,
  PreActionReminderSummary,
  PreActionReminderTurnObservation,
} from './pre-action-reminder-types.js';

const EXTRA_SEARCH_COST_THRESHOLD = 1;
const ALL_FAMILIES: readonly PreActionReminderFamily[] = ['claude', 'kimi', 'agy_gemini', 'codex', 'dsh', 'other'];

interface MutableArmBucket {
  turnCount: number;
  interactiveTurnCount: number;
  interactiveTurnSearchEvidenceTotal: number;
  ordinaryTurnCount: number;
  ordinaryTurnSearchEvidenceTotal: number;
  observedSearchThenOpenCount: number;
  trueOpportunityCount: number;
  recalledAndOpenedCount: number;
  naturalMissCount: number;
}

interface MutableFamilyGroup {
  treatment: MutableArmBucket;
  control: MutableArmBucket;
  disabled: MutableArmBucket;
  contaminatedControlTurnCount: number;
  contaminatedControlOpportunityCount: number;
  unverifiedControlTurnCount: number;
  unverifiedControlOpportunityCount: number;
  contaminatedTreatmentTurnCount: number;
  contaminatedTreatmentOpportunityCount: number;
  unverifiedTreatmentTurnCount: number;
  unverifiedTreatmentOpportunityCount: number;
}

function emptyBucket(): MutableArmBucket {
  return {
    turnCount: 0,
    interactiveTurnCount: 0,
    interactiveTurnSearchEvidenceTotal: 0,
    ordinaryTurnCount: 0,
    ordinaryTurnSearchEvidenceTotal: 0,
    observedSearchThenOpenCount: 0,
    trueOpportunityCount: 0,
    recalledAndOpenedCount: 0,
    naturalMissCount: 0,
  };
}

function createFamilyGroup(): MutableFamilyGroup {
  return {
    treatment: emptyBucket(),
    control: emptyBucket(),
    disabled: emptyBucket(),
    contaminatedControlTurnCount: 0,
    contaminatedControlOpportunityCount: 0,
    unverifiedControlTurnCount: 0,
    unverifiedControlOpportunityCount: 0,
    contaminatedTreatmentTurnCount: 0,
    contaminatedTreatmentOpportunityCount: 0,
    unverifiedTreatmentTurnCount: 0,
    unverifiedTreatmentOpportunityCount: 0,
  };
}

function finalizeBucket(bucket: MutableArmBucket): PreActionReminderArmSummary {
  return {
    turnCount: bucket.turnCount,
    interactiveTurnCount: bucket.interactiveTurnCount,
    interactiveTurnSearchEvidenceTotal: bucket.interactiveTurnSearchEvidenceTotal,
    interactiveTurnAvgSearchEvidence:
      bucket.interactiveTurnCount > 0 ? bucket.interactiveTurnSearchEvidenceTotal / bucket.interactiveTurnCount : null,
    ordinaryTurnCount: bucket.ordinaryTurnCount,
    ordinaryTurnSearchEvidenceTotal: bucket.ordinaryTurnSearchEvidenceTotal,
    ordinaryTurnAvgSearchEvidence:
      bucket.ordinaryTurnCount > 0 ? bucket.ordinaryTurnSearchEvidenceTotal / bucket.ordinaryTurnCount : null,
    observedSearchThenOpenCount: bucket.observedSearchThenOpenCount,
    trueOpportunityCount: bucket.trueOpportunityCount,
    recalledAndOpenedCount: bucket.recalledAndOpenedCount,
    naturalMissCount: bucket.naturalMissCount,
  };
}

function resolveEvidence(
  explicit: PreActionPriorReminderEvidence | undefined,
  hadPrior: boolean | undefined,
): PreActionPriorReminderEvidence {
  if (hadPrior === true || explicit === 'exposed') return 'exposed';
  if (explicit === 'unverified') return 'unverified';
  return 'verified_clean';
}

function countSymmetricExclusion(
  group: MutableFamilyGroup,
  arm: PreActionReminderArm,
  entryEvidence: PreActionPriorReminderEvidence,
  unit: 'turn' | 'opportunity',
): boolean {
  if (arm === 'disabled' || entryEvidence === 'verified_clean') return false;
  if (arm === 'control') {
    if (entryEvidence === 'exposed') {
      if (unit === 'turn') group.contaminatedControlTurnCount += 1;
      else group.contaminatedControlOpportunityCount += 1;
    } else if (unit === 'turn') {
      group.unverifiedControlTurnCount += 1;
    } else {
      group.unverifiedControlOpportunityCount += 1;
    }
    return true;
  }
  if (entryEvidence === 'exposed') {
    if (unit === 'turn') group.contaminatedTreatmentTurnCount += 1;
    else group.contaminatedTreatmentOpportunityCount += 1;
  } else if (unit === 'turn') {
    group.unverifiedTreatmentTurnCount += 1;
  } else {
    group.unverifiedTreatmentOpportunityCount += 1;
  }
  return true;
}

/** 构造盲判抽样队列：默认按汇总同一入组条件预筛（跳过 unverified / 已曝光重抽 cohort），并剥离全部揭盲字段。 */
export function buildBlindPreActionReminderSample(
  records: readonly PreActionReminderLogRecord[],
  options: {
    readonly family?: PreActionReminderFamily;
    readonly limit?: number;
    readonly includeGraded?: boolean;
    readonly includeIneligible?: boolean;
    readonly pendingFor?: 'any' | 'incomplete' | 'ordinary' | 'opportunity';
  } = {},
): BlindPreActionReminderSampleItem[] {
  const gradedOrdinary = new Set<string>();
  const gradedOpportunity = new Set<string>();
  const cohortEntryByKey = new Map<string, PreActionPriorReminderEvidence>();
  for (const record of records) {
    if (record.kind === 'turn_observation' && !cohortEntryByKey.has(record.cohortKey)) {
      cohortEntryByKey.set(
        record.cohortKey,
        record.cohortEntryEvidence ?? resolveEvidence(record.priorReminderEvidence, record.sessionHadPriorReminder),
      );
    } else if (record.kind === 'ordinary_turn_grade') {
      gradedOrdinary.add(record.invocationId);
    } else if (record.kind === 'opportunity_outcome' || record.kind === 'opportunity_assessment') {
      gradedOpportunity.add(record.invocationId);
    }
  }
  const pendingFor = options.pendingFor ?? 'any';
  const items: BlindPreActionReminderSampleItem[] = [];
  for (const record of records) {
    if (record.kind !== 'turn_observation') continue;
    if (options.family && record.family !== options.family) continue;
    if (!options.includeIneligible && record.arm !== 'disabled') {
      const entryEvidence =
        record.cohortEntryEvidence ??
        cohortEntryByKey.get(record.cohortKey) ??
        resolveEvidence(record.priorReminderEvidence, record.sessionHadPriorReminder);
      if (entryEvidence !== 'verified_clean') continue;
    }
    const isGradedOrdinary = gradedOrdinary.has(record.invocationId);
    const isGradedOpportunity = gradedOpportunity.has(record.invocationId);
    if (!options.includeGraded) {
      if (pendingFor === 'any' && (isGradedOrdinary || isGradedOpportunity)) continue;
      if (pendingFor === 'incomplete' && isGradedOrdinary && isGradedOpportunity) continue;
      if (pendingFor === 'ordinary' && isGradedOrdinary) continue;
      if (pendingFor === 'opportunity' && isGradedOpportunity) continue;
    }
    items.push({
      invocationId: record.invocationId,
      threadId: record.threadId,
      catId: record.catId,
      family: record.family,
      timestamp: record.timestamp,
      invocationOrigin: record.invocationOrigin,
      ...(record.originTriggerMessageId ? { originTriggerMessageId: record.originTriggerMessageId } : {}),
      searchEvidenceCount: record.searchEvidenceCount,
      searchQueries: record.searchQueries.map((q, queryIndex) => ({ queryIndex, ...q })),
      openedTargets: record.openedTargets,
      zeroHitQueries: record.zeroHitQueries,
      alreadyGradedOrdinary: isGradedOrdinary,
      alreadyGradedOpportunity: isGradedOpportunity,
    });
  }
  return options.limit && options.limit > 0 ? items.slice(0, options.limit) : items;
}

/**
 * 按家族与对照分组汇总：
 * - treatment 与 control 均采用相同入组条件（cohortEntryEvidence === 'verified_clean'），
 *   本届合格 treatment 自身造成的后续曝光仍属同一合格 cohort；
 * - 同一 (invocationId, targetDocument) 的机会判卷按最后一次覆盖去重，保留一轮多目标；
 * - 核定普通开工成本分母只纳入 ordinary_turn_grade.ordinaryNoSearchNeeded === true。
 */
export function summarizePreActionReminderObservations(
  records: readonly PreActionReminderLogRecord[],
): PreActionReminderSummary {
  const groups: Record<PreActionReminderFamily, MutableFamilyGroup> = {
    claude: createFamilyGroup(),
    kimi: createFamilyGroup(),
    agy_gemini: createFamilyGroup(),
    codex: createFamilyGroup(),
    dsh: createFamilyGroup(),
    other: createFamilyGroup(),
  };

  const turnByInvocation = new Map<string, PreActionReminderTurnObservation>();
  const cohortEntryByKey = new Map<string, PreActionPriorReminderEvidence>();
  const latestOrdinaryGradeByInvocation = new Map<string, PreActionReminderOrdinaryTurnGrade>();
  const latestOutcomeByKey = new Map<string, PreActionReminderOutcomeRecord>();

  for (const record of records) {
    if (record.kind === 'turn_observation') {
      turnByInvocation.set(record.invocationId, record);
      if (!cohortEntryByKey.has(record.cohortKey)) {
        cohortEntryByKey.set(
          record.cohortKey,
          record.cohortEntryEvidence ?? resolveEvidence(record.priorReminderEvidence, record.sessionHadPriorReminder),
        );
      }
    } else if (record.kind === 'ordinary_turn_grade') {
      latestOrdinaryGradeByInvocation.set(record.invocationId, record);
    } else if (record.kind === 'opportunity_outcome') {
      latestOutcomeByKey.set(`${record.invocationId}\u0000${record.targetDocument.trim()}`, record);
    } else if (record.kind === 'opportunity_assessment' && record.hasOpportunity === false) {
      const prefix = `${record.invocationId}\u0000`;
      for (const key of latestOutcomeByKey.keys()) {
        if (key.startsWith(prefix)) latestOutcomeByKey.delete(key);
      }
    }
  }

  for (const record of records) {
    if (record.kind !== 'turn_observation') continue;
    const familyGroup = groups[record.family] ?? groups.other;
    const entryEvidence =
      record.cohortEntryEvidence ??
      cohortEntryByKey.get(record.cohortKey) ??
      resolveEvidence(record.priorReminderEvidence, record.sessionHadPriorReminder);
    if (countSymmetricExclusion(familyGroup, record.arm, entryEvidence, 'turn')) continue;
    const armBucket = familyGroup[record.arm];
    armBucket.turnCount += 1;
    armBucket.observedSearchThenOpenCount += record.recalledAndOpenedCount;
    if (record.ordinaryWorkTurn) {
      armBucket.interactiveTurnCount += 1;
      armBucket.interactiveTurnSearchEvidenceTotal += record.searchEvidenceCount;
    }
  }

  const naturalMisses: PreActionReminderOutcomeRecord[] = [];
  for (const record of latestOutcomeByKey.values()) {
    const familyGroup = groups[record.family] ?? groups.other;
    const turn = turnByInvocation.get(record.invocationId);
    const entryEvidence =
      record.cohortEntryEvidence ??
      turn?.cohortEntryEvidence ??
      (turn ? cohortEntryByKey.get(turn.cohortKey) : undefined) ??
      resolveEvidence(
        record.priorReminderEvidence ?? turn?.priorReminderEvidence,
        record.sessionHadPriorReminder ?? turn?.sessionHadPriorReminder,
      );
    if (!record.recalledAndOpened) naturalMisses.push(record);
    if (countSymmetricExclusion(familyGroup, record.arm, entryEvidence, 'opportunity')) continue;
    const armBucket = familyGroup[record.arm];
    armBucket.trueOpportunityCount += 1;
    if (record.recalledAndOpened) armBucket.recalledAndOpenedCount += 1;
    else armBucket.naturalMissCount += 1;
  }

  for (const grade of latestOrdinaryGradeByInvocation.values()) {
    if (!grade.ordinaryNoSearchNeeded) continue;
    const familyGroup = groups[grade.family] ?? groups.other;
    const turn = turnByInvocation.get(grade.invocationId);
    const entryEvidence =
      grade.cohortEntryEvidence ??
      turn?.cohortEntryEvidence ??
      (turn ? cohortEntryByKey.get(turn.cohortKey) : undefined) ??
      resolveEvidence(grade.priorReminderEvidence, grade.sessionHadPriorReminder);
    if ((grade.arm === 'control' || grade.arm === 'treatment') && entryEvidence !== 'verified_clean') continue;
    const armBucket = familyGroup[grade.arm];
    armBucket.ordinaryTurnCount += 1;
    armBucket.ordinaryTurnSearchEvidenceTotal += grade.searchEvidenceCount;
  }

  const byFamily = {} as Record<PreActionReminderFamily, PreActionReminderFamilySummary>;
  for (const family of ALL_FAMILIES) {
    const group = groups[family];
    const treatment = finalizeBucket(group.treatment);
    const control = finalizeBucket(group.control);
    const disabled = finalizeBucket(group.disabled);
    const extraSearchEvidencePerOrdinaryTurn =
      treatment.ordinaryTurnAvgSearchEvidence !== null && control.ordinaryTurnAvgSearchEvidence !== null
        ? treatment.ordinaryTurnAvgSearchEvidence - control.ordinaryTurnAvgSearchEvidence
        : null;
    byFamily[family] = {
      treatment,
      control,
      disabled,
      contaminatedControlTurnCount: group.contaminatedControlTurnCount,
      contaminatedControlOpportunityCount: group.contaminatedControlOpportunityCount,
      unverifiedControlTurnCount: group.unverifiedControlTurnCount,
      unverifiedControlOpportunityCount: group.unverifiedControlOpportunityCount,
      contaminatedTreatmentTurnCount: group.contaminatedTreatmentTurnCount,
      contaminatedTreatmentOpportunityCount: group.contaminatedTreatmentOpportunityCount,
      unverifiedTreatmentTurnCount: group.unverifiedTreatmentTurnCount,
      unverifiedTreatmentOpportunityCount: group.unverifiedTreatmentOpportunityCount,
      extraSearchEvidencePerOrdinaryTurn,
      exceedsCostThreshold:
        extraSearchEvidencePerOrdinaryTurn !== null && extraSearchEvidencePerOrdinaryTurn > EXTRA_SEARCH_COST_THRESHOLD,
    };
  }

  return { byFamily, naturalMisses };
}
