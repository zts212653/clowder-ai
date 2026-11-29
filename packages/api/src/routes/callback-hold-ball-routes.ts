import { getCoCreatorDisplay } from '../config/co-creator-display.js';
/**
 * F167 Phase C1: Hold Ball Callback Routes
 * POST /api/callbacks/hold-ball — register ball hold + schedule wake-up via reminder template
 *
 * Semantic note (gpt52 review on PR #1289, updated #1449 Slice 2):
 * The hold counter is a TRUE SLIDING WINDOW: each hold is stored as an individual
 * event with its own timestamp. Window count = number of events within
 * [now - HOLD_WINDOW_MS, now). A cat can hold up to MAX_HOLDS_PER_WINDOW times
 * within HOLD_WINDOW_MS per (threadId, catId). Rejected 429 calls do NOT record
 * an event.
 *
 * Quota admission is atomic: tryAdmit() serializes check+insert via Lua script
 * (Redis) or IMMEDIATE transaction (SQLite), preventing TOCTOU races.
 * holdQuotaStore is a required dependency (no in-memory fallback).
 */

import { createHash } from 'node:crypto';
import type { SchedulerAwaitStateV1, WaitOwnerFence } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { IBallCustodyIngest } from '../domains/ball-custody/BallCustodyIngest.js';
import {
  durableManagedGateConsumerLines,
  isResumableDurableManagedGateCommand,
  projectDurableManagedGateConsumer,
} from '../domains/ball-custody/durable-managed-gate-consumer.js';
import {
  DURABLE_GATE_WALL_SLA_MS,
  type DurableManagedGateJob,
  isDurableManagedGateCommand,
  settleDurableManagedGateJobFromRunner,
} from '../domains/ball-custody/durable-managed-gate-job.js';
import type { IHoldQuotaStore } from '../domains/ball-custody/hold-quota-store.js';
import {
  buildAdmissionFactIdempotencyKey,
  createInitialManagedCommandWakeProjection,
  type ManagedCommandWakeRecoveryResult,
  ManagedCommandWakeRecoverySweep,
  type RecordManagedCommandCompletionInput,
} from '../domains/ball-custody/ManagedCommandWakeRecoverySweep.js';
import { settleNoSpawnDurableGate } from '../domains/ball-custody/managed-command-no-spawn-terminal.js';
import { readDeclaredManagedTerminalState } from '../domains/ball-custody/managed-command-terminal-declaration.js';
import type { ManagedCommandWakeRecoveryDeps } from '../domains/ball-custody/managed-command-wake-lifecycle.js';
import type { OrdinaryTaskHandoffService } from '../domains/ball-custody/OrdinaryTaskHandoffService.js';
import { captureOrdinaryTaskManagedCommandScope } from '../domains/ball-custody/ordinary-task-managed-command.js';
import type {
  InvocationRecord as CallbackInvocationRecord,
  InvocationRegistry,
} from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { IInvocationRecordStore } from '../domains/cats/services/stores/ports/InvocationRecordStore.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { readDurableGateRecord } from '../domains/managed-job/durable-managed-gate-job-store.js';
import { ManagedJobService } from '../domains/managed-job/ManagedJobService.js';
import { extractHoldBallClaims } from '../infrastructure/grounding/claim-extractors.js';
import { checkGrounding } from '../infrastructure/grounding/grounding-checker.js';
import { groundingSampleStore } from '../infrastructure/grounding/grounding-sample-singleton.js';
import { createModuleLogger } from '../infrastructure/logger.js';
import { READONLY_MAX_TIMEOUT_MS } from '../infrastructure/managed-runner/managed-readonly-plan.js';
import {
  KILL_GRACE_MS,
  ManagedRunner,
  type SpawnAdmission,
  type WakeWhenResult,
} from '../infrastructure/managed-runner.js';
import type { DynamicTaskStore } from '../infrastructure/scheduler/DynamicTaskStore.js';
import type { TaskRunnerV2 } from '../infrastructure/scheduler/TaskRunnerV2.js';
import type { TaskTemplate } from '../infrastructure/scheduler/templates/types.js';
import { holdBallPendingInputReject, holdBallUngroundedTimerReject } from '../infrastructure/telemetry/instruments.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import type { CustodyEventRouteDeps } from './callback-custody-events-routes.js';
import { registerCustodyEventRoutes } from './callback-custody-events-routes.js';
import type { EventWaitDispositionRouteDeps } from './callback-event-wait-routes.js';
import { registerEventWaitDispositionRoutes } from './callback-event-wait-routes.js';
import { emitC1HoldCancellation } from './callback-hold-ball-c1-emit.js';
import { registerHoldBallCancelRoutes } from './callback-hold-ball-cancel-routes.js';
import { deriveCallbackActor, getDeletedCallbackThreadGuard } from './callback-scope-helpers.js';
import type { CrossStoreTaskStore } from './gate-keeping-cross-store.js';
import { checkGateKeepingGuard } from './gate-keeping-guard.js';
import {
  deriveHoldSubjectKeyFromWaitSourceRef,
  isPendingHoldBallTask,
  normalizeHoldExpectedSignalKey,
  readHoldLifecycle,
} from './hold-ball-cancel.js';
import { HOLD_BALL_SOURCE } from './hold-ball-source.js';
import { formatHoldOwnerName, persistHoldTerminalVisibility } from './hold-ball-terminal-visibility.js';
import { resolveManagedHoldTriggerUserId } from './managed-hold-trigger-user.js';

const log = createModuleLogger('routes/callback-hold-ball');

export const MAX_HOLDS_PER_WINDOW = 3;
export const HOLD_WINDOW_MS = 3_600_000;

/**
 * F167 Phase P review P1-1 fix: active wakeWhen runner registry.
 * Keyed by durable task id. A new hold may replace an obsolete wake carrier,
 * but it cannot revoke an already-authorized independent execution. Explicit
 * cancel remains task-fenced and can terminate exactly one runner.
 */
type ManagedWakeCancellationDecision = 'cancel' | 'resume';

interface ActiveManagedRunner {
  taskId: string;
  threadId: string;
  catId: string;
  runner: ManagedRunner;
  phase: 'pending_launch' | 'running' | 'cancellation_reserved' | 'delivering';
  reservationResumePhase?: 'pending_launch' | 'running';
  reservationToken?: number;
  reservationDecision?: {
    promise: Promise<ManagedWakeCancellationDecision>;
    resolve: (decision: ManagedWakeCancellationDecision) => void;
  };
}

export type ManagedWakeCancellationReservationResult =
  | { outcome: 'reserved'; token: number }
  | { outcome: 'execution_started' | 'cancellation_pending' | 'not_found' };

const activeRunners = new Map<string, ActiveManagedRunner>();
let nextManagedWakeCancellationToken = 1;

function cancelManagedRunner(key: string, entry: ActiveManagedRunner): void {
  entry.reservationDecision?.resolve('cancel');
  entry.runner.cancel();
  if (activeRunners.get(key) === entry) activeRunners.delete(key);
}

/**
 * Cancel a running wakeWhen command for a (threadId, catId) pair.
 * Exported so cancel routes can call it alongside executeHoldCancel.
 * No-op if no runner is active for the given key.
 */
export function cancelWakeWhenRunner(threadId: string, catId: string): void {
  for (const [key, entry] of activeRunners) {
    if (entry.threadId !== threadId || entry.catId !== catId) continue;
    cancelManagedRunner(key, entry);
    log.info({ threadId, catId, taskId: entry.taskId }, 'F167 Phase P: explicitly cancelled wakeWhen runner');
  }
}

export function reserveManagedWakeCancellation(
  taskId: string,
  threadId: string,
  catId: string,
): ManagedWakeCancellationReservationResult {
  const entry = activeRunners.get(taskId);
  if (!entry || entry.threadId !== threadId || entry.catId !== catId) return { outcome: 'not_found' };
  if (entry.phase === 'delivering') return { outcome: 'execution_started' };
  if (entry.phase === 'cancellation_reserved') return { outcome: 'cancellation_pending' };
  let resolveDecision: (decision: ManagedWakeCancellationDecision) => void = () => {};
  const promise = new Promise<ManagedWakeCancellationDecision>((resolve) => {
    resolveDecision = resolve;
  });
  const token = nextManagedWakeCancellationToken++;
  entry.reservationResumePhase = entry.phase;
  entry.phase = 'cancellation_reserved';
  entry.reservationToken = token;
  entry.reservationDecision = { promise, resolve: resolveDecision };
  return { outcome: 'reserved', token };
}

export function commitManagedWakeCancellation(taskId: string, threadId: string, catId: string, token: number): boolean {
  const key = taskId;
  const entry = activeRunners.get(key);
  if (entry?.threadId !== threadId || entry.catId !== catId || entry.reservationToken !== token) return false;
  cancelManagedRunner(key, entry);
  return true;
}

