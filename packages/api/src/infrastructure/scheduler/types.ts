import type {
  ConnectorSource,
  SchedulerLifecycleEvent,
  SchedulerMessageExtra,
  SchedulerToastPayload,
} from '@cat-cafe/shared';
import type { IBallCustodyIngest } from '../../domains/ball-custody/BallCustodyIngest.js';
import type { OwnerAuthProvenance } from '../../domains/cats/services/owner-auth-provenance.js';

export type { SchedulerLifecycleEvent, SchedulerMessageExtra, SchedulerToastPayload } from '@cat-cafe/shared';

// ─── F139: Unified Schedule Abstraction ────────────────────

/** Single work item returned by gate — one per subject */
export interface WorkItem<Signal = unknown> {
  signal: Signal;
  subjectKey: string;
  dedupeKey?: string;
}

/** Typed signal gate result — replaces boolean eligibility checks */
export type GateResult<Signal = unknown> =
  | { run: false; reason: string }
  | { run: true; workItems: WorkItem<Signal>[] };

/** Gate context passed to admission gate */
export interface GateCtx {
  taskId: string;
  lastRunAt: number | null;
  tickCount: number;
  signal?: AbortSignal;
  deadlineMs?: number;
}

/** Task profile presets (ADR-022 KD-1) */
export type TaskProfile = 'awareness' | 'poller';

/** Phase 2: Trigger spec — interval, cron, or once (#415) */
export type TriggerSpec =
  | { type: 'interval'; ms: number }
  | { type: 'cron'; expression: string; timezone?: string }
  | { type: 'once'; fireAt: number };

/** Phase 2: Context dimension — session × materialization */
export interface ContextSpec {
  session: 'new-thread' | 'same-thread';
  materialization: 'light' | 'full';
}

/** Run ledger outcome */
export type RunOutcome =
  | 'SKIP_NO_SIGNAL'
  | 'SKIP_DISABLED'
  | 'SKIP_OVERLAP'
  | 'SKIP_GLOBAL_PAUSE'
  | 'SKIP_TASK_OVERRIDE'
  | 'SKIP_SELF_ECHO'
  | 'SKIP_MISSED_WINDOW'
  | 'RUN_DELIVERED'
  | 'RUN_FAILED';

/** Actor capability namespace (Phase 1b) — NOT roster identity roles */
export type ActorRole = 'memory-curator' | 'repo-watcher' | 'health-monitor';

/** Cost tier hint for actor resolution */
export type CostTier = 'cheap' | 'deep';

/** Actor dimension (Phase 1b) — declares what kind of cat a task needs */
export interface ActorSpec {
  role: ActorRole;
  costTier: CostTier;
}

/** Phase 2.5: Display contract — task declares its own display metadata (KD-8) */
export type DisplayCategory = 'pr' | 'repo' | 'thread' | 'system' | 'external' | 'issue';

/** Phase 2.5: Subject kind for subjectPreview computation (KD-9) */
export type SubjectKind = 'pr' | 'repo' | 'thread' | 'external' | 'none' | 'issue';

/** Phase 2.5: Static display metadata declared by each task (AC-E1) */
export interface TaskDisplayMeta {
  label: string;
  category: DisplayCategory;
  description?: string;
  subjectKind?: SubjectKind;
}

/** Phase 4: options for delivering a message to a thread */
export interface PrivateDeliverOpts {
  threadId: string;
  userId: string;
  targetCatId: string;
  /** The exact input the target receives; never projected into the thread. */
  content: string;
  idempotencyKey: string;
  priority?: 'urgent' | 'normal';
  sourceCategory?: 'ci' | 'review' | 'conflict' | 'scheduled' | 'a2a' | 'issue';
  ownerAuthProvenance?: import('../../domains/cats/services/owner-auth-provenance.js').OwnerAuthProvenance;
  toolExecutionPolicy?: import('../../domains/cats/services/types.js').ToolExecutionPolicy;
}

