import type {
  PreActionPriorReminderEvidence,
  PreActionReminderArm,
  PreActionReminderAssignmentUnit,
  PreActionReminderFamily,
} from './pre-action-reminder.js';
import type { PreActionReminderToolSnapshot, PreActionSearchQueryRecord } from './pre-action-reminder-tracker.js';

export interface PreActionReminderTurnObservation extends PreActionReminderToolSnapshot {
  readonly schemaVersion: 1;
  readonly kind: 'turn_observation';
  readonly timestamp: number;
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly family: PreActionReminderFamily;
  readonly clientId: string;
  readonly model?: string;
  readonly carrier?: string;
  readonly assignmentUnit?: PreActionReminderAssignmentUnit;
  readonly nativeSessionId?: string;
  readonly nativeSessionKey?: string;
  readonly exposureScopeKey?: string;
  readonly cohortKey: string;
  readonly assignmentReused: boolean;
  readonly sessionHadPriorReminder: boolean;
  readonly priorReminderEvidence: PreActionPriorReminderEvidence;
  /** 抽签入组前零曝光证据（双组对称入组口径，不受本届 treatment 自身后续曝光影响）。 */
  readonly cohortEntryEvidence?: PreActionPriorReminderEvidence;
  readonly originTriggerMessageId?: string;
  readonly arm: PreActionReminderArm;
  readonly reminderShown: boolean;
  readonly holdoutRate: number;
  readonly contextMode: string;
  readonly contextEpoch?: number;
  readonly invocationOrigin: string;
  readonly ordinaryWorkTurn: boolean;
  readonly directoryAvailable: boolean;
}

export interface PreActionReminderOutcomeRecord {
  readonly schemaVersion: 1;
  readonly kind: 'opportunity_outcome';
  readonly timestamp: number;
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly family: PreActionReminderFamily;
  readonly arm: PreActionReminderArm;
  readonly reminderShown: boolean;
  readonly sessionHadPriorReminder?: boolean;
  readonly priorReminderEvidence?: PreActionPriorReminderEvidence;
  readonly cohortEntryEvidence?: PreActionPriorReminderEvidence;
  readonly recalledAndOpened: boolean;
  readonly originalQuery: string | null;
  readonly targetDocument: string;
  readonly repo?: string;
  readonly note?: string;
}

export interface PreActionReminderOpportunityAssessment {
  readonly schemaVersion: 1;
  readonly kind: 'opportunity_assessment';
  readonly timestamp: number;
  readonly invocationId: string;
  readonly hasOpportunity: boolean;
  readonly note?: string;
}

export interface PreActionReminderOrdinaryTurnGrade {
  readonly schemaVersion: 1;
  readonly kind: 'ordinary_turn_grade';
  readonly timestamp: number;
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly family: PreActionReminderFamily;
  readonly arm: PreActionReminderArm;
  readonly reminderShown: boolean;
  readonly sessionHadPriorReminder: boolean;
  readonly priorReminderEvidence: PreActionPriorReminderEvidence;
  readonly cohortEntryEvidence?: PreActionPriorReminderEvidence;
  readonly ordinaryNoSearchNeeded: boolean;
  readonly searchEvidenceCount: number;
  readonly note?: string;
}

export type PreActionReminderLogRecord =
  | PreActionReminderTurnObservation
  | PreActionReminderOutcomeRecord
  | PreActionReminderOpportunityAssessment
  | PreActionReminderOrdinaryTurnGrade;

export interface PreActionReminderArmSummary {
  readonly turnCount: number;
  readonly interactiveTurnCount: number;
  readonly interactiveTurnSearchEvidenceTotal: number;
  readonly interactiveTurnAvgSearchEvidence: number | null;
  readonly ordinaryTurnCount: number;
  readonly ordinaryTurnSearchEvidenceTotal: number;
  readonly ordinaryTurnAvgSearchEvidence: number | null;
  readonly observedSearchThenOpenCount: number;
  readonly trueOpportunityCount: number;
  readonly recalledAndOpenedCount: number;
  readonly naturalMissCount: number;
}

export interface PreActionReminderFamilySummary {
  readonly treatment: PreActionReminderArmSummary;
  readonly control: PreActionReminderArmSummary;
  readonly disabled: PreActionReminderArmSummary;
  readonly contaminatedControlTurnCount: number;
  readonly contaminatedControlOpportunityCount: number;
  readonly unverifiedControlTurnCount: number;
  readonly unverifiedControlOpportunityCount: number;
  readonly contaminatedTreatmentTurnCount: number;
  readonly contaminatedTreatmentOpportunityCount: number;
  readonly unverifiedTreatmentTurnCount: number;
  readonly unverifiedTreatmentOpportunityCount: number;
  readonly extraSearchEvidencePerOrdinaryTurn: number | null;
  readonly exceedsCostThreshold: boolean;
}

export interface PreActionReminderSummary {
  readonly byFamily: Readonly<Record<PreActionReminderFamily, PreActionReminderFamilySummary>>;
  readonly naturalMisses: readonly PreActionReminderOutcomeRecord[];
}

export interface BlindPreActionReminderSampleItem {
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly family: PreActionReminderFamily;
  readonly timestamp: number;
  readonly invocationOrigin: string;
  readonly originTriggerMessageId?: string;
  readonly searchEvidenceCount: number;
  readonly searchQueries: readonly (PreActionSearchQueryRecord & { readonly queryIndex: number })[];
  readonly openedTargets: readonly string[];
  readonly zeroHitQueries: readonly string[];
  readonly alreadyGradedOrdinary: boolean;
  readonly alreadyGradedOpportunity: boolean;
}