export function releaseManagedWakeCancellation(
  taskId: string,
  threadId: string,
  catId: string,
  token: number,
): boolean {
  const entry = activeRunners.get(taskId);
  if (entry?.threadId !== threadId || entry.catId !== catId || entry.reservationToken !== token) return false;
  const decision = entry.reservationDecision;
  entry.phase = entry.reservationResumePhase ?? 'running';
  delete entry.reservationResumePhase;
  delete entry.reservationToken;
  delete entry.reservationDecision;
  decision?.resolve('resume');
  return true;
}

export function cancelManagedWakeIfTaskMatches(taskId: string, threadId: string, catId: string): boolean {
  const key = taskId;
  const entry = activeRunners.get(key);
  if (entry?.threadId !== threadId || entry.catId !== catId) return false;
  cancelManagedRunner(key, entry);
  return true;
}

async function enterManagedWakeDelivery(
  registryKey: string,
  runner: ManagedRunner,
  taskId: string,
): Promise<ActiveManagedRunner | null> {
  const current = activeRunners.get(registryKey);
  if (!current || current.runner !== runner || current.taskId !== taskId) return null;
  if (current.phase === 'cancellation_reserved') {
    const decision = await current.reservationDecision?.promise;
    if (decision !== 'resume') return null;
  }
  const ready = activeRunners.get(registryKey);
  if (!ready || ready.runner !== runner || ready.taskId !== taskId || ready.phase !== 'running') return null;
  ready.phase = 'delivering';
  return ready;
}

/** Test-only: get the active runners map size for assertions. */
export function getActiveRunnerCount(): number {
  return activeRunners.size;
}

/** Runtime-only liveness proof used by startup/periodic recovery. */
export function isManagedWakeRunnerActive(taskId: string): boolean {
  return activeRunners.has(taskId);
}

interface PreparedManagedWakeRunner {
  registryKey: string;
  entry: ActiveManagedRunner;
}

function prepareWakeWhenRunner(threadId: string, catId: string, taskId: string): PreparedManagedWakeRunner {
  const registryKey = taskId;
  const entry: ActiveManagedRunner = {
    taskId,
    threadId,
    catId,
    runner: new ManagedRunner(),
    phase: 'pending_launch',
  };
  activeRunners.set(registryKey, entry);
  return { registryKey, entry };
}

/**
 * F167 Phase O PR-O2 → PR-O3: WaitSourceRef schema for structured wait grounding.
 * Per R3.1 OQ-5: slaUntilMs is REQUIRED (no SLA = no hold).
 * 'reporter_handle' requires anchorRef (narrative kind, too forgeable without anchor).
 *
 * PR-O3: 'pending_input' REMOVED — it semantically meant "wait for human/cat to type
 * in the Hub", which should be @co-creator (传球选项3) not hold_ball. This was the primary
 * backdoor enabling the "hold_ball instead of @co-creator" misuse pattern.
 */
const waitSourceRefSchema = z
  .object({
    kind: z.enum(['github_issue', 'github_comment', 'thread_message', 'task', 'reporter_handle', 'managed_command']),
    value: z.string().min(1),
    anchorRef: z.string().optional(),
    expectedSignal: z.string().min(1),
    slaUntilMs: z.number().int().positive(),
  })
  .refine(
    (data) => {
      // anchorRef REQUIRED for narrative kinds (reporter_handle only after pending_input removal)
      if (data.kind === 'reporter_handle' && !data.anchorRef) {
        return false;
      }
      return true;
    },
    { message: 'anchorRef is required for reporter_handle kind' },
  );

const wakeWhenSchema = z
  .object({
    command: z.string().min(1),
    executionPolicy: z.literal('read_only').optional(),
    cwd: z.string().optional(),
    timeoutMs: z.number().int().min(1_000).max(3_600_000).optional(),
    executionSlaMs: z.number().int().min(1_000).max(DURABLE_GATE_WALL_SLA_MS).optional(),
    idempotencyKey: z.string().min(1).max(256).optional(),
    retryOfJobId: z
      .string()
      .regex(/^managed-job-[a-f0-9]{40}$/u)
      .optional(),
  })
  .strict()
  .refine((data) => !data.retryOfJobId || (!!data.idempotencyKey && !data.executionPolicy), {
    message: 'Explicit retry requires a new idempotency key and a durable job',
  })
  .refine(
    (data) =>
      data.executionPolicy === undefined ||
      (data.executionSlaMs === undefined &&
        !isDurableManagedGateCommand(data.command) &&
        (data.timeoutMs === undefined || data.timeoutMs <= READONLY_MAX_TIMEOUT_MS)),
    { message: 'readonly commands require bounded native execution, not a durable gate or execution SLA' },
  );

const holdBallSchema = z
  .object({
    reason: z.string().min(1).max(500),
    nextStep: z.string().min(1).max(500),
    wakeAfterMs: z.number().int().min(5_000).max(3_600_000).optional(),
    /** F167 Phase P: run a command and wake when it completes (mutually exclusive with wakeAfterMs). */
    wakeWhen: wakeWhenSchema.optional(),
    /**
     * F167 Phase O → PR-O3: structured wait source for grounding telemetry.
     * REQUIRED for wakeAfterMs mode — you must declare what external condition
     * justifies the timer. wakeWhen mode is self-grounded (the command IS the source).
     *
     * If you are waiting for a human (co-creator / another cat) to reply in the Hub,
     * do NOT hold_ball — use @co-creator or @句柄 instead (传球选项 1 or 3).
     */
    waitSourceRef: waitSourceRefSchema.optional(),
  })
  .refine(
    (data) => {
      const hasWakeAfter = data.wakeAfterMs != null;
      const hasWakeWhen = data.wakeWhen != null;
      return (hasWakeAfter || hasWakeWhen) && !(hasWakeAfter && hasWakeWhen);
    },
    { message: 'Exactly one of wakeAfterMs or wakeWhen must be provided' },
  )
  .refine(
    (data) => {
      // PR-O3: wakeAfterMs mode REQUIRES waitSourceRef — must declare what you're waiting for.
      // wakeWhen mode is self-grounded (the command is the external condition).
      if (data.wakeAfterMs != null && data.waitSourceRef == null) {
        return false;
      }
      return true;
    },
    {
      get message() {
        return (
          'waitSourceRef is required when using wakeAfterMs — declare what external condition ' +
          `you are polling. If waiting for a human reply, use ${getCoCreatorDisplay().mention} instead of hold_ball.`
        );
      },
    },
  );

export interface HoldBallRouteDeps extends CustodyEventRouteDeps, EventWaitDispositionRouteDeps {
  ordinaryTaskHandoffs?: OrdinaryTaskHandoffService;
  registry: InvocationRegistry;
  taskRunner: TaskRunnerV2;
  templateRegistry: { get(id: string): TaskTemplate | undefined };
  dynamicTaskStore: DynamicTaskStore;
  messageStore: IMessageStore;
  socketManager: SocketManager;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  ownerUserId: string;
  scheduleMutationAuditStore: {
    deleteTaskWithAudit(taskId: string, audit: import('@cat-cafe/shared').ScheduleMutationAuditEntry): boolean;
    setTaskEnabledWithAudit(
      taskId: string,
      enabled: boolean,
      audit: import('@cat-cafe/shared').ScheduleMutationAuditEntry,
    ): boolean;
    updateTaskParamsAndEnabledWithAudit(
      taskId: string,
      currentParams: Record<string, unknown>,
      nextParams: Record<string, unknown>,
      enabled: boolean,
      audit: import('@cat-cafe/shared').ScheduleMutationAuditEntry,
    ): boolean;
  };
  onHoldBallCancelFeedback?: (input: {
    taskId: string;
    threadId: string;
    userId: string;
    catId: string;
  }) => void | Promise<void>;
  ballCustody?: IBallCustodyIngest;
  /**
   * PR-O4: TaskStore for cross-store event callback detection.
   * When provided, hold_ball in gate-keeping threads checks whether
   * active PR/issue tracking exists → hasEventCallback policy context.
   */
  taskStore?: CrossStoreTaskStore;
  invocationRecordStore: IInvocationRecordStore;
  managedCommandWakeRecovery?: Pick<
    ManagedCommandWakeRecoverySweep,
    'recordCompletion' | 'recordLost' | 'recoverTask'
  > &
    Partial<Pick<ManagedCommandWakeRecoverySweep, 'recordCancelledCompletion' | 'recordRetiredCompletion'>>;
  /**
   * F117 Phase I: atomic Message + Queue admission for a wakeWhen completion.
   *
   * This route owns no Queue handle of its own, so the one component that can commit both halves
   * in a single transaction is injected. When it is absent — an isolated host with no Queue — the
   * wake is not written at all, which is the honest outcome: a wake that cannot be admitted must
   * not be recorded as written either.
   */
  admitManagedWake?: ManagedCommandWakeRecoveryDeps['admitWake'];
  /**
   * F167 #1449 Slice 2: durable hold quota store (REQUIRED).
   * Redis-backed (primary) or SQLite-backed (MEMORY_STORE=1 degraded).
   * True sliding window with atomic admission (tryAdmit).
   * Redis mode: shared authority across API nodes; survives process replacement.
   * SQLite mode: per-node, in-memory only (:memory:); does NOT survive process restart.
   */
  holdQuotaStore: IHoldQuotaStore;
}

