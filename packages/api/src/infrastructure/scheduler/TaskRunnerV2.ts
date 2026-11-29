import type { IBallCustodyIngest } from '../../domains/ball-custody/BallCustodyIngest.js';
import { type RecoveryLoop, startRecoveryLoop } from '../recovery/recovery-loop.js';
import { holdStaleWakeSuppressedTotal } from '../telemetry/instruments.js';
import { computeNextCronSlot, countAdditionalDueCronSlots } from './cron-utils.js';
import type { DynamicTaskDef, DynamicTaskStore } from './DynamicTaskStore.js';
import { executeTaskPipeline } from './execute-pipeline.js';
import { emitHoldExpiredAfterSatisfied } from './hold-lifecycle-telemetry.js';
import type { RunLedger } from './RunLedger.js';
import { notifyTaskFailed, notifyTaskSucceeded, SCHEDULER_TOAST_DURATION_MS } from './schedule-notify.js';
import type { TaskTemplate } from './templates/types.js';
import { classifyTimerHoldRecovery, persistTimerHoldDisposition } from './timer-hold-recovery.js';
import type {
  ActorRole,
  CostTier,
  DeliverOpts,
  FetchResult,
  RunLedgerRow,
  ScheduleLifecycleNotifier,
  ScheduleRunTiming,
  ScheduleTaskSummary,
  SubjectKind,
  TaskSource,
  TaskSpec_P1,
} from './types.js';

export interface TaskRunnerV2Options {
  logger: { info: (msg: string) => void; error: (msg: string, err?: unknown) => void };
  ledger: RunLedger;
  /** Phase 1b: optional actor resolver — maps role + costTier to catId */
  actorResolver?: (role: ActorRole, costTier: CostTier, isEligible?: (catId: string) => boolean) => string | null;
  /** Phase 3B (AC-D1): governance store for global pause + task overrides */
  globalControlStore?: import('./GlobalControlStore.js').GlobalControlStore;
  /** Phase 3B (AC-D2): emission store for self-echo suppression */
  emissionStore?: import('./EmissionStore.js').EmissionStore;
  /** Phase 4 (AC-H1): deliver message to a thread */
  deliver?: (opts: DeliverOpts) => Promise<string>;
  /** RFC §5.4 private_input: admit a target-only payload without a second History member. */
  deliverPrivate?: (opts: import('./types.js').PrivateDeliverOpts) => Promise<void>;
  /** Cancel a scheduler-owned queued message that failed before Queue admission. */
  cancelQueuedDelivery?: (messageId: string) => Promise<boolean>;
  /** Phase 4 (AC-H2): fetch web content with browser-automation routing */
  fetchContent?: (url: string, signal?: AbortSignal) => Promise<FetchResult>;
  /** Phase 4b: invoke a cat to handle a scheduled task (fire-and-forget) */
  /** F233 PR3: optional ball-custody event sink for scheduler-originated events. */
  ballCustody?: IBallCustodyIngest;
  /** Ephemeral lifecycle notifications (toast-only, not persisted in thread history) */
  notifyLifecycle?: ScheduleLifecycleNotifier;
  /** #415: dynamic task store — needed for once-trigger auto-retirement */
  dynamicTaskStore?: DynamicTaskStore;
  /**
   * F167 Phase M: busy checker for pre-fire defer. When a task with
   * firePolicy.deferWhileThreadBusy fires while its thread is busy, the scheduler
   * re-arms instead of executing. Mechanical occupancy only — NOT structured
   * callback subject binding (KD-27 safe). Late-bind via setBusyChecker() when the
   * invocationTracker/queueProcessor are constructed after the runner.
   */
  isThreadBusy?: (threadId: string) => boolean;
  /** Testable backoff for retrying an active hold whose once pipeline failed before durable settlement. */
  retryableHoldFailureDelayMs?: number;
}

/** Phase 2.5: Compute human-readable subject preview from subjectKind + lastRun (AC-E2) */
export function computeSubjectPreview(
  subjectKind: SubjectKind | undefined,
  lastRun: RunLedgerRow | null,
): string | null {
  if (!lastRun || !subjectKind || subjectKind === 'none') return null;
  const key = lastRun.subject_key;
  // Strict prefix matching: unrecognized keys (e.g. task.id from SKIP_NO_SIGNAL) → null
  switch (subjectKind) {
    case 'pr': {
      // #320: unified subject key uses `pr:owner/repo#N` format
      if (key.startsWith('pr:')) return key.slice(3);
      if (key.startsWith('pr-')) return key.slice(3);
      return null;
    }
    case 'thread': {
      if (key.startsWith('thread-')) return formatThreadPreview(key.slice(7));
      if (key.startsWith('thread:')) return formatThreadPreview(key.slice(7));
      return null;
    }
    case 'repo': {
      // F141 real format: "repo-owner/repo#pr-42" or "repo:owner/name"
      if (key.startsWith('repo-')) return key.slice(5);
      if (key.startsWith('repo:')) return key.slice(5);
      return null;
    }
    case 'issue': {
      // F202 Phase 2D: issue tracking uses `issue:owner/repo#N` format
      if (key.startsWith('issue:')) return key.slice(6);
      return null;
    }
    case 'external': {
      return key;
    }
    default:
      return null;
  }
}

function formatThreadPreview(id: string): string {
  return id ? `Thread ${id.slice(0, 8)}…` : 'Thread';
}

function isHoldBallReminderDef(def: DynamicTaskDef): boolean {
  return def.id.startsWith('hold-ball-') && def.templateId === 'reminder' && def.createdBy.startsWith('hold-ball:');
}

function readHoldBallCatId(def: DynamicTaskDef): string | null {
  const catId = def.createdBy.slice('hold-ball:'.length);
  return catId.length > 0 ? catId : null;
}

function readHoldLifecycleStatus(def: DynamicTaskDef): string | null {
  const lifecycle = def.params.holdLifecycle;
  if (typeof lifecycle !== 'object' || lifecycle === null || Array.isArray(lifecycle)) return null;
  const status = (lifecycle as Record<string, unknown>).status;
  return typeof status === 'string' ? status : null;
}