export interface DeliverOpts {
  threadId: string;
  content: string;
  userId: string;
  /** Stable producer identity for retrying one exact persisted scheduler item. */
  idempotencyKey?: string;
  extra?: SchedulerMessageExtra;
  /** Queued sources remain off the timeline until Queue admission marks them delivered. */
  deliveryStatus?: 'queued';
  /**
   * RFC §5.1/§5.2: when a scheduled input needs a member to act, it names that member here and the
   * delivery becomes ONE atomic Message + Queue admission — never an append followed by a bind.
   */
  targetCatId?: string;
  /**
   * RFC §5.1/§5.4 `private_input`: the exact payload the target receives when it differs from what
   * the thread should show. The public `content` stays a History-only message; this never is.
   */
  privateContent?: string;
  priority?: 'urgent' | 'normal';
  suggestedSkill?: string;
  sourceCategory?: 'ci' | 'review' | 'conflict' | 'scheduled' | 'a2a' | 'issue';
  ownerAuthProvenance?: import('../../domains/cats/services/owner-auth-provenance.js').OwnerAuthProvenance;
  toolExecutionPolicy?: import('../../domains/cats/services/types.js').ToolExecutionPolicy;
  /** Optional canonical source identity for scheduler-backed continuation producers. */
  source?: ConnectorSource;
}

/** Phase 4: result of fetching web content */
export interface FetchResult {
  text: string;
  title: string;
  url: string;
  method: 'server-fetch' | 'browser';
  truncated: boolean;
}

/** Minimal trigger policy for scheduled invocations */
export interface ScheduleTriggerPolicy {
  readonly priority?: 'urgent' | 'normal';
  readonly reason?: string;
  readonly sourceCategory?: string;
  readonly suggestedSkill?: string;
  readonly ownerAuthProvenance?: OwnerAuthProvenance;
}

export interface ScheduleLifecycleNotice {
  threadId: string;
  userId: string;
  toast: SchedulerToastPayload;
}

export type ScheduleLifecycleNotifier = (notice: ScheduleLifecycleNotice) => void;

/** Phase 1b+2: context passed to execute — carries actor resolution + context spec */
export interface ExecuteContext {
  /** One scheduled occurrence, stable for every delivery/retry within this execution. */
  occurrenceId: string;
  /** Aborted when this work item's scheduler timeout fires. */
  signal: AbortSignal;
  /** Cat resolved by ActorResolver, or null if no actor spec / no match */
  assignedCatId: string | null;
  /** Phase 2: session × materialization context, if task declares one */
  context?: ContextSpec;
  /** Sleep/wake and wall-clock timing metadata for this scheduled fire. */
  schedule?: ScheduleRunTiming;
  /** Phase 4: deliver message to a thread */
  deliver?: (opts: DeliverOpts) => Promise<string>;
  /**
   * RFC §5.1/§5.4 `private_input`: admit a target-only payload when the public notice already
   * exists (or must not exist at all). Same Queue, same drain, no second History member.
   */
  deliverPrivate?: (opts: PrivateDeliverOpts) => Promise<void>;
  /** Cancel a scheduler-owned queued message that failed before Queue admission. */
  cancelQueuedDelivery?: (messageId: string) => Promise<boolean>;
  /** Phase 4: fetch web content with browser-automation routing */
  fetchContent?: (url: string) => Promise<FetchResult>;
  /** Phase 4b: invoke a cat to handle a scheduled task (fire-and-forget) */
  /** F233 PR3: optional ball-custody event sink for scheduler-originated events. */
  ballCustody?: IBallCustodyIngest;
  /** F167: hand a due managed-command fallback to its durable recovery receipt. */
  managedCommandWakeRecovery?: (taskId: string) => Promise<'missing' | 'pending' | 'recovered'>;
}

/**
 * F167 Phase M: pre-fire defer policy (scheduler-generic mechanism).
 * When the target thread is busy at fire time, the scheduler defers the once-task
 * fire (re-arm with a fresh fireAt) instead of executing — avoiding stale-wake
 * "history replay" while the cat is mid-work. hold_ball activates this; the busy
 * signal is the scheduler's own mechanical occupancy check (NOT structured-callback
 * subject binding — KD-27 safe).
 */
export interface FirePolicy {
  deferWhileThreadBusy: boolean;
  /** thread whose busy state gates the fire (hold_ball: the wake's delivery thread) */
  threadId: string;
  /** ms to wait before re-checking busy state before the next fire attempt (default 30_000) */
  deferIntervalMs?: number;
  /** max consecutive defers before force-firing (avoid infinite defer; default 10) */
  maxDefers?: number;
}

/**
 * Phase 1a TaskSpec — six dimensions minus Context (Phase 2).
 * Gate returns workItems[] for per-subject execute + ledger.
 * Lease is task-level in Phase 1a; subject-level lease deferred to Phase 1b.
 */
