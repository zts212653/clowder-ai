import type Database from 'better-sqlite3';

export interface WatcherBackfillSessionRecord {
  id: string;
  userId: string;
  catId: string;
  threadId: string;
  sessionPurpose?: string;
}

export interface WatcherBackfillExecutionRecord {
  invocationId: string;
  executionKind: string;
  catId?: string;
  threadId?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface WatcherBackfillPanelRound {
  roundId: string;
  userId: string;
  threadId: string;
  createdAt: number;
  members: ReadonlyArray<{
    catId: string;
    sessionId?: string;
    invocationId?: string;
  }>;
}

export interface WatcherBackfillSessionLookup {
  get(id: string): WatcherBackfillSessionRecord | null | Promise<WatcherBackfillSessionRecord | null>;
}

export interface WatcherBackfillExecutionLookup {
  get(invocationId: string): WatcherBackfillExecutionRecord | null | Promise<WatcherBackfillExecutionRecord | null>;
}

export interface WatcherBackfillPanelLedger {
  list(query: {
    userId: string;
    until?: number;
    limit: number;
  }): readonly WatcherBackfillPanelRound[] | Promise<readonly WatcherBackfillPanelRound[]>;
}

export interface VerifiedWatcherRequestProof {
  actorKey: string;
  requestId: string;
  sessionId: string;
  threadId: string;
  invocationId?: string;
  proof: {
    sessionPurpose: boolean;
    executionKind: boolean;
    panelLedger: boolean;
  };
}

export interface ApprovedWatcherBackfillRequest {
  actorKey: string;
  requestId: string;
  matterId: string;
  revision: number;
  recordedAt: number;
  sessionId: string;
  invocationId?: string;
}

export interface WatcherMatterBackfillManifest {
  version: 1;
  ownerUserId: string;
  approvedRequests: readonly ApprovedWatcherBackfillRequest[];
  sealRemainingAsReviewed?: boolean;
}

export interface PlannedWatcherBackfillRequest extends ApprovedWatcherBackfillRequest {
  threadId: string;
  operation: string;
  authoredEntryIds: string[];
  proof: VerifiedWatcherRequestProof['proof'];
}

export interface BackfillLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface PlanWatcherMatterBackfillDeps {
  db: Database.Database;
  ownerUserId: string;
  transcriptDataDir: string;
  sessions: WatcherBackfillSessionLookup;
  executions: WatcherBackfillExecutionLookup;
  watcherPanelLedger?: WatcherBackfillPanelLedger;
}

export interface BackfillWatcherMatterRolesDeps extends PlanWatcherMatterBackfillDeps {
  runWrite: <T>(operation: () => T | Promise<T>) => Promise<T>;
  /** Explicit reconciled allowlist; every item is still re-verified against hard system evidence before apply. */
  approvedRequests?: readonly ApprovedWatcherBackfillRequest[];
  /** Optional local runtime-only manifest JSON path (outside git); absent file behaves as empty allowlist. */
  manifestPath?: string;
  /** Seal completion fence even if unapproved ambiguous candidates remain after explicit operator review. */
  sealRemainingAsReviewed?: boolean;
  logger?: BackfillLogger;
  force?: boolean;
}

export interface BackfilledEntryRecord {
  table: 'memory_matter_entries';
  matterId: string;
  entryId: string;
  status: string;
  actorKey: string;
  requestId: string;
  sessionId: string;
  invocationId?: string;
  propagatedFromEntryId?: string;
  previousSourceKey?: string;
  newSourceKey?: string;
  proof: VerifiedWatcherRequestProof['proof'];
  previousRole: null;
  newRole: 'watcher';
}

export interface BackfilledDescriptionRecord {
  table: 'memory_matters';
  matterId: string;
  revision: number;
  actorKey: string;
  requestId: string;
  sessionId: string;
  invocationId?: string;
  viaDescriptionEntryId?: string;
  proof: VerifiedWatcherRequestProof['proof'];
  previousRole: null;
  newRole: 'watcher';
}

export interface WatcherBackfillMissingSession {
  threadId: string;
  catId: string;
  sessionId: string;
}

export interface WatcherBackfillCandidateMeta {
  matterId: string;
  operation: string;
  revision: number;
  recordedAt: number;
  entrySummaries: string[];
  descriptionAfter?: string;
}

export type WatcherBackfillIncompleteReason =
  | 'transcript_dir_unavailable'
  | 'missing_known_watcher_sessions'
  | 'transcript_read_error'
  | 'awaiting_verified_manifest'
  | 'manifest_unreadable'
  | 'unverified_approved_requests';

export type WatcherMatterBackfillPlan =
  | {
      status: 'unavailable';
      reason: 'transcript_dir_unavailable';
      scannedRequests: number;
      candidates: [];
      missingSessions: [];
      readErrors: [];
    }
  | {
      status: 'ready';
      scannedRequests: number;
      candidates: PlannedWatcherBackfillRequest[];
      incompleteReason?: 'missing_known_watcher_sessions' | 'transcript_read_error';
      missingSessions: WatcherBackfillMissingSession[];
      readErrors: string[];
    };

export type BackfillWatcherMatterRolesResult =
  | { skipped: true; reason: 'already_completed'; entriesUpdated: []; descriptionsUpdated: [] }
  | {
      skipped: false;
      incomplete?: true;
      reason?: WatcherBackfillIncompleteReason;
      missingSessions?: WatcherBackfillMissingSession[];
      pendingVerification?: PlannedWatcherBackfillRequest[];
      rejectedApprovals?: ApprovedWatcherBackfillRequest[];
      scannedRequests: number;
      verifiedWatcherRequests: number;
      entriesUpdated: BackfilledEntryRecord[];
      descriptionsUpdated: BackfilledDescriptionRecord[];
    };