/**
 * Why the canonical hold owner fence could not be resolved. Only the cause is named: the response carries this
 * code and nothing from the record it was read from.
 */
export type HoldOwnerFenceUnavailableReason =
  | 'parent_missing'
  | 'thread_mismatch'
  | 'user_mismatch'
  | 'target_cat_missing'
  | 'store_read_failed';

export class HoldOwnerFenceUnavailableError extends Error {
  constructor(
    readonly reason: HoldOwnerFenceUnavailableReason,
    options?: { cause?: unknown },
  ) {
    super(
      reason === 'store_read_failed'
        ? 'callback parent invocation record could not be read for the hold owner fence'
        : 'callback parent invocation is outside the authenticated hold owner scope',
      options,
    );
    this.name = 'HoldOwnerFenceUnavailableError';
  }
}

export async function resolveHoldWaitOwnerFence(
  record: Pick<CallbackInvocationRecord, 'invocationId' | 'parentInvocationId' | 'threadId' | 'userId' | 'catId'>,
  invocationRecordStore: Pick<IInvocationRecordStore, 'get'>,
): Promise<WaitOwnerFence> {
  const containingTaskFence = Object.freeze({ kind: 'containing_task' as const, generation: 1 });
  if (!record.parentInvocationId) return containingTaskFence;

  let stored: Awaited<ReturnType<Pick<IInvocationRecordStore, 'get'>['get']>>;
  try {
    stored = await invocationRecordStore.get(record.parentInvocationId);
  } catch (cause) {
    throw new HoldOwnerFenceUnavailableError('store_read_failed', { cause });
  }
  // The first predicate that fails names the cause, in this order. Every one of them still refuses.
  if (!stored) throw new HoldOwnerFenceUnavailableError('parent_missing');
  if (stored.threadId !== record.threadId) throw new HoldOwnerFenceUnavailableError('thread_mismatch');
  if (stored.userId !== record.userId) throw new HoldOwnerFenceUnavailableError('user_mismatch');
  if (!stored.targetCats.includes(record.catId)) throw new HoldOwnerFenceUnavailableError('target_cat_missing');
  if (stored.actionLeaseCarrier.kind === 'none') return containingTaskFence;
  return Object.freeze({
    kind: 'action_successor',
    leaseId: stored.actionLeaseCarrier.leaseId,
    generation: stored.actionLeaseCarrier.generation,
  });
}

/**
 * F167 Phase P: two-phase managed command runner.
 * Extracted from route handler to reduce cognitive complexity.
 *
 * P1-1 fix: runner stored in activeRunners registry, cancel/replace-aware.
 * S.1-c: terminal result enters the durable hold lifecycle before visibility
 * and execution-plane dispatch are attempted.
 *
 * Spawn admission truth fix: uses runner.start() to split admission (fast,
 * resolves on spawn|error) from completion (resolves on exit). The registry
 * only transitions to 'running' after spawn succeeds, and the caller receives
 * the real pid for truthful visibility messages and HTTP responses.
 */
type ManagedWakeAdmission = SpawnAdmission & { durableTerminalPersisted?: boolean };

function persistManagedAdmissionStep(taskId: string, step: string, persist: () => boolean): boolean {
  try {
    return persist();
  } catch (err) {
    log.error({ taskId, step, err }, 'Managed command admission persistence step failed');
    return false;
  }
}

function launchWakeWhenRunner(opts: {
  wakeWhen: { command: string; cwd?: string; timeoutMs?: number; executionPolicy?: 'read_only' };
  reason: string;
  nextStep: string;
  threadId: string;
  catId: string;
  taskId: string;
  deps: HoldBallRouteDeps;
  prepared: PreparedManagedWakeRunner;
  durableJob?: DurableManagedGateJob;
  fireAt: number;
}): { admissionPromise: Promise<ManagedWakeAdmission> } {
  const { wakeWhen, reason, nextStep, threadId, catId, taskId, deps, prepared, durableJob, fireAt } = opts;
  const { registryKey, entry: activeEntry } = prepared;
  const { runner } = activeEntry;
  const recovery =
    deps.managedCommandWakeRecovery ??
    new ManagedCommandWakeRecoverySweep({
      dynamicTaskStore: deps.dynamicTaskStore,
      messageStore: deps.messageStore,
      socketManager: deps.socketManager,
      taskRunner: deps.taskRunner,
      invocationRecordStore: deps.invocationRecordStore,
      // Composition owns admission; this route only forwards it. Without one the fence fails
      // closed rather than writing a message no Queue row will ever follow.
      admitWake: deps.admitManagedWake ?? (async () => ({})),
    });

  let resolveExternalAdmission!: (result: ManagedWakeAdmission) => void;
  const admissionPromise = new Promise<ManagedWakeAdmission>((resolve) => {
    resolveExternalAdmission = resolve;
  });
  const resolveNoSpawn = (result: SpawnAdmission) => {
    const cancelled = result.error === 'registry_mismatch' || result.error === 'cancellation_reserved';
    let durableTerminalPersisted: boolean | undefined;
    // Cancelled carriers may already be removed. Other no-spawn cases persist
    // the task fact first, so startup cannot mistake the gate terminal for execution.
    if (durableJob && cancelled) {
      try {
        durableTerminalPersisted = settleNoSpawnDurableGate(
          durableJob,
          taskId,
          result.error ?? 'admission_rejected',
          cancelled,
        );
      } catch (err) {
        durableTerminalPersisted = false;
        log.error({ threadId, catId, taskId, err }, 'No-spawn durable gate terminal persistence failed');
      }
    }
    resolveExternalAdmission({ ...result, durableTerminalPersisted });
  };
  let spawnConfirmed = false;

  void (async () => {
    let observedCompletion: RecordManagedCommandCompletionInput | undefined;
    try {
      const pending = activeRunners.get(registryKey);
      if (pending !== activeEntry || pending.taskId !== taskId) {
        resolveNoSpawn({ spawned: false, pid: null, error: 'registry_mismatch' });
        return;
      }
      if (pending.phase === 'cancellation_reserved') {
        const decision = await pending.reservationDecision?.promise;
        if (decision !== 'resume') {
          resolveNoSpawn({ spawned: false, pid: null, error: 'cancellation_reserved' });
          return;
        }
      }
      const admitted = activeRunners.get(registryKey);
      if (admitted !== activeEntry || admitted.taskId !== taskId || admitted.phase !== 'pending_launch') {
        if (activeRunners.get(registryKey) === activeEntry) activeRunners.delete(registryKey);
        resolveNoSpawn({ spawned: false, pid: null, error: 'phase_mismatch' });
        return;
      }

      // Two-phase start: admission resolves on spawn, commandDone on exit.
      const { admission: spawnAdmission, completion: commandDone } =
        durableJob?.recordStorage === 'sqlite_v1' && durableJob.definition
          ? new ManagedJobService().start(durableJob.definition.principal, durableJob.jobId, runner)
          : runner.start(wakeWhen.command, {
              cwd: wakeWhen.cwd,
              ...(wakeWhen.executionPolicy ? { executionPolicy: wakeWhen.executionPolicy } : {}),
              timeoutMs: durableJob?.wallSlaMs ?? wakeWhen.timeoutMs,
              ...(durableJob
                ? {
                    maximumTimeoutMs: durableJob.wallSlaMs,
                    managedJob: {
                      ...durableJob,
                    },
                  }
                : {}),
            });

      const spawnResult = await spawnAdmission;

      if (!spawnResult.spawned) {
        if (activeRunners.get(registryKey) === activeEntry) activeRunners.delete(registryKey);
        log.warn(
          { threadId, catId, command: wakeWhen.command, error: spawnResult.error },
          'F167 Phase P: explicit command admission failure — no completion wake',
        );
        resolveNoSpawn(spawnResult);
        // Still await commandDone to drain resources
        await commandDone;
        return;
      }

      // Spawn succeeded — NOW transition to 'running'.
      spawnConfirmed = true;
      admitted.phase = 'running';
      resolveExternalAdmission(spawnResult);

      let result = await commandDone;
      if (durableJob?.recordStorage === 'sqlite_v1') {
        await new ManagedJobService().reconcile();
        const durableResult = readDurableGateRecord(durableJob)?.result;
        if (!durableResult) throw new Error('managed_job_terminal_pending');
        result = { ...durableResult, tailOutput: durableResult.tailOutput ?? '' };
      }

      const terminalResult = {
        ...(durableJob?.recordStorage === 'sqlite_v1' ? readDurableGateRecord(durableJob)?.result : {}),
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        cancelled:
          durableJob?.recordStorage === 'sqlite_v1'
            ? readDurableGateRecord(durableJob)?.result?.cancelled === true
            : runner.state === 'cancelled',
        durationMs: result.durationMs,
        ...(result.tailOutput ? { tailOutput: result.tailOutput } : {}),
      };
      if (durableJob && durableJob.recordStorage !== 'sqlite_v1')
        settleDurableManagedGateJobFromRunner(durableJob, terminalResult);
      const consumerProjection = durableJob
        ? projectDurableManagedGateConsumer(durableJob, wakeWhen.command, terminalResult, {
            ...(wakeWhen.cwd ? { candidateRoot: wakeWhen.cwd } : {}),
            controllerRoot: process.env.CAT_CAFE_RUNTIME_ROOT?.trim() || process.cwd(),
          })
        : null;
      const wakeContent = buildManagedCommandWakeContent(
        result,
        reason,
        wakeWhen.command,
        nextStep,
        durableManagedGateConsumerLines(consumerProjection),
      );
      const completion: RecordManagedCommandCompletionInput = { taskId, wakeContent, result: terminalResult };
      observedCompletion = completion;
      // F295: an ordinary user message can retire the wake carrier, but it is
      // not an execution-scoped cancellation request. Let the independent
      // command finish, retain its exact terminal evidence, and suppress the
      // now-obsolete wake delivery.
      const retiredTask = deps.dynamicTaskStore.getById(taskId);
      const lifecycle = retiredTask ? readHoldLifecycle(retiredTask) : null;
      if (lifecycle?.status === 'cancelled_by_user' || lifecycle?.status === 'retired_by_replacement') {
        const recoveryResult = recovery.recordRetiredCompletion
          ? await recovery.recordRetiredCompletion(completion)
          : recovery.recordCancelledCompletion
            ? await recovery.recordCancelledCompletion(completion)
            : 'missing';
        if (activeRunners.get(registryKey) === activeEntry) activeRunners.delete(registryKey);
        log.info(
          { threadId, catId, command: wakeWhen.command, taskId, recoveryResult },
          'F295: retired wakeWhen carrier retained terminal evidence without duplicate invocation dispatch',
        );
        return;
      }

      // P1-1 staleness check: if this runner was replaced or cancelled while running,
      // the registry will have a different runner (or none). Don't deliver stale wake,
      // but retain the terminal result when a user message preserved a cancellation tombstone.
      const current = activeRunners.get(registryKey);
      if (!current || current.runner !== runner || current.taskId !== taskId) {
        const recoveryResult = recovery.recordCancelledCompletion
          ? await recovery.recordCancelledCompletion(completion)
          : 'missing';
        log.info(
          { threadId, catId, command: wakeWhen.command, taskId, recoveryResult },
          'F167 Phase P: wakeWhen runner completed after replacement/cancellation — terminal evidence retained when eligible',
        );
        return;
      }
      const ready = await enterManagedWakeDelivery(registryKey, runner, taskId);
      if (!ready) return;

      const recoveryResult = await recovery.recordCompletion(completion);

      log.info(
        {
          threadId,
          catId,
          command: wakeWhen.command,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          durationMs: result.durationMs,
          taskId,
          recoveryResult,
        },
        'F167 S.1-c: wakeWhen command completed and entered durable recovery',
      );
      if (activeRunners.get(registryKey) === ready) activeRunners.delete(registryKey);
    } catch (err) {
      // P1-2 fix: always settle the admission promise so the route handler
      // never hangs on `await admissionPromise`. Calling resolve multiple
      // times is a no-op — only the first call wins.
      if (!spawnConfirmed)
        resolveNoSpawn({ spawned: false, pid: null, error: 'internal_error', failureKind: 'admission_rejected' });
      let recoveryResult: ManagedCommandWakeRecoveryResult = 'pending';
      try {
        if (spawnConfirmed)
          recoveryResult =
            activeEntry.phase === 'delivering' && observedCompletion
              ? await recovery.recordCompletion(observedCompletion)
              : await recovery.recordLost(
                  taskId,
                  activeEntry.phase === 'running' ? 'runner_failed' : 'spawn_failed',
                  err instanceof Error ? err.message : String(err),
                );
      } catch (recoveryErr) {
        log.error(
          { threadId, catId, taskId, recoveryErr },
          'F167 Phase P: managed-command recovery failed; durable task retained for the recovery sweep',
        );
      } finally {
        // Registry ownership is process-local and must never survive an
        // unexpected recovery exception after the child has terminated.
        if (activeRunners.get(registryKey)?.runner === runner) {
          activeRunners.delete(registryKey);
        }
      }
      log.error(
        { threadId, catId, command: wakeWhen.command, err, spawnConfirmed },
        'F167 Phase P: managed runner failed',
      );
    }
  })();

  return { admissionPromise };
}