export interface TaskSpec_P1<Signal = unknown> {
  id: string;
  profile: TaskProfile;
  trigger: TriggerSpec;
  /** Code-owned opt-in for dynamic intervals that keep their deadline across process restarts. */
  persistIntervalCadence?: true;
  /** F167 Phase M: optional pre-fire defer policy (busy thread → re-arm instead of fire) */
  firePolicy?: FirePolicy;
  /** Code-owned recovery policy; never accepted from public dynamic-task params. */
  onceLifecycle?: {
    recoverMissed: boolean;
    retire: () => void;
    retryUntil: number;
    /** Original planned fireAt retained across defer/restart for truthful lateness. */
    scheduledAt?: number;
  };
  admission: {
    /** Whole gate budget, including upstream collection. Defaults to 30 seconds. */
    timeoutMs?: number;
    /**
     * Whether thread activity can admit work. Only code-owned gates proven
     * independent of thread messages should set false; omitted retains the
     * legacy self-echo guard for existing tasks and Pack executors.
     */
    dependsOnThreadActivity?: boolean;
    gate: (ctx: GateCtx) => Promise<GateResult<Signal>>;
  };
  run: {
    overlap: 'skip';
    timeoutMs: number;
    execute: (signal: Signal, subjectKey: string, ctx: ExecuteContext) => Promise<void>;
  };
  state: {
    runLedger: 'sqlite';
  };
  outcome: {
    whenNoSignal: 'drop' | 'record';
  };
  enabled: () => boolean;
  /** Phase 1b: actor resolution — which cat capability this task needs */
  actor?: ActorSpec;
  /** Code-owned execution eligibility, checked before actor ranking; never a public actor override. */
  actorEligibility?: (catId: string) => boolean;
  /** Phase 2: context dimension — session × materialization */
  context?: ContextSpec;
  /** Phase 2.5: display metadata — label, category, description, subjectKind (AC-E1) */
  display?: TaskDisplayMeta;
}

/** Run ledger stats summary */
export interface RunStats {
  total: number;
  delivered: number;
  failed: number;
  skipped: number;
}

/** Phase 3A: task source — builtin (code-registered) vs dynamic (user-registered) */
export type TaskSource = 'builtin' | 'dynamic';

export type TriggerKind = 'interval' | 'cron' | 'once' | 'manual';

export type CronMisfirePolicy = 'merge_late_one';

export interface ScheduleRunTiming {
  triggerKind: TriggerKind;
  scheduledAt: string | null;
  firedAt: string;
  latenessMs: number;
  missedSlots: number;
  late: boolean;
  misfirePolicy?: CronMisfirePolicy;
}

/** Schedule panel task summary (API response shape) */
export interface ScheduleTaskSummary {
  id: string;
  profile: TaskProfile;
  trigger: TriggerSpec;
  enabled: boolean;
  /** Phase 3B (AC-D1): effective enabled state considering global pause + task overrides */
  effectiveEnabled: boolean;
  actor?: ActorSpec;
  context?: ContextSpec;
  lastRun: RunLedgerRow | null;
  runStats: RunStats;
  /** Phase 2.5: display metadata from TaskSpec (AC-E2) */
  display?: TaskDisplayMeta;
  /** Phase 2.5: human-readable subject preview, computed by backend (AC-E2) */
  subjectPreview: string | null;
  /** Phase 3A: builtin vs dynamic task (AC-G4) */
  source: TaskSource;
  /** Phase 3A: dynamic_task_defs.id for CRUD (only for dynamic tasks) */
  dynamicTaskId?: string;
  /** Delivery thread for thread-scoped dynamic tasks. */
  deliveryThreadId?: string | null;
  /** Whether the task is currently registered in TaskRunnerV2 runtime memory. */
  registered: boolean;
}

/** Run ledger row */
export interface RunLedgerRow {
  task_id: string;
  subject_key: string;
  outcome: RunOutcome;
  signal_summary: string | null;
  duration_ms: number;
  started_at: string;
  /** Phase 1b: which cat was assigned to handle this run */
  assigned_cat_id: string | null;
  /** Phase 3A: human-readable failure reason (AC-F3) */
  error_summary: string | null;
  scheduled_at?: string | null;
  fired_at?: string | null;
  lateness_ms?: number | null;
  missed_slots?: number | null;
  trigger_kind?: TriggerKind | null;
  misfire_policy?: CronMisfirePolicy | null;
}