function isSuppressedHoldWakeDef(def: DynamicTaskDef): boolean {
  if (!isHoldBallReminderDef(def)) return false;
  if (!def.enabled) return true;
  const status = readHoldLifecycleStatus(def);
  return status !== null && status !== 'active';
}

function isRetiredHoldStillEnabled(def: DynamicTaskDef): boolean {
  return isHoldBallReminderDef(def) && def.enabled && readHoldLifecycleStatus(def) === 'retired_by_event';
}

function readManagedCommandWakeState(def: DynamicTaskDef): string | null {
  if (!isHoldBallReminderDef(def)) return null;
  const lifecycle = def.params.holdLifecycle;
  if (typeof lifecycle !== 'object' || lifecycle === null || Array.isArray(lifecycle)) return null;
  const record = lifecycle as Record<string, unknown>;
  if (record.mode !== 'wake_when') return null;
  const command = record.managedCommand;
  if (typeof command !== 'object' || command === null || Array.isArray(command)) return null;
  const state = (command as Record<string, unknown>).state;
  return typeof state === 'string' ? state : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTaskSpec = TaskSpec_P1<any>;

export type OnceCancellationReservationResult =
  | { outcome: 'reserved'; token: number }
  | { outcome: 'execution_started' | 'cancellation_pending' | 'not_found' };

export type TaskExecutionAdmissionOutcome = 'executed' | 'cancellation_pending';

export class TaskRunnerV2 {
  private tasks: AnyTaskSpec[] = [];
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private running = new Map<string, boolean>();
  private tickCounts = new Map<string, number>();
  private lastRunAt = new Map<string, number | null>();
  /**
   * F167 verdict 2026-05-29 (vhp_eval_a2a_2026_05_29T03_11_28Z_double_cron_fire):
   * epoch-ms of the most recent cron slot already fired per task. Used by
   * scheduleCronTick() to skip past slots whose tick was already triggered —
   * prevents the boundary race where setTimeout drift fires the same cron slot
   * twice via the `.finally` reschedule path.
   */
  private cronSlotFired = new Map<string, number>();
  private cronNextSlots = new Map<string, number>();
  private cronWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  /** Dynamic registration identity and, for persistent intervals, its activation time. */
  private dynamicTasks = new Map<string, { defId: string; intervalActivatedAt?: number }>();
  /** True after start() has been called — used to auto-schedule late-registered tasks */
  private started = false;
  private logger: TaskRunnerV2Options['logger'];
  private ledger: RunLedger;
  private actorResolver: TaskRunnerV2Options['actorResolver'];
  private globalControlStore: TaskRunnerV2Options['globalControlStore'];
  private emissionStore: TaskRunnerV2Options['emissionStore'];
  private deliver: TaskRunnerV2Options['deliver'];
  private deliverPrivate: TaskRunnerV2Options['deliverPrivate'];
  private cancelQueuedDelivery: TaskRunnerV2Options['cancelQueuedDelivery'];
  private fetchContent: TaskRunnerV2Options['fetchContent'];
  private ballCustody: TaskRunnerV2Options['ballCustody'];
  private notifyLifecycle: TaskRunnerV2Options['notifyLifecycle'];
  private dynamicTaskStore: TaskRunnerV2Options['dynamicTaskStore'];
  /** F167 Phase M: busy checker for pre-fire defer (queueProcessor.isThreadBusy() || invocationTracker.has()) */
  private isThreadBusy: TaskRunnerV2Options['isThreadBusy'];
  private managedCommandWakeRecovery?: (taskId: string) => Promise<'missing' | 'pending' | 'recovered'>;
  private readonly retryableHoldFailureDelayMs: number;
  /** F167 Phase M: per-task consecutive defer counter (reset on fire) */
  private deferCounts = new Map<string, number>();
  /**
   * F280: linearization fence between a due one-shot and durable user cancellation.
   * A reservation is transient runtime state, not terminal truth; the durable event
   * still commits before unregister removes the execution projection.
   */
  private onceCancellationReservations = new Map<string, number>();
  private onceCancellationDeferredTicks = new Set<string>();
  private nextOnceCancellationToken = 1;

  constructor(opts: TaskRunnerV2Options) {
    this.logger = opts.logger;
    this.ledger = opts.ledger;
    this.actorResolver = opts.actorResolver;
    this.globalControlStore = opts.globalControlStore;
    this.emissionStore = opts.emissionStore;
    this.deliver = opts.deliver;
    this.deliverPrivate = opts.deliverPrivate;
    this.cancelQueuedDelivery = opts.cancelQueuedDelivery;
    this.fetchContent = opts.fetchContent;
    this.ballCustody = opts.ballCustody;
    this.notifyLifecycle = opts.notifyLifecycle;
    this.dynamicTaskStore = opts.dynamicTaskStore;
    this.isThreadBusy = opts.isThreadBusy;
    this.retryableHoldFailureDelayMs = opts.retryableHoldFailureDelayMs ?? 30_000;
  }

  /** F167 Phase M: late-bind busy checker (invocationTracker/queueProcessor built after runner in boot) */
  setBusyChecker(fn: (threadId: string) => boolean): void {
    this.isThreadBusy = fn;
  }

  /** #415: Late-bind dynamicTaskStore (constructed after TaskRunnerV2 in boot sequence) */
  setDynamicTaskStore(store: DynamicTaskStore): void {
    this.dynamicTaskStore = store;
  }

  setManagedCommandWakeRecovery(recovery: (taskId: string) => Promise<'missing' | 'pending' | 'recovered'>): void {
    this.managedCommandWakeRecovery = recovery;
  }

  register(task: AnyTaskSpec): void {
    if (this.tasks.some((t) => t.id === task.id)) {
      throw new Error(`TaskRunnerV2: duplicate task id "${task.id}"`);
    }
    this.tasks.push(task);
  }

  /** Phase 3A: register a dynamic task and track its def ID */
  registerDynamic(task: AnyTaskSpec, dynamicDefId: string, store = this.dynamicTaskStore): void {
    this.configureTimerHoldRecovery(task, dynamicDefId);
    const intervalActivatedAt =
      task.trigger.type === 'interval' && task.persistIntervalCadence
        ? (store?.getIntervalActivationAt(dynamicDefId) ?? Date.now())
        : undefined;
    this.register(task);
    this.dynamicTasks.set(task.id, { defId: dynamicDefId, intervalActivatedAt });
    // If runner is already started, schedule timer immediately — but defer first tick
    // so that user-registered tasks don't fire at t=0 (bug: "注册上就出触发了")
    if (this.started) {
      this.scheduleTask(task, /* deferFirstTick */ true);
    }
  }

  /** Refresh parameters without retiring the task's timers or in-flight execution. */
  refreshDynamic(task: AnyTaskSpec, dynamicDefId: string): void {
    const index = this.tasks.findIndex((candidate) => candidate.id === task.id);
    if (index < 0) {
      this.registerDynamic(task, dynamicDefId);
      return;
    }
    const previous = this.tasks[index];
    if (
      this.dynamicTasks.get(task.id)?.defId !== dynamicDefId ||
      previous?.trigger.type === 'once' ||
      JSON.stringify(previous?.trigger) !== JSON.stringify(task.trigger)
    ) {
      throw new Error('Dynamic parameter refresh cannot change task ownership or trigger');
    }
    this.tasks[index] = task;
  }

  /**
   * F202 Phase 2: Register a builtin task that may arrive after start() (e.g., plugin schedule activation).
   * Unlike registerDynamic, this does NOT mark the task in dynamicTasks, so it reports
   * as source: 'builtin' and won't be targeted by SchedulePanel's dynamic PATCH/DELETE.
   */
  registerPostStart(task: AnyTaskSpec): void {
    this.register(task);
    if (this.started) {
      this.scheduleTask(task, /* deferFirstTick */ true);
    }
  }

  /** Phase 3A: unregister a task by spec ID (stops timer if running) */
  unregister(taskId: string): boolean {
    const idx = this.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return false;
    this.tasks.splice(idx, 1);
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
    this.running.delete(taskId);
    this.tickCounts.delete(taskId);
    this.lastRunAt.delete(taskId);
    this.cronSlotFired.delete(taskId);
    this.cronNextSlots.delete(taskId);
    this.dynamicTasks.delete(taskId);
    this.onceCancellationReservations.delete(taskId);
    this.onceCancellationDeferredTicks.delete(taskId);
    return true;
  }

  /**
   * Reserve a once-task for durable cancellation before the commit starts.
   * JavaScript runs the timer guard and the `running=true` transition in one
   * synchronous turn, so exactly one side can win this reservation boundary.
   */
  reserveOnceCancellation(taskId: string): OnceCancellationReservationResult {
    const task = this.tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.trigger.type !== 'once') return { outcome: 'not_found' };
    if (this.running.get(taskId)) return { outcome: 'execution_started' };
    if (this.onceCancellationReservations.has(taskId)) return { outcome: 'cancellation_pending' };
    const token = this.nextOnceCancellationToken++;
    this.onceCancellationReservations.set(taskId, token);
    return { outcome: 'reserved', token };
  }

  /** Release a failed persistence attempt and re-arm a timer that became due while fenced. */
  releaseOnceCancellation(taskId: string, token: number): boolean {
    if (this.onceCancellationReservations.get(taskId) !== token) return false;
    this.onceCancellationReservations.delete(taskId);
    if (!this.onceCancellationDeferredTicks.delete(taskId)) return true;
    const task = this.tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.trigger.type !== 'once' || !this.started) return true;
    const timer = this.timers.get(taskId);
    if (timer) clearTimeout(timer);
    this.timers.delete(taskId);
    this.scheduleOnceTick(task);
    return true;
  }

  private deferOnceTickForCancellation(taskId: string): boolean {
    if (!this.onceCancellationReservations.has(taskId)) return false;
    this.onceCancellationDeferredTicks.add(taskId);
    this.logger.info(`[scheduler] ${taskId}: due one-shot held behind F280 cancellation reservation`);
    return true;
  }

  private suppressRetiredHoldWake(task: AnyTaskSpec): boolean {
    const taskId = task.id;
    if (taskId.startsWith('hold-ball-') && this.dynamicTaskStore && !this.dynamicTaskStore.getById(taskId)) {
      this.unregister(taskId);
      holdStaleWakeSuppressedTotal.add(1);
      this.logger.info(`[scheduler] ${taskId}: suppressed missing hold wake before execution`);
      return true;
    }
    const def = this.getSuppressedHoldWakeDef(taskId);
    // Enforce the absolute deadline at every wake attempt. Legacy/unknown
    // online shapes retain their existing compatibility boundary below.
    if (!def) {
      const store = this.dynamicTaskStore;
      if (!store) return false;
      const current = store.getById(taskId);
      if (!current || current.trigger.type !== 'once') return false;
      const recovery = classifyTimerHoldRecovery(current, store.getPrivateOwnerAuthProvenance(current.id), Date.now());
      // A verified timer can expire during admission, before onceLifecycle is configured.
      if (
        !task.onceLifecycle &&
        recovery.kind !== 'expired' &&
        !(recovery.kind === 'invalid' && recovery.reason === 'sla_not_after_wake')
      ) {
        return false;
      }
      if (recovery.kind === 'recover' || recovery.kind === 'not_timer_hold') return false;
      if (recovery.kind === 'expired' || recovery.kind === 'invalid') {
        const retired = persistTimerHoldDisposition(store, current, {
          status: recovery.kind === 'expired' ? 'retired_expired' : 'retired_invalid',
          at: Date.now(),
          reason: recovery.kind === 'expired' ? 'sla_elapsed' : recovery.reason,
        });
        this.unregister(taskId);
        holdStaleWakeSuppressedTotal.add(1);
        this.logger.info(`[scheduler] ${taskId}: suppressed invalid timer hold before execution`);
        if (retired) {
          const content =
            recovery.kind === 'expired'
              ? '等待已结束：唤醒已超过等待截止时间，未执行后续任务。原任务未完成，请重新评估后安排跟进。'
              : '等待已结束：唤醒计划无法在等待截止时间前执行，未执行后续任务。原任务未完成，请重新评估后安排跟进。';
          notifyTaskFailed(this.notifyLifecycle, current, content);
          if (current.deliveryThreadId && this.deliver) {
            void this.deliver({
              threadId: current.deliveryThreadId,
              userId: (current.params.triggerUserId as string) || 'default-user',
              content,
              idempotencyKey: `hold-ball-${recovery.kind}:${taskId}`,
              source: {
                connector: 'hold-ball',
                label: '持球状态',
                icon: '🏓',
                meta: {
                  managedHold: true,
                  phase: 'status',
                  cancelable: false,
                  taskId,
                  threadId: current.deliveryThreadId,
                  catId: readHoldBallCatId(current),
                },
              },
            }).catch((err) => this.logger.error(`[scheduler] ${taskId}: failed to persist retired hold status`, err));
          }
        }
        return true;
      }
      return false;
    }
    this.unregister(taskId);
    holdStaleWakeSuppressedTotal.add(1);
    if (isRetiredHoldStillEnabled(def)) emitHoldExpiredAfterSatisfied(def);
    this.logger.info(`[scheduler] ${taskId}: suppressed retired hold wake before execution`);
    return true;
  }

  /** Phase 3A: hydrate dynamic tasks from persistent store (AC-G3) */
  hydrateDynamic(store: DynamicTaskStore, templateGetter: { get: (id: string) => TaskTemplate | null }): number {
    const defs = store.getEnabled();
    let loaded = 0;
    for (const def of defs) {
      const managedCommandState = readManagedCommandWakeState(def);
      if (managedCommandState && managedCommandState !== 'command_running') continue;
      const template = templateGetter.get(def.templateId);
      if (!template) {
        if (
          def.trigger.type === 'once' &&
          def.trigger.fireAt < Date.now() &&
          !managedCommandState &&
          !store.getPrivateExecutionReturn(def.id)
        ) {
          this.handleMissedOnceTask(def, store);
          continue;
        }
        this.logger.error(`[scheduler] hydrate: unknown template "${def.templateId}" for def ${def.id}`);
        continue;
      }
      const spec = template.createSpec(def.id, {
        trigger: def.trigger,
        params: def.params,
        ...(def.entrustedWorkReevaluation ? { entrustedWorkReevaluation: def.entrustedWorkReevaluation } : {}),
        deliveryThreadId: def.deliveryThreadId,
        ...store.getPrivateOwnerAuthorization(def.id),
      });
      if (def.trigger.type === 'once' && def.trigger.fireAt < Date.now()) {
        this.configureTimerHoldRecovery(spec, def.id, store, true);
      }
      // Ordinary once tasks still expire; durable owner returns explicitly recover.
      if (
        def.trigger.type === 'once' &&
        def.trigger.fireAt < Date.now() &&
        !managedCommandState &&
        !spec.onceLifecycle?.recoverMissed
      ) {
        this.handleMissedOnceTask(def, store);
        continue;
      }
      // Override display with persisted display
      spec.display = def.display;
      try {
        this.registerDynamic(spec, def.id, store);
        loaded++;
      } catch {
        // Duplicate — skip
      }
    }
    return loaded;
  }

  start(): void {
    this.started = true;
    for (const task of this.tasks) {
      this.scheduleTask(task);
    }
    this.ensureCronWatchdog();
  }

  private ensureCronWatchdog(): void {
    if (this.cronWatchdogTimer) return;
    const timer = setInterval(() => {
      this.checkCronMisfires().catch((err) => {
        this.logger.error('[scheduler] cron watchdog failed', err);
      });
    }, TaskRunnerV2.CRON_WATCHDOG_INTERVAL_MS);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.cronWatchdogTimer = timer;
  }

  /**
   * Watchdog path for host sleep/wake and dropped timer callbacks. It scans the
   * wall-clock cron grid and fires at most one compensating run for each due
   * task. Public for test harnesses; production calls it from the watchdog timer.
   */
  async checkCronMisfires(now = Date.now()): Promise<void> {
    const due: Promise<void>[] = [];
    for (const task of this.tasks) {
      if (task.trigger.type !== 'cron') continue;
      const nextSlotMs = this.cronNextSlots.get(task.id);
      if (nextSlotMs === undefined || nextSlotMs > now) continue;
      const lastFired = this.cronSlotFired.get(task.id);
      if (lastFired !== undefined && nextSlotMs <= lastFired) continue;
      due.push(this.fireCronSlot(task, nextSlotMs));
    }
    await Promise.all(due);
  }

  /**
   * Initialize tracking state and set up timer for a single task.
   * @param deferFirstTick - when true, skip the immediate first tick (for live-registered dynamic tasks)
   */
  private scheduleTask(task: AnyTaskSpec, deferFirstTick = false): void {
    if (this.timers.has(task.id)) return;
    this.running.set(task.id, false);
    this.tickCounts.set(task.id, 0);
    this.lastRunAt.set(task.id, null);

    if (task.trigger.type === 'cron') {
      this.scheduleCronTick(task);
    } else if (task.trigger.type === 'once') {
      this.scheduleOnceTick(task);
    } else {
      this.scheduleIntervalTask(task, task.trigger.ms, deferFirstTick);
    }
  }

  private scheduleIntervalTask(task: AnyTaskSpec, period: number, deferFirstTick: boolean): void {
    const activatedAt = this.dynamicTasks.get(task.id)?.intervalActivatedAt;
    if (activatedAt !== undefined) {
      const intervalMs = Math.trunc(period);
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
        this.logger.error(`[scheduler] ${task.id}: interval must be a positive number of milliseconds`);
        return;
      }
      const lastAttemptAt = this.ledger.latestIntervalAttemptAt(task.id);
      const dueAt = Math.max(activatedAt, lastAttemptAt ?? activatedAt) + intervalMs;
      this.scheduleIntervalTick(task.id, intervalMs, dueAt);
      this.logger.info(
        `[scheduler] ${task.id}: registered (profile=${task.profile}, interval=${intervalMs}ms, next in ${Math.max(0, dueAt - Date.now())}ms)`,
      );
      return;
    }
    const runTick = () => {
      // Guard: skip if task was unregistered before tick fires (防幽灵执行)
      if (!this.timers.has(task.id)) return;
      const current = this.tasks.find((candidate) => candidate.id === task.id);
      if (!current) return;
      this.executePipeline(current).catch((err) => {
        this.logger.error(`[scheduler] ${task.id}: pipeline error`, err);
      });
    };
    if (!deferFirstTick) {
      // Boot: fire first tick immediately for pollers that need to check pending work
      setTimeout(runTick, 0);
    }
    const timer = setInterval(runTick, period);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.timers.set(task.id, timer);
    this.logger.info(`[scheduler] ${task.id}: registered (profile=${task.profile}, interval=${period}ms)`);
  }

  private scheduleIntervalTick(taskId: string, intervalMs: number, dueAt: number): void {
    const delay = Math.max(1, Math.min(TaskRunnerV2.MAX_TIMER_DELAY, dueAt - Date.now()));
    const timer = setTimeout(() => {
      if (this.timers.get(taskId) !== timer) return;
      const firedAt = Date.now();
      if (firedAt < dueAt) {
        this.scheduleIntervalTick(taskId, intervalMs, dueAt);
        return;
      }
      const current = this.tasks.find((task) => task.id === taskId);
      if (!current) return;

      // Coalesce missed periods into one attempt. Keep the original due time as
      // the occurrence identity so an unrecorded delivery can replay that slot.
      const latenessMs = firedAt - dueAt;
      const missedSlots = Math.floor(latenessMs / intervalMs);
      this.scheduleIntervalTick(taskId, intervalMs, firedAt + intervalMs);
      this.executePipeline(current, false, {
        triggerKind: 'interval',
        scheduledAt: new Date(dueAt).toISOString(),
        firedAt: new Date(firedAt).toISOString(),
        latenessMs,
        missedSlots,
        late: missedSlots > 0 || latenessMs >= TaskRunnerV2.LATE_THRESHOLD_MS,
        misfirePolicy: 'merge_late_one',
      }).catch((err) => {
        this.logger.error(`[scheduler] ${taskId}: pipeline error`, err);
      });
    }, delay);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.timers.set(taskId, timer);
  }

  /** Schedule next cron tick via setTimeout chain */
  private scheduleCronTick(task: AnyTaskSpec): void {
    if (!this.started) return;
    if (task.trigger.type !== 'cron') return;
    // F167 fix (boundary-race guard): compute the next slot strictly after the
    // last slot we already fired. Without this, when setTimeout drifts a few
    // ms before its target cron time and executePipeline returns quickly, the
    // `.finally` reschedule below can recompute the same slot (Date.now() is
    // still before it) and fire it a second time. Marking the slot as fired
    // synchronously inside the setTimeout callback below closes the race.
    const lastFired = this.cronSlotFired.get(task.id);
    let nextSlotMs: number;
    try {
      nextSlotMs = computeNextCronSlot(task.trigger.expression, task.trigger.timezone, Date.now(), lastFired);
    } catch (err) {
      this.logger.error(`[scheduler] ${task.id}: cron expression invalid`, err);
      return;
    }
    const ms = Math.max(1, nextSlotMs - Date.now());
    this.cronNextSlots.set(task.id, nextSlotMs);
    const existingTimer = this.timers.get(task.id);
    if (existingTimer) clearTimeout(existingTimer);
    // #605: chunk long delays to avoid Node setTimeout 32-bit overflow
    if (ms > TaskRunnerV2.MAX_TIMER_DELAY) {
      const timer = setTimeout(() => {
        if (this.timers.has(task.id)) this.scheduleCronTick(task);
      }, TaskRunnerV2.MAX_TIMER_DELAY);
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
      this.timers.set(task.id, timer);
      this.logger.info(
        `[scheduler] ${task.id}: cron delay ${ms}ms exceeds safe limit, chunking (next check in ${TaskRunnerV2.MAX_TIMER_DELAY}ms)`,
      );
      return;
    }
    const timer = setTimeout(() => {
      this.fireCronSlot(task, nextSlotMs).catch((err) => {
        this.logger.error(`[scheduler] ${task.id}: pipeline error`, err);
      });
    }, ms);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.timers.set(task.id, timer);
    this.logger.info(
      `[scheduler] ${task.id}: registered (profile=${task.profile}, cron="${task.trigger.expression}", next in ${ms}ms)`,
    );
  }

  private async fireCronSlot(task: AnyTaskSpec, scheduledSlotMs: number): Promise<void> {
    const current = this.tasks.find((candidate) => candidate.id === task.id);
    if (!current) return;
    task = current;
    if (task.trigger.type !== 'cron') return;
    if (!this.tasks.some((t) => t.id === task.id)) return;
    const lastFired = this.cronSlotFired.get(task.id);
    if (lastFired !== undefined && scheduledSlotMs <= lastFired) {
      this.scheduleCronTick(task);
      return;
    }

    // F167 boundary-race guard + F245 sleep/wake contract: mark the expected
    // slot fired before async work so timer/watchdog races cannot duplicate it.
    this.cronSlotFired.set(task.id, scheduledSlotMs);
    const firedMs = Date.now();
    const latenessMs = Math.max(0, firedMs - scheduledSlotMs);
    const missedSlots = countAdditionalDueCronSlots(
      task.trigger.expression,
      task.trigger.timezone,
      scheduledSlotMs,
      firedMs,
    );
    const schedule: ScheduleRunTiming = {
      triggerKind: 'cron',
      scheduledAt: new Date(scheduledSlotMs).toISOString(),
      firedAt: new Date(firedMs).toISOString(),
      latenessMs,
      missedSlots,
      late: missedSlots > 0 || latenessMs >= TaskRunnerV2.LATE_THRESHOLD_MS,
      misfirePolicy: 'merge_late_one',
    };

    try {
      await this.executePipeline(task, false, schedule);
    } catch (err) {
      this.logger.error(`[scheduler] ${task.id}: pipeline error`, err);
    } finally {
      const next = this.tasks.find((candidate) => candidate.id === task.id);
      if (this.started && next) {
        this.scheduleCronTick(next);
      }
    }
  }

  /** Max safe setTimeout delay — Node clamps values above 2^31-1 ms to ~1ms */
  private static MAX_TIMER_DELAY = 2_147_483_647;
  private static CRON_WATCHDOG_INTERVAL_MS = 60_000;
  private static LATE_THRESHOLD_MS = 5_000;

  /** #415: Schedule a one-shot task — fires once at fireAt, then auto-retires */
  private scheduleOnceTick(task: AnyTaskSpec): void {
    if (task.trigger.type !== 'once') return;
    const remaining = Math.max(0, task.trigger.fireAt - Date.now());
    // Node setTimeout overflows at 2^31-1 ms — chunk long delays into safe steps
    if (remaining > TaskRunnerV2.MAX_TIMER_DELAY) {
      const timer = setTimeout(() => {
        if (this.timers.has(task.id)) this.scheduleOnceTick(task);
      }, TaskRunnerV2.MAX_TIMER_DELAY);
      if (typeof timer === 'object' && 'unref' in timer) timer.unref();
      this.timers.set(task.id, timer);
      return;
    }
    const timer = setTimeout(() => {
      // Guard: skip if task was unregistered before timeout fires
      if (!this.timers.has(task.id)) return;
      if (this.deferOnceTickForCancellation(task.id)) return;
      if (this.suppressRetiredHoldWake(task)) return;
      // F167 Phase M: pre-fire defer — if the target thread is busy at fire time,
      // re-arm with a fresh fireAt instead of executing (avoids stale-wake "history
      // replay" while the cat is mid-work). This happens PRE-FIRE (codex insight:
      // execute is too late — it delivers-or-fails then retires via .finally). The
      // busy signal is the scheduler's own mechanical occupancy check (KD-27 safe).
      const fp = task.firePolicy;
      if (fp?.deferWhileThreadBusy && task.trigger.type === 'once' && this.isThreadBusy?.(fp.threadId)) {
        const deferred = this.deferCounts.get(task.id) ?? 0;
        const maxDefers = fp.maxDefers ?? 10;
        if (deferred < maxDefers) {
          this.deferCounts.set(task.id, deferred + 1);
          task.trigger.fireAt = Date.now() + (fp.deferIntervalMs ?? 30_000);
          // persist re-armed fireAt so a restart mid-defer doesn't read a stale (missed) window
          this.dynamicTaskStore?.updateTrigger(task.id, task.trigger);
          if (this.suppressRetiredHoldWake(task)) return;
          this.logger.info(
            `[scheduler] ${task.id}: pre-fire defer (thread ${fp.threadId} busy, ${deferred + 1}/${maxDefers})`,
          );
          this.scheduleOnceTick(task); // re-arm with new fireAt — no execute, no deliver, no retire
          return;
        }
        this.logger.info(`[scheduler] ${task.id}: maxDefers (${maxDefers}) reached → force-fire despite busy thread`);
      }
      this.deferCounts.delete(task.id); // reset defer counter on actual fire
      const firedAt = Date.now();
      const scheduledAt =
        task.onceLifecycle?.scheduledAt ?? (task.trigger.type === 'once' ? task.trigger.fireAt : firedAt);
      const onceSchedule: ScheduleRunTiming | undefined = task.onceLifecycle?.recoverMissed
        ? {
            triggerKind: 'once',
            scheduledAt: new Date(scheduledAt).toISOString(),
            firedAt: new Date(firedAt).toISOString(),
            latenessMs: Math.max(0, firedAt - scheduledAt),
            missedSlots: 0,
            late: firedAt > scheduledAt,
          }
        : undefined;
      this.executePipeline(task, false, onceSchedule)
        .catch((err) => {
          this.logger.error(`[scheduler] ${task.id}: pipeline error`, err);
        })
        .finally(() => {
          // Check ledger to distinguish governance skip from actual execution/other skips
          const entries = this.ledger.query(task.id, 1);
          const lastOutcome = entries[0]?.outcome;
          const isGovernanceSkip = lastOutcome === 'SKIP_GLOBAL_PAUSE' || lastOutcome === 'SKIP_TASK_OVERRIDE';
          const currentDef = this.dynamicTaskStore?.getById(task.id);
          const holdIsActive =
            !currentDef ||
            !isHoldBallReminderDef(currentDef) ||
            (currentDef.enabled && readHoldLifecycleStatus(currentDef) === 'active');
          const isRetryableHoldFailure =
            lastOutcome === 'RUN_FAILED' &&
            !!currentDef &&
            isHoldBallReminderDef(currentDef) &&
            currentDef.enabled &&
            readHoldLifecycleStatus(currentDef) === 'active';
          const recoverableFailure =
            task.onceLifecycle &&
            Date.now() < task.onceLifecycle.retryUntil &&
            (lastOutcome === 'RUN_FAILED' || lastOutcome === 'SKIP_OVERLAP');
          const withinLifecycle = !task.onceLifecycle || Date.now() < task.onceLifecycle.retryUntil;
          if ((isGovernanceSkip || isRetryableHoldFailure || recoverableFailure) && withinLifecycle && holdIsActive) {
            this.logger.info(
              `[scheduler] ${task.id}: once task ${lastOutcome}, retrying in ${this.retryableHoldFailureDelayMs}ms`,
            );
            const retryTimer = setTimeout(() => {
              if (!this.started || !this.tasks.some((t) => t.id === task.id)) return;
              this.scheduleOnceTick(task);
            }, this.retryableHoldFailureDelayMs);
            if (typeof retryTimer === 'object' && 'unref' in retryTimer) retryTimer.unref();
            this.timers.set(task.id, retryTimer);
          } else {
            this.retireOnceTask(task.id);
          }
        });
    }, remaining);
    if (typeof timer === 'object' && 'unref' in timer) timer.unref();
    this.timers.set(task.id, timer);
    this.logger.info(
      `[scheduler] ${task.id}: registered (profile=${task.profile}, once, fireAt=${new Date(task.trigger.fireAt).toISOString()}, delay=${remaining}ms)`,
    );
  }

  /** #415: Remove a once-task from runtime + persistent store after execution */
  private retireOnceTask(taskId: string): void {
    const def = this.dynamicTaskStore?.getById(taskId);
    if (def && readManagedCommandWakeState(def)) {
      this.unregister(taskId);
      this.logger.info(`[scheduler] ${taskId}: managed-command wake handed to durable recovery`);
      return;
    }
    // Use taskId directly — for dynamic tasks, taskId === dynDefId
    if (this.dynamicTaskStore) {
      const lifecycle = this.tasks.find((task) => task.id === taskId)?.onceLifecycle;
      if (lifecycle) {
        lifecycle.retire();
      } else {
        this.dynamicTaskStore.remove(taskId);
      }
    }
    this.unregister(taskId);
    this.logger.info(`[scheduler] ${taskId}: retired (once task completed)`);
  }

  /** #415: Handle once-task that missed its execution window (hydrated after restart) */
  private handleMissedOnceTask(def: DynamicTaskDef, store: DynamicTaskStore): void {
    const fireAt = def.trigger.type === 'once' ? def.trigger.fireAt : 0;
    const fireAtIso = new Date(fireAt).toISOString();
    const timerHold = classifyTimerHoldRecovery(def, store.getPrivateOwnerAuthProvenance(def.id));
    const holdFailure =
      timerHold.kind === 'expired'
        ? `原定 ${fireAtIso} 的唤醒已超过等待截止时间，未执行后续任务。原任务未完成，请重新评估后安排跟进。`
        : timerHold.kind === 'invalid'
          ? `原定 ${fireAtIso} 的唤醒等待窗口无效，未执行后续任务。原任务未完成，请重新评估后安排跟进。`
          : undefined;
    this.logger.info(`[scheduler] ${def.id}: once task missed window (fireAt=${fireAtIso}), retiring`);

    // Record in ledger for audit trail
    this.ledger.record({
      task_id: def.id,
      subject_key: def.id,
      outcome: 'SKIP_MISSED_WINDOW',
      signal_summary: `Execution window missed: fireAt=${fireAtIso}`,
      duration_ms: 0,
      started_at: new Date().toISOString(),
      assigned_cat_id: null,
      error_summary: null,
    });

    if (def.deliveryThreadId && isHoldBallReminderDef(def) && this.deliver) {
      const catId = readHoldBallCatId(def);
      if (catId) {
        const triggerUserId = ((def.params as Record<string, unknown>).triggerUserId as string) || 'default-user';
        void this.deliver({
          threadId: def.deliveryThreadId,
          userId: triggerUserId,
          content: `等待已结束：${holdFailure ?? `原定 ${fireAtIso} 的唤醒因服务未运行而错过，任务已取消。`}`,
          idempotencyKey: `hold-ball-missed:${def.id}`,
          source: {
            connector: 'hold-ball',
            label: '持球状态',
            icon: '🏓',
            meta: {
              managedHold: true,
              phase: 'status',
              cancelable: false,
              taskId: def.id,
              threadId: def.deliveryThreadId,
              catId,
            },
          },
        }).catch((err) => this.logger.error(`[scheduler] ${def.id}: failed to persist missed hold status`, err));
      }
    }

    // Notify user ephemerally so admin receipts don't pollute thread history.
    if (def.deliveryThreadId && this.notifyLifecycle) {
      const label = def.display?.label ?? def.templateId;
      this.notifyLifecycle({
        threadId: def.deliveryThreadId,
        userId: ((def.params as Record<string, unknown>).triggerUserId as string) ?? 'system',
        toast: {
          type: 'error',
          title: '定时任务错过执行窗口',
          message: holdFailure ?? `「${label}」原定 ${fireAtIso} 执行，服务当时未运行，任务已自动取消。`,
          duration: SCHEDULER_TOAST_DURATION_MS.error,
          lifecycleEvent: 'missed_window',
        },
      });
    }

    if (timerHold.kind === 'expired' || timerHold.kind === 'invalid') {
      persistTimerHoldDisposition(store, def, {
        status: timerHold.kind === 'expired' ? 'retired_expired' : 'retired_invalid',
        at: Date.now(),
        reason: timerHold.kind === 'expired' ? 'sla_elapsed' : timerHold.reason,
      });
    } else {
      // Ordinary once tasks retain their existing missed-window deletion semantics.
      store.remove(def.id);
    }
  }

  private configureTimerHoldRecovery(
    task: AnyTaskSpec,
    dynamicDefId: string,
    store = this.dynamicTaskStore,
    recoverMissed = false,
  ): void {
    if (!store || task.onceLifecycle) return;
    const def = store.getById(dynamicDefId);
    if (!def) return;
    const recovery = classifyTimerHoldRecovery(def, store.getPrivateOwnerAuthProvenance(def.id));
    if (recovery.kind !== 'recover') return;
    task.onceLifecycle = {
      recoverMissed,
      retryUntil: recovery.retryUntil,
      scheduledAt: recovery.scheduledAt,
      retire: () => {
        const current = store.getById(def.id);
        if (!current) return;
        const lastOutcome = this.ledger.query(task.id, 1)[0]?.outcome;
        persistTimerHoldDisposition(store, current, {
          status: lastOutcome === 'RUN_DELIVERED' ? 'fired' : 'retired_expired',
          at: Date.now(),
          ...(lastOutcome === 'RUN_DELIVERED' ? {} : { reason: lastOutcome ?? 'delivery_not_recorded' }),
        });
      },
    };
  }

  private getSuppressedHoldWakeDef(taskId: string): DynamicTaskDef | null {
    const def = this.dynamicTaskStore?.getById(taskId);
    return def && isSuppressedHoldWakeDef(def) ? def : null;
  }

  registerRecoveryLoop(loop: RecoveryLoop): void {
    const id = `recovery:${loop.id}`;
    if (this.timers.has(id)) throw new Error(`recovery loop already registered: ${loop.id}`);
    const timer = startRecoveryLoop(loop, {
      onObserverError: (error) => this.logger.error(`[recovery] ${loop.id}: observer failed`, error),
    });
    this.timers.set(id, timer);
  }

  stop(): void {
    for (const [id, timer] of this.timers) {
      clearTimeout(timer);
      clearInterval(timer);
      this.logger.info(`[scheduler] ${id}: stopped`);
    }
    this.timers.clear();
    this.onceCancellationReservations.clear();
    this.onceCancellationDeferredTicks.clear();
    this.cronSlotFired.clear();
    this.cronNextSlots.clear();
    if (this.cronWatchdogTimer) {
      clearInterval(this.cronWatchdogTimer);
      this.cronWatchdogTimer = null;
    }
    this.started = false;
  }

  async triggerNow(taskId: string, opts?: { manual?: boolean }): Promise<TaskExecutionAdmissionOutcome> {
    const task = this.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`TaskRunnerV2: unknown task "${taskId}"`);
    return this.executePipeline(task, opts?.manual);
  }

  getRegisteredTasks(): string[] {
    return this.tasks.map((t) => t.id);
  }

  /** Re-arm an existing once execution without discarding its running lease. */
  rescheduleOnce(taskId: string, fireAt: number): void {
    const task = this.tasks.find((candidate) => candidate.id === taskId);
    if (!task || task.trigger.type !== 'once') throw new Error('Only a registered once task can be re-armed');
    task.trigger = { type: 'once', fireAt };
    this.dynamicTaskStore?.updateTrigger(taskId, task.trigger);
    const timer = this.timers.get(taskId);
    if (timer) clearTimeout(timer);
    if (this.started) this.scheduleOnceTick(task);
  }

  /** Phase 2: Full task summaries for schedule panel API */
  getTaskSummaries(): ScheduleTaskSummary[] {
    const globalEnabled = this.globalControlStore ? this.globalControlStore.getGlobalEnabled() : true;
    return this.tasks.map((task) => {
      const lastRuns = this.ledger.query(task.id, 1);
      const stats = this.ledger.stats(task.id);
      const dynDefId = this.dynamicTasks.get(task.id)?.defId;
      const taskEnabled = task.enabled();
      // AC-D1: effectiveEnabled reflects global pause + task override + task.enabled
      let effectiveEnabled = taskEnabled;
      if (effectiveEnabled && this.globalControlStore) {
        if (!globalEnabled) effectiveEnabled = false;
        const override = this.globalControlStore.getTaskOverride(task.id);
        if (override && !override.enabled) effectiveEnabled = false;
      }
      return {
        id: task.id,
        profile: task.profile,
        trigger: task.trigger,
        enabled: taskEnabled,
        effectiveEnabled,
        actor: task.actor,
        context: task.context,
        lastRun: lastRuns[0] ?? null,
        runStats: stats,
        display: task.display,
        subjectPreview: computeSubjectPreview(task.display?.subjectKind, lastRuns[0] ?? null),
        source: (dynDefId ? 'dynamic' : 'builtin') as TaskSource,
        dynamicTaskId: dynDefId,
        registered: true,
      };
    });
  }

  /** Expose ledger for route handlers */
  getLedger(): RunLedger {
    return this.ledger;
  }

  private async executePipeline(
    task: AnyTaskSpec,
    isManualTrigger?: boolean,
    schedule?: ScheduleRunTiming,
  ): Promise<TaskExecutionAdmissionOutcome> {
    // F280: every execution entry reaches this admission check before the
    // pipeline can synchronously claim `running`. Timer callbacks retain their
    // earlier defer marker so a failed durable cancel can re-arm the due tick;
    // manual/future entries are still fenced by this shared invariant.
    if (task.trigger.type === 'once' && this.onceCancellationReservations.has(task.id)) {
      this.logger.info(`[scheduler] ${task.id}: execution held behind F280 cancellation reservation`);
      return 'cancellation_pending';
    }

    // #415 P2 fix: aggregate outcomes at run level, send one notification per tick
    let hasDelivered = false;
    let lastError: string | null = null;

    await executeTaskPipeline({
      task,
      ledger: this.ledger,
      logger: this.logger,
      running: this.running,
      tickCounts: this.tickCounts,
      lastRunAt: this.lastRunAt,
      actorResolver: this.actorResolver,
      globalControlStore: this.globalControlStore,
      emissionStore: this.emissionStore,
      isManualTrigger,
      schedule,
      deliver: this.deliver,
      deliverPrivate: this.deliverPrivate,
      cancelQueuedDelivery: this.cancelQueuedDelivery,
      fetchContent: this.fetchContent,
      ballCustody: this.ballCustody,
      managedCommandWakeRecovery: this.managedCommandWakeRecovery,
      onItemOutcome: (_taskId, _subjectKey, outcome, errorSummary) => {
        if (outcome === 'RUN_DELIVERED') hasDelivered = true;
        if (outcome === 'RUN_FAILED') lastError = errorSummary;
      },
    });

    // Run-level notification: one message per tick, not per workItem
    const dynDefId = this.dynamicTasks.get(task.id)?.defId;
    if (dynDefId && this.dynamicTaskStore) {
      const def = this.dynamicTaskStore.getById(dynDefId);
      if (def) {
        if (lastError) notifyTaskFailed(this.notifyLifecycle, def, lastError);
        else if (hasDelivered) notifyTaskSucceeded(this.notifyLifecycle, def);
      }
    }
    return 'executed';
  }
}