export function buildManagedCommandWakeContent(
  result: WakeWhenResult,
  reason: string,
  command: string,
  nextStep: string,
  consumerLines: readonly string[] = [],
): string {
  const declaredState = readDeclaredManagedTerminalState(result.tailOutput, result.exitCode);
  const statusLabel = result.timedOut
    ? '⏰ 超时'
    : declaredState === 'unverified'
      ? `⚠️ 未验证（退出码 ${result.exitCode}）— 命令已完成分类，但未产出验证证据`
      : result.exitCode === 0
        ? '✅ 成功'
        : `❌ 退出码 ${result.exitCode}`;
  const tail = result.tailOutput ? `输出尾部：\n\`\`\`\n${result.tailOutput}\n\`\`\`\n` : '';
  const consumer = consumerLines.length > 0 ? `${consumerLines.join('\n')}\n` : '';
  return (
    `持球唤醒（命令完成）：你之前因为「${reason}」持球，运行了「${command}」。\n` +
    `结果：${statusLabel}（耗时 ${Math.round(result.durationMs / 1000)}s）\n` +
    tail +
    consumer +
    `下一步：${nextStep}`
  );
}

export function registerCallbackHoldBallRoutes(app: FastifyInstance, deps: HoldBallRouteDeps): void {
  const { taskRunner, templateRegistry, dynamicTaskStore, messageStore, socketManager } = deps;

  app.post('/api/callbacks/hold-ball', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;
    const actor = deriveCallbackActor(record);

    const deletedThreadGuard = await getDeletedCallbackThreadGuard(deps.threadStore, actor.threadId);
    if (deletedThreadGuard) {
      reply.status(deletedThreadGuard.statusCode);
      return deletedThreadGuard.body;
    }

    // PR-O3 eval counters: detect misuse attempts BEFORE schema parse.
    // These fire on every attempt regardless of other validation failures,
    // tracking how often cats still TRY the patterns we're blocking.
    const rawBody = request.body as Record<string, unknown> | null;
    if (rawBody?.wakeAfterMs != null && rawBody?.waitSourceRef == null) {
      holdBallUngroundedTimerReject.add(1);
    }
    if ((rawBody?.waitSourceRef as Record<string, unknown> | null)?.kind === 'pending_input') {
      holdBallPendingInputReject.add(1);
    }

    const parsed = holdBallSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    const { reason, nextStep, wakeWhen } = parsed.data;
    // wakeAfterMs: explicit timed wake, OR derived from wakeWhen timeout (for single-slot/visibility)
    const durableGateRequested = !!wakeWhen && isDurableManagedGateCommand(wakeWhen.command);
    const resumableGateRequested = !!wakeWhen && isResumableDurableManagedGateCommand(wakeWhen.command);
    if (durableGateRequested && !resumableGateRequested) {
      reply.status(400);
      return {
        error: 'Full gate command is recognized but is not eligible for durable recovery.',
        code: 'durable_gate_recovery_command_unsupported',
        action:
          'Use `pnpm gate` directly, or a supported local Redis/data-root prefix; remove shell composition and arbitrary environment changes.',
      };
    }
    const executionSlaMs = wakeWhen
      ? (wakeWhen.executionSlaMs ?? wakeWhen.timeoutMs ?? (durableGateRequested ? 3_600_000 : 600_000))
      : undefined;
    const wakeAfterMs = durableGateRequested
      ? DURABLE_GATE_WALL_SLA_MS
      : (parsed.data.wakeAfterMs ?? executionSlaMs ?? 600_000);
    const { threadId, catId, userId } = actor;
    const catIdStr = catId as string;
    const triggerUserId = await resolveManagedHoldTriggerUserId({
      actorUserId: userId,
      threadId,
      threadStore: deps.threadStore,
    });
    const managedPrincipal = { userId: triggerUserId, threadId, catId: catIdStr };
    const managedJobs = new ManagedJobService();
    const managedSubmission =
      wakeWhen && wakeWhen.executionPolicy !== 'read_only'
        ? {
            command: wakeWhen.command,
            cwd: wakeWhen.cwd,
            idempotencyKey:
              wakeWhen.idempotencyKey ??
              createHash('sha256')
                .update(JSON.stringify([record.invocationId, wakeWhen.command, wakeWhen.cwd ?? process.cwd()]))
                .digest('hex'),
            executionSlaMs: executionSlaMs ?? 600_000,
            ...(wakeWhen.retryOfJobId ? { retryOfJobId: wakeWhen.retryOfJobId } : {}),
          }
        : null;
    const reuseManagedSubmission = async (job: DurableManagedGateJob) => {
      const current = (await managedJobs.readStatus(managedPrincipal, job.jobId)).status;
      if (!current.admissionMessageId || !deps.dynamicTaskStore.getById(job.originTaskId)) {
        reply.status(409);
        return {
          error: 'The original command admission has no complete visible carrier',
          code: 'managed_job_admission_incomplete',
          held: false,
          jobId: job.jobId,
          state: current.state,
          action:
            current.state === 'queued'
              ? 'No worker was admitted. Retry this lookup after recovery; do not assume the command started.'
              : 'Inspect this original result; an intentional retry requires a new idempotencyKey and retryOfJobId.',
        };
      }
      return {
        status: 'ok',
        taskId: job.originTaskId,
        held: ['queued', 'running', 'cancelling'].includes(current.state ?? ''),
        wakeWhen: { command: job.definition?.command, jobId: job.jobId, state: current.state },
        reused: true,
      };
    };
    // A transport retry observes its original admission; it neither spends another hold quota nor starts another worker.
    if (managedSubmission) {
      try {
        const existing = managedJobs.findSubmission(managedPrincipal, managedSubmission);
        if (existing) {
          return reuseManagedSubmission(existing);
        }
      } catch (error) {
        reply.status(409);
        return {
          error: 'The idempotency key belongs to a different command',
          code: error instanceof Error ? error.message : 'managed_job_lookup_failed',
        };
      }
    }

    // F167 Phase O PR-O2b: shadow grounding telemetry with real claim extraction.
    // Fire-and-forget: don't await, don't let failures affect the hold_ball flow.
    void checkGrounding({
      invocationId: record.invocationId ?? 'unknown',
      catId: catIdStr,
      threadId,
      tool: 'hold_ball',
      actionFamily: 'wait',
      actionRisk: 'hold_ball',
      claims: extractHoldBallClaims({ reason, waitSourceRef: parsed.data.waitSourceRef }),
    })
      .then(async (result) => {
        for (const event of result.events) {
          await groundingSampleStore.record(event, result.wouldBlock);
        }
        log.debug(
          { threadId, catId: catIdStr, verdict: result.overallVerdict, wouldBlock: result.wouldBlock },
          'F167 Phase O: shadow grounding check completed (hold_ball)',
        );
      })
      .catch((err: unknown) => {
        log.warn({ err, threadId, catId: catIdStr }, 'F167 grounding shadow telemetry failed (non-blocking)');
      });

    const guardResult = await checkGateKeepingGuard({
      threadStore: deps.threadStore as Parameters<typeof checkGateKeepingGuard>[0]['threadStore'],
      threadId,
      tool: 'hold_ball',
      log,
      context: { catId: catIdStr, reason },
      policyContext: { wakeAfterMs, hasEventCallback: false, hasWaitSourceRef: !!parsed.data.waitSourceRef },
    });
    if (guardResult.outcome === 'blocked' && guardResult.blockedResponse) {
      reply.status(400);
      return guardResult.blockedResponse;
    }

    const createdAt = Date.now();
    // Managed commands keep their fallback after the command timeout and kill grace.
    const fallbackBuffer = wakeWhen ? KILL_GRACE_MS + 10_000 : 0;
    const fireAt = createdAt + wakeAfterMs + fallbackBuffer;
    if (!wakeWhen && parsed.data.waitSourceRef!.slaUntilMs <= fireAt) {
      reply.status(400);
      return {
        error: 'The hold deadline must be later than its scheduled wake',
        code: 'HOLD_SLA_NOT_AFTER_WAKE',
        wakeAt: fireAt,
        slaUntilMs: parsed.data.waitSourceRef!.slaUntilMs,
        action: 'Set slaUntilMs later than wakeAt, leaving time to execute the wake, then retry.',
      };
    }

    // Atomic admission: check+reserve in a single operation.
    // Redis: Lua script uses Redis TIME as the authority clock — all API nodes
    // share the same time reference, preventing clock-skew window divergence.
    // SQLite: IMMEDIATE transaction with local Date.now().
    // Both prevent the TOCTOU race where concurrent requests overcommit.
    // F314 Humphrey case: the canonical full gate is forced through hold_ball by
    // the gate hook, so throttling it made the harness contradict itself (re-running
    // gate hit 429). A full gate is self-grounded real work, not a stall, and does
    // not spend the hourly hold quota. Every other hold still does.
    const holdQuotaExempt = durableGateRequested;
    const admission = holdQuotaExempt
      ? null
      : await deps.holdQuotaStore.tryAdmit(threadId, catIdStr, MAX_HOLDS_PER_WINDOW, HOLD_WINDOW_MS);
    if (admission && !admission.admitted) {
      // Both retryAtMs and retryAfterMs come from the same authority clock
      // (Redis TIME for Redis mode, local now for SQLite). Route must NOT
      // recompute retryAfterMs from Date.now() — cross-clock subtraction
      // produces self-contradictory 429 responses under node clock skew.
      const retryAtMs = admission.retryAtMs ?? Date.now();
      const retryAfterMs = admission.retryAfterMs ?? 0;
      log.warn(
        { threadId, catId: catIdStr, currentCount: admission.count, windowMs: HOLD_WINDOW_MS, retryAtMs },
        'F167 C1: hold_ball rejected — maxHoldsPerWindow reached',
      );
      reply.status(429);
      return {
        error:
          `maxHoldsPerWindow (${MAX_HOLDS_PER_WINDOW} per ~1h window) reached. ` +
          'Stop re-arming timers: continue the work yourself, run the command through wakeWhen, ' +
          'or @ a cat who can actually act on it.',
        holdsInWindow: admission.count,
        maxHoldsPerWindow: MAX_HOLDS_PER_WINDOW,
        windowMs: HOLD_WINDOW_MS,
        retryAt: new Date(retryAtMs).toISOString(),
        retryAfterMs,
      };
    }

    // Event ID for exact compensation on any post-admission failure.
    // Using the rowid ensures interleaving A/B admissions are correctly compensated:
    // A's eventId targets only A's reservation, never B's.
    const eventId = admission?.eventId ?? null;
    const releaseQuota = async (): Promise<void> => {
      if (eventId !== null) await deps.holdQuotaStore.releaseByEventId(eventId, threadId, catIdStr);
    };

    const template = templateRegistry.get('reminder');
    if (!template) {
      log.error('F167 C1: reminder template not found');
      // Compensate the exact quota reservation by eventId.
      await releaseQuota();
      reply.status(500);
      return { error: 'Internal error: reminder template not found' };
    }

    // F167 Phase G (KD-23): single-slot semantics. Before scheduling a new hold
    // wake, cancel + remove any pending hold task for the same (threadId, catId).
    // Keyed on `createdBy === 'hold-ball:{catId}'` + `deliveryThreadId === threadId`.
    // Per-cat rolling window counter is orthogonal (still enforced above).
    //
    // P1 fix (cloud Codex review on c04c5552a): the old sequence was
    // "cancel prior → insert new → register new", so if insert/register threw
    // partway we'd return 500 with NO scheduled wake (prior cancelled, new never
    // committed). Fix: insert + register the NEW task first; only on success
    // cancel prior. If any step throws, prior hold is retained untouched.
    // P2 fix (cloud Codex round-2 + gpt52 pushback): panel /api/schedule/tasks
    // lets users pass body.createdBy AND body.display.category, so both are
    // forgeable. Anchor on id prefix: `hold-ball-*` ids are only minted by this
    // route; `/api/schedule/tasks` mints `dyn-*`. Combine with templateId +
    // createdBy + deliveryThreadId for defense in depth.
    const pendingHoldCreatedBy = `hold-ball:${catIdStr}`;
    // Native stores select before decoding history; legacy adapters retain their read port.
    const holdCandidates =
      dynamicTaskStore.findByDeliveryThreadAndCreatedBy?.(threadId, pendingHoldCreatedBy) ?? dynamicTaskStore.getAll();
    const pendingHolds = holdCandidates.filter(
      (t) => isPendingHoldBallTask(t) && t.createdBy === pendingHoldCreatedBy && t.deliveryThreadId === threadId,
    );

    const taskId = `hold-ball-${createdAt}-${Math.random().toString(36).slice(2, 8)}`;
    const wakeTarget = managedPrincipal;
    let durableJob: DurableManagedGateJob | undefined;
    // F167 Phase M (M-2): de-frozen wake copy — guide re-evaluation instead of
    // commanding execution of a possibly-stale reason. The wake fires later (or after
    // defer), by which time the awaited condition may have changed; so prompt the cat
    // to re-judge rather than replay "球仍在你手上，现在执行".
    const wakeMessage =
      `持球唤醒：你之前因为「${reason}」持球。先重新评估当前是否还需要等——` +
      `若条件已满足，继续：${nextStep}；若仍未满足，可再持一次或升级（禁止无限持球）。`;
    const holdSubjectKey = deriveHoldSubjectKeyFromWaitSourceRef(parsed.data.waitSourceRef);
    const holdExpectedSignalKey = normalizeHoldExpectedSignalKey(parsed.data.waitSourceRef?.expectedSignal);
    let ownerFence: WaitOwnerFence;
    try {
      ownerFence = await resolveHoldWaitOwnerFence(record, deps.invocationRecordStore);
    } catch (err) {
      const reason = err instanceof HoldOwnerFenceUnavailableError ? err.reason : undefined;
      log.error(
        { err, reason, invocationId: record.invocationId, parentInvocationId: record.parentInvocationId },
        'F280 Phase D: canonical hold owner fence is unavailable',
      );
      // Compensate the exact quota reservation by eventId.
      await releaseQuota();
      reply.status(503);
      // An error that is none of the five stays unnamed: it is not folded into one of them.
      return {
        error: 'Canonical hold owner fence is unavailable',
        code: 'HOLD_OWNER_FENCE_UNAVAILABLE',
        ...(reason ? { reason } : {}),
      };
    }
    if (wakeWhen && managedSubmission) {
      try {
        const ordinaryTaskScope =
          deps.ordinaryTaskHandoffs && userId === triggerUserId
            ? await captureOrdinaryTaskManagedCommandScope(deps.ordinaryTaskHandoffs, {
                userId,
                threadId,
                catId,
                invocationId: record.invocationId,
              })
            : undefined;
        durableJob = await managedJobs.submit(managedPrincipal, {
          ...managedSubmission,
          originTaskId: taskId,
          originInvocationId: record.invocationId,
          wakeTarget,
          ...(ordinaryTaskScope ? { ordinaryTaskScope } : {}),
        });
        if (durableJob.originTaskId !== taskId) {
          await releaseQuota();
          return reuseManagedSubmission(durableJob);
        }
      } catch (error) {
        await releaseQuota();
        const code = error instanceof Error ? error.message : 'managed_job_submission_failed';
        reply.status(code === 'managed_job_budget_exhausted' ? 429 : 400);
        return { error: 'Managed command was not admitted', code };
      }
    }
    const schedulerAwait: SchedulerAwaitStateV1 = wakeWhen
      ? {
          v: 1,
          generation: 1,
          subjectRef: `command:${taskId}`,
          ownerFence,
          baseline: {
            kind: 'managed_command',
            capturedAt: createdAt,
            deadlineAt: createdAt + wakeAfterMs,
          },
          continuation: {
            when: [{ kind: 'managed_command_completed' }],
            // biome-ignore lint/suspicious/noThenProperty: F280's frozen wait contract field.
            then: nextStep,
          },
          autoRenew: false,
          expiresAt: fireAt,
          createdAt,
          provenance: 'explicit_registration',
        }
      : {
          v: 1,
          generation: 1,
          subjectRef: `timer:${taskId}`,
          ownerFence,
          baseline: { kind: 'timer', capturedAt: createdAt, fireAt },
          continuation: {
            when: [{ kind: 'timer_elapsed' }],
            // biome-ignore lint/suspicious/noThenProperty: F280's frozen wait contract field.
            then: nextStep,
          },
          autoRenew: false,
          expiresAt: parsed.data.waitSourceRef?.slaUntilMs ?? fireAt,
          createdAt,
          provenance: 'explicit_registration',
        };
    const holdLifecycle =
      parsed.data.waitSourceRef || wakeWhen
        ? {
            mode: wakeWhen ? ('wake_when' as const) : ('timer' as const),
            status: 'active' as const,
            await: schedulerAwait,
            waitSourceRef: parsed.data.waitSourceRef,
            ...(holdSubjectKey ? { subjectKey: holdSubjectKey } : {}),
            ...(holdExpectedSignalKey ? { expectedSignalKey: holdExpectedSignalKey } : {}),
            wakeAt: fireAt,
            createdBy: `hold-ball:${catIdStr}`,
            ...(wakeWhen
              ? {
                  managedCommand: {
                    ...createInitialManagedCommandWakeProjection(
                      wakeWhen.command,
                      durableJob ? (readDurableGateRecord(durableJob)?.createdAt ?? createdAt) : createdAt,
                      durableJob,
                      wakeWhen.cwd,
                    ),
                    ...(wakeWhen.executionPolicy ? { executionPolicy: wakeWhen.executionPolicy } : {}),
                  },
                }
              : {}),
          }
        : undefined;

    const taskParams = {
      trigger: { type: 'once' as const, fireAt },
      params: {
        message: wakeMessage,
        targetCatId: catIdStr,
        triggerUserId,
        // F167 Phase M (M-1 activation): pre-fire defer. If this cat's thread is busy
        // when the wake fires, the scheduler re-arms instead of delivering a stale wake.
        // Mechanism is scheduler-generic (firePolicy); hold_ball opts in here.
        deferWhileThreadBusy: true,
        ...(holdLifecycle ? { holdLifecycle } : {}),
      },
      deliveryThreadId: threadId as string | null,
      ownerAuthProvenance: record.ownerAuthProvenance,
      ...(record.toolExecutionPolicy ? { toolExecutionPolicy: record.toolExecutionPolicy } : {}),
    };

    // Wrap spec creation + store insertion + scheduler registration in a single
    // try/catch. Any failure at any step compensates the exact quota reservation
    // by event rowid and rolls back any partial state. This covers:
    //  - template.createSpec() throw
    //  - dynamicTaskStore.insert() throw
    //  - taskRunner.registerDynamic() throw
    // All three previously had gaps (createSpec/insert were uncompensated).
    try {
      const spec = template.createSpec(taskId, taskParams);

      dynamicTaskStore.insert(
        {
          id: taskId,
          templateId: 'reminder',
          trigger: { type: 'once', fireAt },
          params: taskParams.params,
          display: {
            label: `持球唤醒 (${catIdStr})`,
            category: 'system',
            description: wakeMessage.slice(0, 100),
          },
          deliveryThreadId: threadId,
          enabled: true,
          createdBy: `hold-ball:${catIdStr}`,
          createdAt: new Date().toISOString(),
        },
        {
          ownerAuthProvenance: record.ownerAuthProvenance,
          ...(record.toolExecutionPolicy ? { toolExecutionPolicy: record.toolExecutionPolicy } : {}),
        },
      );

      taskRunner.registerDynamic(spec, taskId);
    } catch (err) {
      // Best-effort cleanup: unregister + remove are no-ops if those steps weren't reached.
      taskRunner.unregister(taskId);
      dynamicTaskStore.remove(taskId);
      if (durableJob) settleNoSpawnDurableGate(durableJob, taskId, 'hold_materialization_failed', false);
      // Compensate the exact quota reservation by eventId.
      await releaseQuota();
      log.error(
        { threadId, catId: catIdStr, taskId, err },
        'F167 Phase G: hold materialization failed — rolled back store + quota; prior hold retained',
      );
      reply.status(500);
      return { error: 'Failed to schedule hold wake' };
    }

    // F280: establish managed-command cancellation admission in the same
    // synchronous turn as scheduler registration. Any later await (including
    // visibility persistence) can now race only through this canonical slot.
    const preparedWakeRunner = wakeWhen ? prepareWakeWhenRunner(threadId, catIdStr, taskId) : undefined;

    // The waiting History row is the durable, shared statement that this hold
    // exists. Commit it before replacing the prior slot: if History is down,
    // the new scheduler row is rolled back and the previous wake remains
    // authoritative instead of silently leaving the thread with zero visible
    // waits (or zero wake carriers).
    const wakeAtStr = new Date(fireAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const holdMessage = wakeWhen
      ? `等待中：${reason}\n条件：命令「${wakeWhen.command}」完成\n之后：${nextStep}`
      : `等待中：${reason}\n预计 ${wakeAtStr} 唤醒\n之后：${nextStep}`;
    const holdSource = {
      ...HOLD_BALL_SOURCE,
      meta: {
        managedHold: true,
        ...(durableJob ? { jobId: durableJob.jobId, managedJobCard: true, reason } : {}),
        phase: 'waiting',
        cancelable: true,
        mode: wakeWhen ? 'command' : 'timer',
        taskId,
        threadId,
        catId: catIdStr,
      },
    };
    let storedWaitingMessage: Awaited<ReturnType<IMessageStore['append']>>;
    const waitingIdempotencyKey = `hold-ball-waiting:${taskId}`;
    try {
      storedWaitingMessage = await messageStore.append({
        from: { kind: 'system', service: 'hold-ball' },
        userId: triggerUserId,
        content: holdMessage,
        mentions: [],
        timestamp: Date.now(),
        threadId,
        idempotencyKey: waitingIdempotencyKey,
        source: holdSource,
      });
    } catch (err) {
      let committedAfterError: Awaited<ReturnType<IMessageStore['getByIdempotencyKey']>>;
      try {
        committedAfterError =
          typeof messageStore.getByIdempotencyKey === 'function'
            ? await messageStore.getByIdempotencyKey(triggerUserId, threadId, waitingIdempotencyKey)
            : null;
      } catch (lookupErr) {
        // The append outcome is ambiguous. Keep the scheduler row and runner
        // reservation so startup/idempotent retry can recover the exact hold.
        log.error(
          { threadId, catId: catIdStr, taskId, err, lookupErr },
          'F167 Phase G: waiting History outcome is unknown; preserving the recoverable hold carrier',
        );
        reply.status(503);
        return { error: 'Waiting state outcome is unknown', code: 'HOLD_WAITING_HISTORY_OUTCOME_UNKNOWN' };
      }
      if (committedAfterError) {
        storedWaitingMessage = committedAfterError;
      } else {
        cancelManagedWakeIfTaskMatches(taskId, threadId, catIdStr);
        taskRunner.unregister(taskId);
        dynamicTaskStore.remove(taskId);
        // Definite non-commit is the same failed admission as materialization failure.
        // An ambiguous/committed History outcome above must retain its reservation.
        await releaseQuota();
        if (durableJob) {
          settleNoSpawnDurableGate(durableJob, taskId, 'waiting_history_append_failed', false);
        }
        log.error(
          { threadId, catId: catIdStr, taskId, err },
          'F167 Phase G: waiting History append failed — rolled back new hold; prior hold retained',
        );
        reply.status(503);
        return { error: 'Failed to persist hold waiting state', code: 'HOLD_WAITING_HISTORY_UNAVAILABLE' };
      }
    }
    if (durableJob?.definition) {
      try {
        managedJobs.admit(durableJob.definition.principal, durableJob.jobId, storedWaitingMessage.id);
      } catch (err) {
        cancelManagedWakeIfTaskMatches(taskId, threadId, catIdStr);
        taskRunner.unregister(taskId);
        dynamicTaskStore.remove(taskId);
        settleNoSpawnDurableGate(durableJob, taskId, 'hold_admission_failed', false);
        await releaseQuota();
        log.error({ taskId, err }, 'Managed job admission failed before command start');
        reply.status(503);
        return { error: 'Failed to admit managed job', code: 'HOLD_MANAGED_JOB_ADMISSION_FAILED' };
      }
    }
    try {
      socketManager.broadcastToRoom(`thread:${threadId}`, 'connector_message', {
        threadId,
        message: {
          id: storedWaitingMessage.id,
          from: storedWaitingMessage.from,
          type: 'connector',
          content: storedWaitingMessage.content,
          source: holdSource,
          timestamp: storedWaitingMessage.timestamp,
        },
      });
    } catch (err) {
      log.warn(
        { threadId, catId: catIdStr, taskId, err },
        'F167 Phase G: waiting History persisted but live broadcast failed',
      );
    }

    // Cancel prior pending holds (best-effort — failure here leaves an extra
    // stale wake, not zero wakes, the milder failure mode). Telemetry: F192
    // verdict 2026-06-18 routes the cancellation by `bucketWakeDelay()` to
    // split zombie vs replacement metrics + span events (see
    // `callback-hold-ball-c1-emit.ts`). thread.system_kind derived from
    // threadStore (Phase D R1 P1-2 — hardcoded 'product' previously
    // misclassified eval-domain replacements).
    let threadSystemKind = 'product';
    if (pendingHolds.length > 0) {
      try {
        const thread = await deps.threadStore.get(threadId);
        if (thread?.systemKind) {
          threadSystemKind = thread.systemKind;
        }
      } catch {
        /* threadStore lookup failure → fall back to 'product' */
      }
    }
    // Replacement changes custody only. It is never an execution-scoped cancel,
    // regardless of whether the successor waits on a timer, event, or command.
    const cancelNow = Date.now();
    for (const prior of pendingHolds) {
      const priorFireAt = (prior.trigger as { fireAt?: number }).fireAt ?? cancelNow;
      let wakeBucket: string | undefined;
      try {
        const priorLifecycle = readHoldLifecycle(prior);
        const priorCatId = prior.createdBy.startsWith('hold-ball:')
          ? prior.createdBy.slice('hold-ball:'.length)
          : catIdStr;
        const priorCatName = formatHoldOwnerName(priorCatId);
        const priorUserId = typeof prior.params.triggerUserId === 'string' ? prior.params.triggerUserId : triggerUserId;
        if (priorLifecycle) {
          const retiredParams = {
            ...prior.params,
            holdLifecycle: {
              ...(prior.params.holdLifecycle as Record<string, unknown>),
              status: 'retired_by_replacement',
              replacedByTaskId: taskId,
              retiredAt: cancelNow,
            },
          };
          if (!dynamicTaskStore.updateParamsIfCurrent(prior.id, prior.params, retiredParams)) {
            throw new Error(`failed to persist replacement tombstone for ${prior.id}`);
          }
          dynamicTaskStore.setEnabled(prior.id, false);
          taskRunner.unregister(prior.id);
          await persistHoldTerminalVisibility(
            { messageStore, socketManager },
            {
              taskId: prior.id,
              threadId,
              userId: priorUserId,
              catId: priorCatId,
              outcome: 'retired_by_replacement',
              content:
                priorLifecycle.mode === 'wake_when'
                  ? `🏓 ${priorCatName} 的旧持球已由新持球替换；已启动的命令仍会独立记录终态`
                  : `🏓 ${priorCatName} 的旧持球已由新持球替换`,
            },
          );
        } else {
          await persistHoldTerminalVisibility(
            { messageStore, socketManager },
            {
              taskId: prior.id,
              threadId,
              userId: priorUserId,
              catId: priorCatId,
              outcome: 'retired_by_replacement',
              content: `🏓 ${priorCatName} 的旧持球已由新持球替换`,
            },
          );
          taskRunner.unregister(prior.id);
          dynamicTaskStore.remove(prior.id);
        }
        const result = emitC1HoldCancellation({
          priorTaskId: prior.id,
          priorFireAtMs: priorFireAt,
          cancelNowMs: cancelNow,
          newTaskId: taskId,
          catId: catIdStr,
          threadId,
          threadSystemKind,
          invocationId: actor.invocationId,
        });
        wakeBucket = result.wakeBucket;
        log.info(
          { threadId, catId: catIdStr, priorTaskId: prior.id, newTaskId: taskId, wakeBucket, threadSystemKind },
          'F261: retired prior wake carrier without revoking authorized managed execution',
        );
      } catch (err) {
        log.warn(
          { threadId, catId: catIdStr, priorTaskId: prior.id, err, wakeBucket, threadSystemKind },
          'F167 Phase G: failed to cancel prior hold — cat may see 2 wakes (prior + new)',
        );
      }
    }

    // Quota already reserved atomically by tryAdmit() above (line ~716).
    // admission.count is the post-admission count.
    // Quota-exempt holds (full gate) reserved nothing; their count is read later,
    // report-only, after the launch decision (F314 review P1).
    const newCount: number | null = admission ? admission.count : null;

    // ── F167 Phase P spawn admission truth: launch AFTER visibility append ──
    // F280 invariant preserved: the visibility append above is the cancellation
    // window. launchWakeWhenRunner's IIFE checks cancellation_reserved before
    // spawning, so any cancellation admitted during the append wins.
    let spawnedPid: number | null = null;
    let commandAdmission:
      | {
          state: 'command_running' | 'cancelled' | 'not_started';
          notStartedReason?: 'admission_rejected' | 'spawn_failed';
          notStartedDetail?: string;
        }
      | undefined;
    if (wakeWhen && preparedWakeRunner) {
      const { admissionPromise } = launchWakeWhenRunner({
        wakeWhen,
        reason,
        nextStep,
        threadId,
        catId: catIdStr,
        taskId,
        deps,
        prepared: preparedWakeRunner,
        durableJob,
        fireAt,
      });
      const spawnResult = await admissionPromise;
      if (spawnResult.spawned) {
        spawnedPid = spawnResult.pid;
      }

      const isCancellationOutcome =
        !spawnResult.spawned &&
        (spawnResult.error === 'registry_mismatch' || spawnResult.error === 'cancellation_reserved');
      commandAdmission = spawnResult.spawned
        ? { state: 'command_running' }
        : isCancellationOutcome
          ? { state: 'cancelled' }
          : {
              state: 'not_started',
              notStartedReason: spawnResult.failureKind ?? 'admission_rejected',
              notStartedDetail: spawnResult.error ?? 'unspecified_admission_failure',
            };

      // ── Admission-fact: build the three-way text ──
      // Three terminal states (P1-1 fix: cancellation distinct from spawn failure):
      //   1. spawned           → command running with pid
      //   2. cancelled         → hold terminated externally (no fallback remains)
      //   3. spawn_failed      → command couldn't start; message is neutral (no
      //      promise about fallback — phase_mismatch/internal_error may not fire it)
      const admissionFact = spawnResult.spawned
        ? `✅ 命令「${wakeWhen.command}」已启动 (pid: ${spawnResult.pid}${durableJob ? `, jobId: ${durableJob.jobId}` : ''})，等待完成。`
        : isCancellationOutcome
          ? `⛔ 命令「${wakeWhen.command}」未启动（已取消），持球已终止。`
          : `⚠️ 命令「${wakeWhen.command}」未启动${spawnResult.error ? `（${spawnResult.error}）` : ''}。`;

      // ── P1-2 fix: persist admission intent BEFORE attempting the append ──
      // We store pid + admissionFact + admissionFactAppended:false so that the
      // startup recovery sweep can idempotently re-deliver the visibility message
      // if the append fails or the process crashes between persist and append.
      //
      // Concurrency safety: this runs in the microtask continuation of
      // `await admissionPromise` — synchronous updateParams completes before
      // any concurrent HTTP handler (cancel, next hold_ball) can interleave.
      let admissionDurable = isCancellationOutcome; // cancelled = terminal, no task to write
      if (commandAdmission.state === 'not_started') taskRunner.unregister(taskId);
      if (!isCancellationOutcome) {
        try {
          const task = deps.dynamicTaskStore.getById(taskId);
          if (task) {
            const lifecycle = task.params.holdLifecycle as Record<string, unknown> | undefined;
            const mc = lifecycle?.managedCommand as Record<string, unknown> | undefined;
            if (lifecycle && mc) {
              const updatedParams = {
                ...task.params,
                holdLifecycle: {
                  ...lifecycle,
                  ...(commandAdmission.state === 'not_started' ? { status: 'not_started', retiredAt: Date.now() } : {}),
                  managedCommand: {
                    ...mc,
                    ...(commandAdmission.state === 'not_started' ? commandAdmission : {}),
                    pid: spawnResult.pid,
                    ...(spawnResult.processIdentity && durableJob && durableJob.recordStorage !== 'sqlite_v1'
                      ? { durableJob: { ...durableJob, processIdentity: spawnResult.processIdentity } }
                      : {}),
                    admissionFact,
                    admissionFactAppended: spawnResult.spawned,
                  },
                },
              };
              const paramsPersisted = persistManagedAdmissionStep(taskId, 'task_params', () =>
                deps.dynamicTaskStore.updateParams(taskId, updatedParams),
              );
              admissionDurable = commandAdmission.state === 'not_started' ? false : paramsPersisted;
              let terminalDisabled: boolean | undefined;
              let durableTerminalPersisted = true;
              if (commandAdmission.state === 'not_started') {
                if (durableJob) {
                  durableTerminalPersisted =
                    paramsPersisted &&
                    persistManagedAdmissionStep(taskId, 'gate_terminal', () =>
                      settleNoSpawnDurableGate(
                        durableJob,
                        taskId,
                        commandAdmission?.notStartedDetail ?? 'admission_rejected',
                      ),
                    );
                }
                terminalDisabled = persistManagedAdmissionStep(taskId, 'task_disable', () =>
                  deps.dynamicTaskStore.setEnabled(taskId, false),
                );
                admissionDurable = paramsPersisted && terminalDisabled && durableTerminalPersisted;
              }
              if (!admissionDurable) {
                log.error(
                  {
                    threadId,
                    catId: catIdStr,
                    taskId,
                    paramsPersisted,
                    terminalDisabled,
                    durableTerminalPersisted,
                  },
                  paramsPersisted
                    ? 'Admission receipt incomplete — persisted intent remains retryable by startup recovery'
                    : 'Admission intent persistence failed — no durable admission fact to recover',
                );
              }
            }
          } else {
            log.error(
              { threadId, catId: catIdStr, taskId },
              'F167 Phase P: task not found for admission persistence — admission intent not durable',
            );
          }
        } catch (err) {
          admissionDurable = false;
          log.error(
            { threadId, catId: catIdStr, taskId, err },
            'F167 Phase P: failed to persist complete admission receipt',
          );
        }
      }

      if (!spawnResult.spawned && spawnResult.durableTerminalPersisted === false) admissionDurable = false;
      if (!spawnResult.spawned) {
        await releaseQuota();
        if (!admissionDurable) {
          reply.status(503);
          return {
            error: 'Command did not start; admission receipt persistence failed',
            code: 'NO_SPAWN_RECEIPT_UNAVAILABLE',
            held: false,
            taskId,
            wakeWhen: { ...commandAdmission, pid: null, command: wakeWhen.command },
          };
        }
      }

      // ── Visibility message: append admission-fact to thread ──
      // R6 P1-1: share idempotencyKey with the startup recovery sweep so that
      // a crash between "append committed" and "admissionFactAppended=true"
      // cannot produce a duplicate — the sweep's getByIdempotencyKey will find
      // the original message and skip re-append.
      const admissionFactIdempotencyKey = buildAdmissionFactIdempotencyKey(taskId);
      if (!spawnResult.spawned)
        try {
          const admStored = await messageStore.append({
            from: { kind: 'system', service: 'hold-ball' },
            userId: triggerUserId,
            content: admissionFact,
            mentions: [],
            timestamp: Date.now(),
            threadId,
            idempotencyKey: admissionFactIdempotencyKey,
            source: {
              ...holdSource,
              meta: {
                ...holdSource.meta,
                phase: 'status',
                cancelable: false,
                ...(durableJob ? { managedJobCard: false, managedJobReceipt: 'admission' } : {}),
              },
            },
          });
          socketManager.broadcastToRoom(`thread:${threadId}`, 'connector_message', {
            threadId,
            message: {
              id: admStored.id,
              from: admStored.from,
              type: 'connector',
              content: admStored.content,
              source: {
                ...holdSource,
                meta: {
                  ...holdSource.meta,
                  phase: 'status',
                  cancelable: false,
                  ...(durableJob ? { managedJobCard: false, managedJobReceipt: 'admission' } : {}),
                },
              },
              timestamp: admStored.timestamp,
            },
          });
          // Mark admission-fact as delivered so startup recovery skips it
          if (admissionDurable && !isCancellationOutcome) {
            try {
              const taskNow = deps.dynamicTaskStore.getById(taskId);
              if (taskNow) {
                const lifecycleNow = taskNow.params.holdLifecycle as Record<string, unknown> | undefined;
                const mcNow = lifecycleNow?.managedCommand as Record<string, unknown> | undefined;
                if (lifecycleNow && mcNow) {
                  deps.dynamicTaskStore.updateParams(taskId, {
                    ...taskNow.params,
                    holdLifecycle: {
                      ...lifecycleNow,
                      managedCommand: { ...mcNow, admissionFactAppended: true },
                    },
                  });
                }
              }
            } catch {
              // Non-fatal: admission fact was delivered; recovery will find admissionFactAppended=false
              // and re-deliver (idempotent duplicate is benign)
            }
          }
        } catch (err) {
          log.warn(
            { err, threadId, catId: catIdStr, taskId },
            'No-spawn admission fact remains pending for startup recovery',
          );
        }
    }

    const held = !commandAdmission || commandAdmission.state === 'command_running';
    // F314 review P1 (kimi31-pro): holdsInWindow is report-only. A failed count read
    // must never turn an already-decided hold into a 500 (which a retry would then
    // answer as "reused" with no real launch) — report null instead.
    const readHoldsInWindowForReport = async (): Promise<number | null> => {
      try {
        return await deps.holdQuotaStore.getCount(threadId, catIdStr, HOLD_WINDOW_MS);
      } catch (err) {
        log.warn({ err, threadId, catId: catIdStr }, 'F314: hold count read failed; reporting holdsInWindow=null');
        return null;
      }
    };
    const holdsInWindow = held && newCount !== null ? newCount : await readHoldsInWindowForReport();
    log.info(
      {
        threadId,
        catId: catIdStr,
        reason,
        nextStep,
        wakeAfterMs,
        wakeWhen: wakeWhen
          ? {
              ...commandAdmission,
              command: wakeWhen.command,
              timeoutMs: wakeWhen.timeoutMs,
              pid: spawnedPid,
              ...(durableJob
                ? {
                    jobId: durableJob.jobId,
                    executionSlaMs: durableJob.executionSlaMs,
                    wallSlaMs: durableJob.wallSlaMs,
                    ...(durableJob.recovery ? { recoveryProtocolVersion: durableJob.recovery.protocolVersion } : {}),
                  }
                : {}),
            }
          : undefined,
        taskId,
        held,
        holdsInWindow,
        windowMs: HOLD_WINDOW_MS,
      },
      held ? 'F167 C1: hold_ball registered — wake-up scheduled' : 'F167 C1: command not started — no wake scheduled',
    );

    return {
      status: 'ok',
      held,
      taskId,
      holdsInWindow,
      maxHoldsPerWindow: MAX_HOLDS_PER_WINDOW,
      windowMs: HOLD_WINDOW_MS,
      ...(commandAdmission && commandAdmission.state !== 'command_running'
        ? {}
        : { wakeAt: new Date(fireAt).toISOString() }),
      ...(wakeWhen
        ? {
            wakeWhen: {
              ...commandAdmission,
              command: wakeWhen.command,
              pid: spawnedPid,
              ...(durableJob
                ? {
                    jobId: durableJob.jobId,
                    executionSlaMs: durableJob.executionSlaMs,
                    wallSlaMs: durableJob.wallSlaMs,
                    ...(durableJob.recovery ? { recoveryProtocolVersion: durableJob.recovery.protocolVersion } : {}),
                  }
                : {}),
            },
          }
        : {}),
    };
  });

  registerHoldBallCancelRoutes(app, deps);
  registerCustodyEventRoutes(app, deps);
  registerEventWaitDispositionRoutes(app, deps);
}
