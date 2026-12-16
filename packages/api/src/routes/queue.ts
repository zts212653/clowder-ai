import { isTaskHandoffSource, OrdinaryTaskHandoffError } from '../domains/ball-custody/OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffService } from '../domains/ball-custody/OrdinaryTaskHandoffService.js';
/**
 * Queue Management API Routes (F39)
 *
 * GET    /api/threads/:threadId/queue               → 列出队列条目
 * DELETE /api/threads/:threadId/queue/:entryId       → 撤回条目
 * GET    /api/threads/:threadId/queue/:entryId/targets → 读取同源逐目标终局/待处理真相
 * POST   /api/threads/:threadId/queue/:entryId/targets → 绑定同源逐目标意图并通过共同 Queue 执行 Steer
 * POST   /api/threads/:threadId/queue/:entryId/steer → Steer queued entry（取消当前轮并以同一消息立即启动）
 * POST   /api/threads/:threadId/queue/:entryId/continue → 立即引导当前回复，或保留为排队等待
 * POST   /api/threads/:threadId/queue/:entryId/append → Append queued entry into exact existing Active Run(s)
 * PATCH  /api/threads/:threadId/queue/:entryId/move → 重排序（上移/下移）
 * PATCH  /api/threads/:threadId/queue/reorder       → F175: 批量设置 position（拖拽重排）
 * DELETE /api/threads/:threadId/queue               → 清空队列
 * POST   /api/threads/:threadId/cancel/:catId       → F122B AC-B9: Per-cat cancel
 */

import { randomUUID } from 'node:crypto';
import { type CatId, createCatId, type FreshnessCarrierCapability } from '@cat-cafe/shared';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  type AgentSessionMutexLike,
  agentSessionMutex,
} from '../domains/cats/services/agents/invocation/AgentSessionMutex.js';
import { ActiveExecutionReadRepair } from '../domains/cats/services/agents/invocation/active-execution-read-repair.js';
import {
  type ActiveInvocationProjection,
  type InvocationTrackerLike,
  resolveActiveInvocations,
  responseStatusFromMessages,
} from '../domains/cats/services/agents/invocation/active-execution-service.js';
import {
  type InvocationQueue,
  isQueueMessageSelectionEligible,
  isSystemPinnedQueueEntry,
  type QueueEntry,
  queueEntryMessageIds,
  queueEntryOwnerId,
  queueEntryTargetCats,
} from '../domains/cats/services/agents/invocation/InvocationQueue.js';
import { DEFAULT_PRESTART_RESERVATION_TTL_MS } from '../domains/cats/services/agents/invocation/InvocationTracker.js';
import {
  projectLifecycleAppendAction,
  projectLifecycleAppendCapability,
} from '../domains/cats/services/agents/invocation/lifecycle-append-projection.js';
import { emitLifecycleMessageUpdated } from '../domains/cats/services/agents/invocation/lifecycle-message-update.js';
import type { NativeControlReceiptPort } from '../domains/cats/services/agents/invocation/NativeControlReceipt.js';
import { capturePendingPrivateTargets } from '../domains/cats/services/agents/invocation/PendingPrivateInputStop.js';
import type { QueueProcessor } from '../domains/cats/services/agents/invocation/QueueProcessor.js';
import { queueEntryId } from '../domains/cats/services/agents/invocation/queue-ledger/QueueLedger.js';
import { settleResponseFromDraft } from '../domains/cats/services/agents/invocation/response-draft-settlement.js';
import { responseProducers } from '../domains/cats/services/agents/invocation/response-producer-registry.js';
import { pendingWindowsJobLink } from '../domains/cats/services/agents/invocation/WindowsJobStopRecovery.js';
import type { IDraftStore } from '../domains/cats/services/stores/ports/DraftStore.js';
import type {
  IInvocationRecordStore,
  InvocationRecord,
} from '../domains/cats/services/stores/ports/InvocationRecordStore.js';
import { type IMessageStore, isTimelinePublished } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../domains/cats/services/stores/ports/ThreadStore.js';
import {
  hasUnconfirmedProviderTeardown,
  type ITurnExecutionStore,
  type TurnExecutionRecord,
} from '../domains/cats/services/stores/ports/TurnExecutionStore.js';
import type { DynamicTaskStore } from '../infrastructure/scheduler/DynamicTaskStore.js';
import { buildCancelMessages, type SocketManager } from '../infrastructure/websocket/index.js';
import type { CliExecutionOwnerService, LiveCliExecutionOwner } from '../utils/cli-process-ownership.js';
import {
  emitQueueUpdated,
  enrichQueueEntries,
  isPublicQueueEntry,
  projectPublicQueueEntry,
} from '../utils/queue-enrichment.js';
import { resolveUserId } from '../utils/request-identity.js';
import { requestWindowsProviderFinalizationStop } from '../utils/windows-provider-host.js';
import { type LiveExecutionCandidate, registerActiveExecutionRoutes } from './active-execution-routes.js';
import { commitRecoveredFailedResponse } from './callback-a2a-trigger.js';
import { getMultiMentionOrchestrator } from './callback-multi-mention-routes.js';
import { registerCollectiveReplyRecovery } from './collective-reply-recovery.js';
import { resolveQueueAuthorIntentByCatId } from './message-disposition-admission.js';
import { nativeControlReceiptHooks, nativeQueueControlCommand } from './native-control-receipts.js';
import { registerQueueRoutingRecovery } from './queue-routing-recovery.js';
import { closeExecutionChildTurns, type ExecutionTurnClosureDeps, STOP_RESPONSE_REASON } from './queue-turn-closure.js';
import { admitThreadParticipants } from './thread-participant-admission.js';

interface ManagedCommandWakeRecoveryLike {
  retireCarrier(messageIds: readonly string[], reason: 'withdrawn'): Promise<number>;
  retireThread(
    threadId: string,
    userId: string,
    reason: 'force_reset',
  ): Promise<{ retired: number; messageIds: string[] }>;
}

export interface QueueRoutesOptions {
  controlReceipts?: () => NativeControlReceiptPort | undefined;
  threadStore: IThreadStore;
  invocationQueue: InvocationQueue;
  queueProcessor: QueueProcessor;
  ordinaryTaskHandoffs?: Pick<OrdinaryTaskHandoffService, 'describeQueuedWait' | 'recheckQueuedHandoff'>;
  invocationTracker: InvocationTrackerLike;
  /** Exact concrete provider carrier used by active-turn delivery surfaces. */
  resolveCarrierCapability?: (catId: CatId) => FreshnessCarrierCapability | undefined;
  /** Current roster availability, rechecked when a Steer plan is committed. */
  isCatAvailable?: (catId: CatId) => boolean;
  /** Shared owner-aware session lock released by explicit terminal actions. */
  agentSessionMutex?: AgentSessionMutexLike;
  socketManager: SocketManager;
  /** MessageStore supplies History preview/lifecycle truth; Queue withdrawal never deletes author history. */
  messageStore?: IMessageStore;
  /** F194 Phase B: canonical liveness read source. When omitted, GET /queue's activeInvocations
   *  falls back to legacy tracker-only enumeration for backward compat in tests. */
  invocationRecordStore?: IInvocationRecordStore;
  /** F117 KD-21: the streamed body a response R settles with when a stop ends it outside its route. */
  draftStore?: IDraftStore;
  /** Durable child turns: the KD-21 ledger, and a running child standing in for an owner no snapshot can verify. */
  turnExecutionStore?: Pick<
    ITurnExecutionStore,
    | 'get'
    | 'listByParent'
    | 'transitionTerminal'
    | 'clearResponsePending'
    | 'listResponsePending'
    | 'recordUserStopRequested'
  > &
    Partial<Pick<ITurnExecutionStore, 'listRunningByUser'>>;
  /** Existing managed-wake receipt owner; late-bound after delivery composition. */
  getManagedCommandWakeRecovery?: () => ManagedCommandWakeRecoveryLike | undefined;
  /** F295: existing durable task truth used only to project active managed commands. */
  dynamicTaskStore?: Pick<DynamicTaskStore, 'getAll'>;
  /**
   * F297 AC-D3: the one composition service. Supplying it lets the 4s project scan reuse the
   * same sparse candidate algorithm as Sidebar without rereading managed-command truth twice.
   */
  activeExecutionService?: {
    buildLiveCandidateSnapshot(userId: string): Promise<{ threadIds: readonly string[]; complete: boolean }>;
  };
  /** Durable OS owner truth used when the in-memory tracker handle is gone. */
  cliExecutionOwnerService?: CliExecutionOwnerService;
  /**
   * F048 Phase C: false while startup recovery is still settling the executions the previous
   * process left. Those belong to startup recovery, which ends them as `process_restart` and wakes
   * the interrupted cats. A Hub read in that window must not end them first as an owner loss.
   */
  isStartupRecoveryComplete?: () => boolean;
  /**
   * #1838: Stop of one execution whose provider started and whose stop is unconfirmed. It ends the
   * execution only with an exact stop proof (the Windows API job it belonged to verifiably closed);
   * otherwise it names why it could not, and the execution keeps its occupancy.
   */
  stopUnconfirmedProvider?: (
    record: TurnExecutionRecord,
  ) => Promise<{ stopped: true; record: TurnExecutionRecord } | { stopped: false; reason: string }>;
  /**
   * #1838: the first of these executions that a Windows host job or its exact controller API still
   * owns. No uncontrollable failure may be written over a live owner; an unknown is not one.
   */
  findWindowsLiveOwner?: (records: readonly TurnExecutionRecord[]) => Promise<{ invocationId: string } | undefined>;
}

function liveExecutionCandidateKey(candidate: Pick<LiveExecutionCandidate, 'catId' | 'executionId'>): string {
  return `${candidate.catId}\u0000${candidate.executionId ?? ''}`;
}

interface ProcessOwnerSnapshot {
  readonly owners: readonly LiveCliExecutionOwner[];
  readonly complete: boolean;
}

const processOwnerSnapshotByRequest = new WeakMap<FastifyRequest, Promise<ProcessOwnerSnapshot>>();
const CONTROL_PLANE_RETRY_ATTEMPTS = 3;
const CONTROL_PLANE_RETRY_DELAY_MS = 50;

type ExecutionFailureReason = 'control_plane_unavailable' | 'execution_owner_lost';

function executionFailureExplanation(reason: ExecutionFailureReason): string {
  return reason === 'control_plane_unavailable' ? '执行控制面不可用' : '执行进程归属已丢失';
}

async function waitForControlPlaneRetry(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, CONTROL_PLANE_RETRY_DELAY_MS));
}

async function processOwnerSnapshotForRequest(
  request: FastifyRequest,
  service: CliExecutionOwnerService | undefined,
): Promise<ProcessOwnerSnapshot> {
  if (!service) return { owners: [], complete: true };
  const cached = processOwnerSnapshotByRequest.get(request);
  if (cached) return cached;
  const pending = service
    .listLive()
    .then((snapshot) => ({ owners: snapshot.owners, complete: snapshot.complete }))
    .catch((err) => {
      request.log.warn({ err }, 'CLI execution owner snapshot unavailable; active execution scan will fail open');
      return { owners: [], complete: false };
    });
  processOwnerSnapshotByRequest.set(request, pending);
  return pending;
}

async function retryProcessOwnerSnapshot(
  request: FastifyRequest,
  service: CliExecutionOwnerService | undefined,
): Promise<ProcessOwnerSnapshot> {
  if (!service) return { owners: [], complete: true };
  let latest = await processOwnerSnapshotForRequest(request, service);
  for (let attempt = 1; !latest.complete && attempt < CONTROL_PLANE_RETRY_ATTEMPTS; attempt += 1) {
    await waitForControlPlaneRetry();
    try {
      const snapshot = await service.listLive();
      latest = { owners: snapshot.owners, complete: snapshot.complete };
    } catch (err) {
      request.log.warn({ err, attempt }, 'CLI execution owner retry failed');
      latest = { owners: [], complete: false };
    }
  }
  processOwnerSnapshotByRequest.set(request, Promise.resolve(latest));
  return latest;
}

function projectCanonicalLiveCandidate(
  threadId: string,
  fallbackUserId: string,
  candidate: ActiveInvocationProjection,
  tracker: InvocationTrackerLike,
  queueProcessor: QueueRoutesOptions['queueProcessor'],
): LiveExecutionCandidate {
  const ownerUserId = tracker.getUserId(threadId, candidate.catId) ?? fallbackUserId;
  const trackerExecutionId = tracker.getExecutionId?.(threadId, candidate.catId);
  const tracked = candidate.executionId && trackerExecutionId === candidate.executionId;
  const preparing =
    tracked && queueProcessor.isPreparingExecution?.(threadId, candidate.catId, ownerUserId, trackerExecutionId);
  const append = projectLifecycleAppendCapability({
    threadId,
    userId: fallbackUserId,
    targetId: candidate.catId,
    activeRun: candidate.activeRun,
    invocationTracker: tracker,
  });
  return {
    ...candidate,
    ...(candidate.turnInvocationId ? { invocationId: candidate.turnInvocationId } : {}),
    ownerUserId,
    controlSource: tracked ? 'tracker' : 'unavailable',
    ...(preparing ? { preparing: true } : {}),
    ...(append.available ? { inputCapabilities: { append: append.capability } } : {}),
  };
}

async function resolveLiveExecutionCandidates(
  threadId: string,
  userId: string,
  request: FastifyRequest,
  opts: QueueRoutesOptions,
): Promise<LiveExecutionCandidate[]> {
  // F117 KD-23: one owner snapshot per request. The classifier weighs running children against it,
  // and the same owners become process-owned candidates below.
  const processOwnerSnapshot = await processOwnerSnapshotForRequest(request, opts.cliExecutionOwnerService);
  const canonical = await resolveActiveInvocations(
    threadId,
    userId,
    opts.invocationTracker,
    opts.invocationRecordStore,
    opts.messageStore ? responseStatusFromMessages(opts.messageStore) : undefined,
    opts.turnExecutionStore,
    request.log,
    opts.cliExecutionOwnerService ? processOwnerSnapshot : undefined,
  );
  const byExecution = new Map<string, LiveExecutionCandidate>();
  for (const candidate of canonical) {
    const projected = projectCanonicalLiveCandidate(
      threadId,
      userId,
      candidate,
      opts.invocationTracker,
      opts.queueProcessor,
    );
    byExecution.set(liveExecutionCandidateKey(projected), projected);
  }
  for (const owner of processOwnerSnapshot.owners) {
    if (owner.threadId !== threadId) continue;
    const candidate: LiveExecutionCandidate = {
      catId: owner.catId,
      startedAt: owner.startedAt,
      executionId: owner.executionId,
      invocationId: owner.invocationId,
      ownerUserId: owner.userId,
      controlSource: processOwnerSnapshot.complete ? 'process_owner' : 'unavailable',
    };
    const key = liveExecutionCandidateKey(candidate);
    byExecution.delete(liveExecutionCandidateKey({ catId: owner.catId }));
    const existing = byExecution.get(key);
    byExecution.set(
      key,
      existing?.controlSource === 'tracker'
        ? { ...candidate, ...existing, invocationId: owner.invocationId }
        : { ...existing, ...candidate },
    );
  }
  return [...byExecution.values()];
}

async function retireWithdrawnManagedWake(opts: QueueRoutesOptions, entry: QueueEntry): Promise<void> {
  const recovery = opts.getManagedCommandWakeRecovery?.();
  if (!recovery) return;
  await recovery.retireCarrier(queueEntryMessageIds(entry), 'withdrawn');
}

const moveBodySchema = z.object({
  direction: z.enum(['up', 'down']),
});

const steerBodySchema = z
  .object({
    mode: z.literal('immediate').optional(),
    targetCatId: z.string().min(1).optional(),
  })
  .strict();

const continueBodySchema = z.object({ targetCatId: z.string().min(1) }).strict();

const steerTargetsBodySchema = z
  .object({
    sourceRecordId: z.string().min(1),
    observedPendingTargetIds: z.array(z.string().min(1)),
    targets: z
      .array(
        z
          .object({
            targetCatId: z.string().min(1),
            strategy: z.enum(['guide_reply', 'interrupt_reply']),
            membershipAtOpen: z.enum(['member', 'admit']),
          })
          .strict(),
      )
      .min(1)
      .superRefine((targets, context) => {
        const seen = new Set<string>();
        for (const target of targets) {
          if (seen.has(target.targetCatId)) {
            context.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate target: ${target.targetCatId}` });
          }
          seen.add(target.targetCatId);
        }
      }),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.observedPendingTargetIds).size !== value.observedPendingTargetIds.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate observed pending target' });
    }
  });

const appendBodySchema = z
  .object({
    expectedQueueRevision: z.string().min(1),
    expectedRuns: z
      .array(
        z
          .object({
            targetId: z.string().min(1),
            invocationId: z.string().min(1),
            responseMessageId: z.string().min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

function projectQueueStartResult(result: { started: boolean; entry?: QueueEntry }) {
  return result.entry && isPublicQueueEntry(result.entry)
    ? { ...result, entry: projectPublicQueueEntry(result.entry) }
    : { started: result.started };
}

async function cancelUnpublishedQueueSource(messageStore: IMessageStore | undefined, messageId: string): Promise<void> {
  const source = await messageStore?.getById(messageId);
  // Queue owns only future work. Published speech and existing delivery refs
  // remain History even when the owner withdraws its remaining Queue target.
  if (source && (isTimelinePublished(source) || source.lifecycle?.dispatchRefs?.length)) return;
  await messageStore?.markCanceled(messageId);
}

/**
 * Auth + ownership guard.
 * Returns { userId, thread } or sends error reply and returns null.
 */
async function guardThreadOwnership(
  request: FastifyRequest,
  reply: FastifyReply,
  threadStore: IThreadStore,
  threadId: string,
): Promise<{ userId: string; thread: Thread } | null> {
  const userId = resolveUserId(request, {});
  if (!userId) {
    reply.status(401);
    reply.send({ error: 'Identity required', code: 'AUTH_REQUIRED' });
    return null;
  }

  const thread = await threadStore.get(threadId);
  if (!thread) {
    reply.status(404);
    reply.send({ error: '对话不存在', code: 'THREAD_NOT_FOUND' });
    return null;
  }

  // Default thread (createdBy='system') is public — any authenticated user can access
  if (thread.createdBy !== 'system' && thread.createdBy !== userId) {
    reply.status(403);
    reply.send({ error: '无权访问此对话的队列', code: 'FORBIDDEN' });
    return null;
  }

  return { userId, thread };
}

export const queueRoutes: FastifyPluginAsync<QueueRoutesOptions> = async (app, opts) => {
  const { threadStore, invocationQueue, queueProcessor, invocationTracker, socketManager, messageStore } = opts;
  const enrichQueue = (entries: QueueEntry[]) => enrichQueueEntries(entries, messageStore, queueProcessor.queueRetryAt);
  registerCollectiveReplyRecovery(app, opts, (request, reply, threadId) =>
    guardThreadOwnership(request, reply, threadStore, threadId),
  );
  registerQueueRoutingRecovery(app, opts, (request, reply, threadId) =>
    guardThreadOwnership(request, reply, threadStore, threadId),
  );
  const sessionLocks = opts.agentSessionMutex ?? agentSessionMutex;
  const releaseAgentSessionLocks = (
    scope: { threadId: string; userId: string; catId?: string },
    request: FastifyRequest,
    reason: 'steer' | 'cancel' | 'force-reset',
    preserveHolderExecutionIds: readonly string[] = [],
  ) => {
    const result = sessionLocks.forceReleaseByScope(scope, { preserveHolderExecutionIds });
    if (result.releasedHolders > 0 || result.rejectedWaiters > 0) {
      request.log.warn(
        { event: 'agent_session_mutex_force_release', reason, scope, ...result },
        'Released stuck agent session locks after terminal action',
      );
    }
    return result;
  };
  const releaseSlotUnlessExecutionOwnsRetirement = (threadId: string, catId: string): void => {
    // A QueueProcessor execute promise must retain its reservation until its
    // finally path records the cancellation and drains the next row. Releasing
    // it here makes that completion stale and strands following Queue work.
    if (!queueProcessor.hasProcessingSlotReservation(threadId, catId)) {
      queueProcessor.releaseSlot(threadId, catId);
    }
  };
  // Durable repair may await while another invocation owns this cat's local
  // settlement. Never retire that producer's locks or reservation for an older run.
  const hasReplacementProducer = (threadId: string, catId: string, executionId: string): boolean =>
    queueProcessor.hasProcessingSlotReservation(threadId, catId) &&
    !queueProcessor.hasProcessingSlotReservation(threadId, catId, executionId);
  /**
   * Whether this run may still produce its R for one cat by evidence the routes' own R claims
   * (`ResponseProducerRegistry`, read by the closure first) do not cover. A stop then writes neither
   * the run's turns nor R. A source that cannot answer counts as a yes:
   * - an active tracker slot of this exact run: its route is running;
   * - a live CLI owner of this exact run, thread, owner and cat in a complete owner snapshot, unless
   *   the caller terminated that owner itself and holds the stop proof.
   * A canceled tombstone or a Queue reservation is not asked: either can outlive the route (the
   * tombstone until the slot is reused, the reservation while teardown is unconfirmed) or be gone
   * before it (Steer and per-cat cancel release the reservation early). The registry is exact.
   */
  const runMayStillProduce = async (
    run: { threadId: string; userId: string; catId: string; executionId: string; request: FastifyRequest },
    proof: { ownerStopped?: boolean } = {},
  ): Promise<boolean> => {
    const { threadId, userId, catId, executionId } = run;
    if (invocationTracker.getExecutionId?.(threadId, catId) === executionId) return true;
    if (proof.ownerStopped) return false;
    const owners = await processOwnerSnapshotForRequest(run.request, opts.cliExecutionOwnerService);
    return (
      !owners.complete ||
      owners.owners.some(
        (owner) =>
          owner.executionId === executionId &&
          owner.threadId === threadId &&
          owner.userId === userId &&
          owner.catId === catId,
      )
    );
  };
  const turnClosureDeps: ExecutionTurnClosureDeps = {
    ...(messageStore ? { messageStore } : {}),
    ...(opts.draftStore ? { draftStore: opts.draftStore } : {}),
    ...(opts.turnExecutionStore ? { turnExecutionStore: opts.turnExecutionStore } : {}),
    ...(opts.invocationRecordStore ? { invocationRecordStore: opts.invocationRecordStore } : {}),
    commitFailedResponse: (response, patch) =>
      commitRecoveredFailedResponse(
        { socketManager, ...(messageStore ? { messageStore } : {}), invocationQueue, queueProcessor, log: app.log },
        response,
        patch,
      ),
    emit: (userId, message) => emitLifecycleMessageUpdated(socketManager, userId, message),
  };
  // The parent run ends only once no sibling cat of it is still active (tracker or
  // process owner), behind a running fence; `fence_lost` means another writer ended it.
  const terminalizeParentUnlessSiblingActive = async (
    input: { threadId: string; userId: string; catId: string; executionId: string; request: FastifyRequest },
    record: InvocationRecord | null,
    terminal: { status: 'failed' | 'canceled'; error?: string },
  ): Promise<'terminalized' | 'skipped' | 'fence_lost'> => {
    const siblingCatIds = (record?.targetCats ?? []).filter((catId) => catId !== input.catId);
    const ownerSnapshot = await processOwnerSnapshotForRequest(input.request, opts.cliExecutionOwnerService);
    const siblingStillActive = siblingCatIds.some(
      (catId) =>
        invocationTracker.has(input.threadId, catId) ||
        ownerSnapshot.owners.some(
          (owner) =>
            owner.executionId === input.executionId &&
            owner.threadId === input.threadId &&
            owner.userId === input.userId &&
            owner.catId === catId,
        ),
    );
    if (!opts.invocationRecordStore || record?.status !== 'running' || siblingStillActive) return 'skipped';
    const updated = await opts.invocationRecordStore.update(input.executionId, {
      status: terminal.status,
      ...(terminal.error ? { error: terminal.error } : {}),
      expectedStatus: 'running',
    });
    return updated ? 'terminalized' : 'fence_lost';
  };

  const preemptSteerTarget = async (
    threadId: string,
    userId: string,
    steerCatId: string,
    reservedEntryId: string,
    request: FastifyRequest,
  ): Promise<{ ok: true; deferred: boolean } | { ok: false; status: 409 | 503; error: string; code: string }> => {
    if (invocationTracker.has(threadId, steerCatId)) {
      const activeUserId = invocationTracker.getUserId(threadId, steerCatId);
      if (activeUserId && activeUserId !== userId) {
        return { ok: false, status: 409, error: '当前有其他用户的调用在执行，无法立即执行', code: 'INVOCATION_ACTIVE' };
      }
      const previousExecutionId = invocationTracker.getExecutionId?.(threadId, steerCatId);
      const waitForProducer =
        previousExecutionId !== undefined &&
        queueProcessor.hasProcessingSlotReservation(threadId, steerCatId, previousExecutionId);
      const cancelResult = invocationTracker.cancel(threadId, steerCatId, userId, 'preempted');
      releaseAgentSessionLocks(
        { threadId, userId, catId: steerCatId },
        request,
        'steer',
        cancelResult.executionIds ?? [],
      );
      if (cancelResult.cancelled) {
        const scopedResult = { ...cancelResult, catIds: [steerCatId] };
        for (const message of buildCancelMessages(scopedResult)) {
          socketManager.broadcastAgentMessage(message, threadId);
        }
      }
      getMultiMentionOrchestrator().abortBySlot(threadId, steerCatId as CatId);
      if (!cancelResult.cancelled && invocationTracker.has(threadId, steerCatId)) {
        return { ok: false, status: 409, error: '当前调用无法取消，无法立即执行', code: 'INVOCATION_CANCEL_FAILED' };
      }
      if (waitForProducer) {
        // Register before yielding, so the exact producer hands off even during the durable restore.
        const deferred = await queueProcessor.deferClaimedSteer(
          threadId,
          userId,
          reservedEntryId,
          steerCatId,
          previousExecutionId,
        );
        return { ok: true, deferred };
      }
      queueProcessor.releaseSlot(threadId, steerCatId);
      return { ok: true, deferred: false };
    }

    releaseAgentSessionLocks({ threadId, userId, catId: steerCatId }, request, 'steer');
    const inflight = invocationQueue.findProcessingByCat(threadId, steerCatId, reservedEntryId);
    if (inflight && queueEntryOwnerId(inflight) !== userId) {
      return { ok: false, status: 409, error: '当前有其他用户的调用在执行，无法立即执行', code: 'INVOCATION_ACTIVE' };
    }
    if (!inflight) {
      return { ok: true, deferred: false };
    }

    // A tracker-less processing entry is in the create→startAll window. Install
    // a retirement barrier before awaiting durable terminalization; the old
    // coroutine loses its reservation immediately, while the complete group
    // remains visible and recoverable until every durable projection closes.
    const retirement = await queueProcessor.retirePrestartProcessingGroup(threadId, steerCatId, userId);
    if (retirement === 'state_changed') {
      return { ok: false, status: 409, error: '启动中的队列状态已变化，请重试', code: 'PRESTART_STATE_CHANGED' };
    }
    if (retirement === 'terminalization_failed') {
      return {
        ok: false,
        status: 503,
        error: '旧队列条目的持久终态未完全写入，请重试',
        code: 'PRESTART_TERMINALIZATION_FAILED',
      };
    }
    // Durable retirement committed and released the old barrier. The route can
    // now atomically claim its already-persisted exact reservation in this turn.
    return { ok: true, deferred: false };
  };

  const failUncontrollableInvocation = async (
    input: {
      threadId: string;
      userId: string;
      catId: string;
      executionId: string;
      invocationId?: string;
      request: FastifyRequest;
      reason?: ExecutionFailureReason;
    },
    retirePending = snapshotPendingPrivateStop(input.threadId, input.userId, [input.catId]),
  ): Promise<{
    reconciled: boolean;
    controlPlaneUnavailable?: boolean;
    error?: string;
    code?: 'PROVIDER_LIVE_OWNER';
  }> => {
    if (!messageStore || !opts.invocationRecordStore) {
      throw new Error('durable execution failure stores are unavailable');
    }
    const failedAt = Date.now();
    const failureReason = input.reason ?? 'control_plane_unavailable';
    const childExecutions = opts.turnExecutionStore
      ? (await opts.turnExecutionStore.listByParent(input.executionId)).filter(
          (child) => child.threadId === input.threadId && child.userId === input.userId && child.catId === input.catId,
        )
      : [];
    // #1838: an owner the CLI snapshot cannot list may still be a live Windows host or its API. Its
    // execution is not lost: nothing is written, and the caller reports the exact owner.
    const liveOwner = await opts.findWindowsLiveOwner?.(childExecutions);
    if (liveOwner)
      return {
        reconciled: false,
        // The existing refusal contract: the Stop routes answer 503 with this exact reason.
        controlPlaneUnavailable: true,
        error: `原执行仍有存活的 owner，保留执行占用（invocationId=${liveOwner.invocationId}）`,
        code: 'PROVIDER_LIVE_OWNER',
      };
    // KD-21: the turn ends first, which enters it in the response-pending ledger atomically; its R
    // settles next, so a settlement that fails here is retried by the next startup.
    const { responseTerminalized, deferredToProducer } = await closeExecutionChildTurns(turnClosureDeps, {
      threadId: input.threadId,
      userId: input.userId,
      catId: input.catId,
      executionId: input.executionId,
      ...(input.invocationId ? { invocationId: input.invocationId } : {}),
      status: 'failed',
      reason: failureReason,
      endedAt: failedAt,
      explanation: executionFailureExplanation(failureReason),
    });
    if (deferredToProducer) {
      // A route of this process still commits this run's R and ends its turns and parent itself;
      // failing any of them here would race it. Only the user's Stop of pending notices is kept.
      await retirePending();
      return { reconciled: false };
    }

    const inflight = invocationQueue.findProcessingByCat(input.threadId, input.catId);
    if (!responseTerminalized && inflight && !hasReplacementProducer(input.threadId, input.catId, input.executionId)) {
      if (queueEntryOwnerId(inflight) !== input.userId) throw new Error('pre-start execution owner changed');
      const outcome = await queueProcessor.failPrestartProcessingGroup(
        input.threadId,
        input.catId,
        input.userId,
        failureReason,
      );
      if (outcome !== 'retired') throw new Error(`pre-start failure terminalization ${outcome}`);
    }

    const record = await opts.invocationRecordStore.get(input.executionId);
    const parent = await terminalizeParentUnlessSiblingActive(input, record, {
      status: 'failed',
      error: failureReason,
    });
    if (parent === 'fence_lost') throw new Error('control-plane failure parent terminalization lost its running fence');

    await retirePending();
    if (!hasReplacementProducer(input.threadId, input.catId, input.executionId)) {
      releaseAgentSessionLocks(
        { threadId: input.threadId, userId: input.userId, catId: input.catId },
        input.request,
        'cancel',
      );
      if (queueProcessor.canReleaseSlotForUser(input.threadId, input.catId, input.userId)) {
        queueProcessor.releaseSlot(input.threadId, input.catId);
      }
    }
    // Durable repair owns this failed Host terminal. It does not claim that
    // an unavailable native control plane confirmed successful cancellation.
    socketManager.broadcastAgentMessage(
      {
        type: 'done',
        catId: createCatId(input.catId),
        invocationId: input.executionId,
        ...(input.invocationId ? { turnInvocationId: input.invocationId } : {}),
        errorCode: failureReason,
        isFinal: true,
        timestamp: Date.now(),
      },
      input.threadId,
    );
    return { reconciled: true };
  };

  // Tracker-owned executions capture their Stop synchronously from the abort
  // signal. These controls also cover process-only and already-orphaned owners.
  const snapshotPendingPrivateStop = (threadId: string, userId: string, catIds?: readonly string[]) => {
    const pending = capturePendingPrivateTargets(invocationQueue.list(threadId, userId), catIds);
    return async () => {
      try {
        for (const [catId, entryIds] of pending)
          await queueProcessor.retirePendingPrivateInputs(threadId, userId, catId, entryIds);
      } catch (cause) {
        throw Object.assign(new Error('后台通知的停止状态未能保存，请重试停止', { cause }), {
          statusCode: 503,
          code: 'PRIVATE_STOP_RETIREMENT_FAILED',
        });
      }
    };
  };

  /**
   * terminateExact proved every provider tree of this (run, cat) gone, so its child turns end
   * with that proof and their R settle as canceled — unless a route of this process still claims
   * R (`ResponseProducerRegistry`). A tracker Stop or a Steer leaves that route finishing while its
   * tree exits, so a second Stop can resolve to the process owner and land here; the route still
   * commits R and ends its parent, so only the stopped turn's proof is recorded.
   * A turn terminal that cannot be written throws; an R that cannot settle is left for a recovery
   * retry, since the stop itself is complete.
   */
  const closeStoppedProcessTurns = async (
    owner: { executionId: string; invocationId: string; threadId: string; catId: string; userId: string },
    request: FastifyRequest,
  ): Promise<void> => {
    const stoppedAt = Date.now();
    const record = (await opts.invocationRecordStore?.get(owner.executionId)) ?? null;
    const closure = await closeExecutionChildTurns(turnClosureDeps, {
      ...owner,
      status: 'canceled',
      reason: STOP_RESPONSE_REASON.userStop,
      endedAt: stoppedAt,
      providerTeardownAt: stoppedAt,
      producerMayRemain: () => runMayStillProduce({ ...owner, request }, { ownerStopped: true }),
      onSettlementError: (invocationId, err) =>
        request.log.error({ err, ...owner, invocationId }, 'stopped turn response left for recovery retry'),
    });
    if (closure.deferredToProducer) return;
    const stranded = closure.unknownInvocationIds.filter((id) => closure.unsettledInvocationIds.includes(id));
    if (stranded.length > 0) {
      // No turn record holds these turns' R pending, so no recovery pass would retry it. The run stays
      // unfinished rather than looking closed over a processing R.
      request.log.warn({ ...owner, unknownInvocationIds: stranded }, 'stopped turn R left processing; run unfinished');
      return;
    }
    await terminalizeParentUnlessSiblingActive({ ...owner, request }, record, { status: 'canceled' });
  };

  const cancelProcessOwnedInvocation = async (input: {
    threadId: string;
    userId: string;
    catId: string;
    executionId: string;
    invocationId: string;
    ownerUserId?: string;
    request: FastifyRequest;
  }): Promise<{
    cancelled: boolean;
    reconciled?: boolean;
    controlPlaneUnavailable?: boolean;
    error?: string;
    code?: string;
  }> => {
    const executionOwner = {
      executionId: input.executionId,
      invocationId: input.invocationId,
      threadId: input.threadId,
      catId: input.catId,
      userId: input.ownerUserId ?? input.userId,
    };
    const retirePending = snapshotPendingPrivateStop(input.threadId, executionOwner.userId, [input.catId]);
    let processResult = await opts.cliExecutionOwnerService?.terminateExact(executionOwner);
    for (
      let attempt = 1;
      processResult && (!processResult.complete || !processResult.stopped) && attempt < CONTROL_PLANE_RETRY_ATTEMPTS;
      attempt += 1
    ) {
      await waitForControlPlaneRetry();
      processResult = await opts.cliExecutionOwnerService?.terminateExact(executionOwner);
    }
    if (!processResult?.complete || !processResult.stopped) {
      try {
        const failed = await failUncontrollableInvocation({ ...input, invocationId: input.invocationId });
        if (!failed.reconciled) return { cancelled: false, ...failed };
        return { cancelled: false, reconciled: true };
      } catch (err) {
        input.request.log.error({ err, ...executionOwner }, 'failed to persist control-plane failure terminal');
        return { cancelled: false, controlPlaneUnavailable: true };
      }
    }
    await retirePending();
    // The request already resolved this exact live owner. A zero-signal result
    // means it exited in the snapshot-to-signal race; cancellation is
    // idempotently complete and its durable child truth still needs closing.
    try {
      await closeStoppedProcessTurns(executionOwner, input.request);
    } catch (err) {
      input.request.log.error({ err, ...executionOwner }, 'controlled stop proof could not be committed');
      return { cancelled: false, controlPlaneUnavailable: true };
    }
    if (!hasReplacementProducer(input.threadId, input.catId, input.executionId)) {
      releaseAgentSessionLocks(
        { threadId: input.threadId, userId: executionOwner.userId, catId: input.catId },
        input.request,
        'cancel',
        [input.executionId],
      );
    }
    // terminateExact completed and durable child terminalization succeeded;
    // no live provider remains to publish this exact execution's terminal.
    socketManager.broadcastAgentMessage(
      {
        type: 'done',
        catId: createCatId(input.catId),
        invocationId: input.executionId,
        turnInvocationId: input.invocationId,
        errorCode: 'cancelled',
        isFinal: true,
        timestamp: Date.now(),
      },
      input.threadId,
    );
    return { cancelled: true };
  };

  const cancelTrackedInvocation = (input: {
    threadId: string;
    userId: string;
    catId: string;
    request: FastifyRequest;
  }): { cancelled: boolean } => {
    const cancelResult = invocationTracker.cancel(input.threadId, input.catId, input.userId, 'user_cancel');
    releaseAgentSessionLocks(
      { threadId: input.threadId, userId: input.userId, catId: input.catId },
      input.request,
      'cancel',
      cancelResult.executionIds ?? [],
    );
    if (cancelResult.cancelled) {
      for (const message of buildCancelMessages({ ...cancelResult, catIds: [input.catId] })) {
        socketManager.broadcastAgentMessage(message, input.threadId);
      }
      releaseSlotUnlessExecutionOwnsRetirement(input.threadId, input.catId);
    }
    return { cancelled: cancelResult.cancelled };
  };

  /**
   * #1838: a member whose provider started and whose stop is unconfirmed ends only with an exact stop
   * proof. Every such child of this execution is stopped through that proof; the first one that cannot
   * be names the reason, and the caller then keeps the execution and its occupancy. A child that
   * already ended but whose reply is still owed settles here too, so a retry of the same Stop closes
   * that reply instead of reporting a success it did not reach. Null means nothing is left.
   */
  const refuseUnconfirmedProviderStop = async (input: {
    threadId: string;
    userId: string;
    catId: string;
    executionId: string;
    request: FastifyRequest;
    publishResponse?: boolean;
  }): Promise<{
    error: string;
    code: 'PROVIDER_TEARDOWN_UNCONFIRMED' | 'EXECUTION_RESPONSE_SETTLEMENT_FAILED';
  } | null> => {
    const inScope = (child: TurnExecutionRecord) =>
      child.parentInvocationId === input.executionId &&
      child.threadId === input.threadId &&
      child.userId === input.userId &&
      child.catId === input.catId;
    const children = ((await opts.turnExecutionStore?.listByParent(input.executionId)) ?? []).filter(inScope);
    const owed = ((await opts.turnExecutionStore?.listResponsePending?.()) ?? []).filter(inScope);
    // A terminal child can still have a live route committing R. Its mutex and Queue occupancy
    // belong to that producer too; check the pending ledger even if the parent index lost it.
    if ([...children, ...owed].some((child) => responseProducers.has(child.invocationId))) {
      return { error: '原执行仍有路由在写入，保留执行占用', code: 'PROVIDER_TEARDOWN_UNCONFIRMED' };
    }
    const responsePending = new Map(owed.map((child) => [child.invocationId, child]));
    const unconfirmed = children.filter((child) => child.status === 'running' && hasUnconfirmedProviderTeardown(child));
    for (const child of unconfirmed) {
      let stop: Awaited<ReturnType<NonNullable<QueueRoutesOptions['stopUnconfirmedProvider']>>>;
      try {
        stop = opts.stopUnconfirmedProvider
          ? await opts.stopUnconfirmedProvider(child)
          : { stopped: false, reason: 'no_stop_proof' };
      } catch (err) {
        input.request.log.error({ err, invocationId: child.invocationId }, 'stop proof could not be committed');
        stop = { stopped: false, reason: 'stop_proof_unavailable' };
      }
      if (stop.stopped) {
        responsePending.set(stop.record.invocationId, stop.record);
        continue;
      }
      // Without a stop proof, only positive proof of a live owner keeps the execution: a host job
      // still present or its exact controller alive, or this exact child in the CLI owner snapshot.
      const snapshot = await retryProcessOwnerSnapshot(input.request, opts.cliExecutionOwnerService);
      const liveOwner =
        snapshot.owners.some((owner) => owner.invocationId === child.invocationId) ||
        (await opts.findWindowsLiveOwner?.([child])) !== undefined;
      if (liveOwner)
        return { error: `原执行停止尚未确认，保留执行占用（${stop.reason}）`, code: 'PROVIDER_TEARDOWN_UNCONFIRMED' };
      // #1849: an unknown or unlinked one is canceled through its owner path; its physical exit stays
      // unknown, so no teardown is written. Its R settles from the ledger below.
      const ended = await opts.turnExecutionStore?.transitionTerminal(child.invocationId, {
        status: 'canceled',
        endedAt: Date.now(),
        terminalReason: 'user_cancel',
      });
      if (!ended?.record || ended.record.status === 'running')
        return { error: '原执行终态未能写入，请重试', code: 'EXECUTION_RESPONSE_SETTLEMENT_FAILED' };
      responsePending.set(ended.record.invocationId, ended.record);
    }
    // The KD-21 ledger is the authority on which R is still owed: it holds every ended child of this
    // execution whose reply never committed, whether the proof above just ended it or an earlier
    // attempt failed after ending it. Settling from there makes the retry complete the same reply.
    // Only a canceled turn is a Stop's to settle, and it settles as canceled. A turn of the same
    // execution that ended any other way keeps its own outcome and its own settlement.
    // The successful terminal transitions above atomically add their returned records to KD-21.
    // Combine those with the initial ledger snapshot without another global census per child.
    for (const child of [...responsePending.values()].filter((record) => record.status === 'canceled')) {
      try {
        await settleStoppedChildResponse(child, input);
      } catch (err) {
        input.request.log.error(
          { err, invocationId: child.invocationId },
          'stopped execution response could not be settled',
        );
        return {
          error: `原执行已停止，但原回复未能结算，请重试（${String(err)}）`,
          code: 'EXECUTION_RESPONSE_SETTLEMENT_FAILED',
        };
      }
    }
    return null;
  };

  /**
   * #1838: the exact (parent, cat) scopes a Stop entry must reach although the parent record no longer
   * runs. An older cancel/reset could end the parent and leave a started child running with its stop
   * unconfirmed; admission reads children by user and still refuses its role. A Stop that then ended
   * such a child but could not commit its reply leaves it only on the KD-21 ledger, so a retry finds it
   * there. Only canceled turns qualify: a turn that finished on its own keeps its own settlement.
   */
  const endedParentStopScopes = async (threadId: string, userId: string) => {
    const runningParents = new Set(
      ((await opts.invocationRecordStore?.listRunningByThread(threadId, userId)) ?? []).map((record) => record.id),
    );
    const running = (await opts.turnExecutionStore?.listRunningByUser?.(userId)) ?? [];
    const owed = (await opts.turnExecutionStore?.listResponsePending?.()) ?? [];
    const scopes = [
      ...running.filter((child) => child.status === 'running' && hasUnconfirmedProviderTeardown(child)),
      ...owed.filter((child) => child.status === 'canceled'),
    ].flatMap((child) => {
      const executionId = child.parentInvocationId;
      return executionId && !runningParents.has(executionId) && child.threadId === threadId && child.userId === userId
        ? [{ executionId, catId: child.catId as string }]
        : [];
    });
    return [...new Map(scopes.map((scope) => [`${scope.executionId}\u0000${scope.catId}`, scope])).values()];
  };

  /**
   * KD-21: the child's terminal transition already ended its turn, so R settles from what it
   * streamed, keeping the live body and clearing the draft and its pending ledger entry.
   */
  const settleStoppedChildResponse = async (
    child: TurnExecutionRecord,
    input: { threadId: string; userId: string; request: FastifyRequest; publishResponse?: boolean },
  ): Promise<void> => {
    if (!messageStore || !opts.turnExecutionStore || responseProducers.has(child.invocationId)) return;
    await settleResponseFromDraft(
      {
        messageStore,
        ...(opts.draftStore ? { draftStore: opts.draftStore } : {}),
        turnStore: opts.turnExecutionStore,
        ...(opts.invocationRecordStore ? { invocationRecords: opts.invocationRecordStore } : {}),
        commitFailedResponse: (response, patch) =>
          commitRecoveredFailedResponse(
            { socketManager, messageStore, invocationQueue, queueProcessor, log: input.request.log },
            response,
            patch,
          ),
        // Running-parent callers publish through the existing child-turn closure below. Only an
        // already-ended parent has no later closure, so that caller publishes this settlement.
        ...(input.publishResponse
          ? { emit: (userId, message) => emitLifecycleMessageUpdated(socketManager, userId, message) }
          : {}),
      },
      {
        userId: input.userId,
        threadId: input.threadId,
        invocationId: child.invocationId,
        status: 'canceled',
        reason: child.terminalReason ?? 'user_cancel',
        endedAt: child.endedAt ?? Date.now(),
      },
    );
  };

  /**
   * A Queue route claims its reply before launching the provider and drops the claim when it
   * returns. The exact reservation can remain because that provider's Windows Job is still
   * unverified. Stop can end this abandoned logical turn, leaving the Job and slot protected.
   */
  const cancelAbandonedWindowsTurns = async (input: {
    threadId: string;
    userId: string;
    catId: string;
    executionId: string;
    invocationId?: string;
    request: FastifyRequest;
    reason: string;
  }): Promise<boolean> => {
    const turns = opts.turnExecutionStore;
    if (
      !turns ||
      !queueProcessor.listAbandonedProviderTeardowns?.(input.threadId, input.userId).includes(input.executionId)
    )
      return false;
    const children = input.invocationId
      ? [await turns.get(input.invocationId)]
      : await turns.listByParent(input.executionId);
    let canceled = false;
    for (const child of children) {
      if (
        !child ||
        child.status !== 'running' ||
        child.parentInvocationId !== input.executionId ||
        child.userId !== input.userId ||
        child.threadId !== input.threadId ||
        child.catId !== input.catId ||
        responseProducers.has(child.invocationId)
      )
        continue;
      const pendingJob = await pendingWindowsJobLink(child);
      if (pendingJob === 'unknown') throw new Error('windows_abandoned_turn_job_link_unknown');
      // A confirmed Job can still have a running child while its terminal write is in flight.
      const hasRecordedStop = child.providerStartedAt !== undefined && child.providerTeardownAt !== undefined;
      if (pendingJob === 'none' && !hasRecordedStop) continue;
      const ended = await turns.transitionTerminal(child.invocationId, {
        status: 'canceled',
        endedAt: Date.now(),
        terminalReason: input.reason,
      });
      if (!ended.record || ended.record.status === 'running')
        throw new Error('windows_abandoned_turn_stop_not_committed');
      if (ended.record.status !== 'canceled') continue;
      await settleStoppedChildResponse(ended.record, { ...input, publishResponse: true });
      canceled = true;
    }
    return canceled;
  };

  const reconcileInactiveLiveInvocation = async (input: {
    threadId: string;
    userId: string;
    catId: string;
    executionId: string;
    request: FastifyRequest;
  }): Promise<{
    reconciled: boolean;
    replacement?: boolean;
    controlPlaneUnavailable?: boolean;
    error?: string;
    code?: string;
  }> => {
    const trackerExecutionId = invocationTracker.getExecutionId?.(input.threadId, input.catId);
    if (invocationTracker.has(input.threadId, input.catId)) {
      const result = cancelTrackedInvocation(input);
      return {
        reconciled: result.cancelled,
        ...(trackerExecutionId !== input.executionId ? { replacement: true } : {}),
      };
    }

    const retirePending = snapshotPendingPrivateStop(input.threadId, input.userId, [input.catId]);
    const processSnapshot = await retryProcessOwnerSnapshot(input.request, opts.cliExecutionOwnerService);
    if (!processSnapshot.complete) {
      try {
        return await failUncontrollableInvocation(input);
      } catch (err) {
        input.request.log.error(
          { err, threadId: input.threadId, catId: input.catId, executionId: input.executionId },
          'failed to persist control-plane failure terminal',
        );
        return {
          reconciled: false,
          controlPlaneUnavailable: true,
          error: '执行失败终态未能持久化，请重试',
          code: 'EXECUTION_TERMINAL_PERSISTENCE_UNAVAILABLE',
        };
      }
    }
    const processOwner = processSnapshot.owners.find(
      (owner) => owner.threadId === input.threadId && owner.catId === input.catId && owner.userId === input.userId,
    );
    if (processOwner) {
      const result = await cancelProcessOwnedInvocation({
        ...input,
        executionId: processOwner.executionId,
        invocationId: processOwner.invocationId,
        ownerUserId: processOwner.userId,
      });
      return {
        reconciled: result.cancelled || result.reconciled === true,
        ...(processOwner.executionId !== input.executionId ? { replacement: true } : {}),
        ...(result.controlPlaneUnavailable ? { controlPlaneUnavailable: true } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(result.code ? { code: result.code } : {}),
      };
    }

    // An empty owner snapshot cannot certify a dispatched child whose exact
    // teardown has never been recorded (including unsupported Windows owners).
    const refusal = await refuseUnconfirmedProviderStop(input);
    if (refusal) return { reconciled: false, controlPlaneUnavailable: true, ...refusal };

    const inflight = invocationQueue.findProcessingByCat(input.threadId, input.catId);
    if (inflight && queueEntryOwnerId(inflight) !== input.userId) {
      return {
        reconciled: false,
        controlPlaneUnavailable: true,
        error: '当前执行归属已变化，请重试',
        code: 'EXECUTION_OWNER_CHANGED',
      };
    }
    await retirePending();
    if (inflight) {
      const retirement = await queueProcessor.retirePrestartProcessingGroup(input.threadId, input.catId, input.userId);
      if (retirement === 'terminalization_failed') {
        return {
          reconciled: false,
          controlPlaneUnavailable: true,
          error: '启动中的执行未能写入持久终态，请重试',
          code: 'PRESTART_TERMINALIZATION_FAILED',
        };
      }
      if (retirement === 'state_changed') {
        return {
          reconciled: false,
          controlPlaneUnavailable: true,
          error: '启动中的执行状态已变化，请重试',
          code: 'PRESTART_STATE_CHANGED',
        };
      }
    }

    // Re-check after durable retirement: a newer run may have claimed the cat
    // while the request awaited Redis. Never release that run's lock or slot.
    if (invocationTracker.has(input.threadId, input.catId)) {
      const replacementExecutionId = invocationTracker.getExecutionId?.(input.threadId, input.catId);
      const result = cancelTrackedInvocation(input);
      return {
        reconciled: result.cancelled,
        ...(replacementExecutionId !== input.executionId ? { replacement: true } : {}),
      };
    }

    // The run is gone from the tracker and the owner snapshot, so its turns end here, canceled
    // with R settled, before the parent record — unless a route still claims its R. A closure that
    // cannot be written is left for a recovery retry rather than turning a reconciled Stop into an
    // error.
    const closure = await closeExecutionChildTurns(turnClosureDeps, {
      threadId: input.threadId,
      userId: input.userId,
      catId: input.catId,
      executionId: input.executionId,
      status: 'canceled',
      reason: STOP_RESPONSE_REASON.userStop,
      endedAt: Date.now(),
      producerMayRemain: () => runMayStillProduce(input),
      onSettlementError: (invocationId, err) =>
        input.request.log.error(
          { err, threadId: input.threadId, catId: input.catId, executionId: input.executionId, invocationId },
          'reconciled turn response left for recovery retry',
        ),
    }).catch((err: unknown) => {
      input.request.log.error(
        { err, threadId: input.threadId, catId: input.catId, executionId: input.executionId },
        'reconciled turns left for recovery retry',
      );
      return null;
    });

    let canceledRecord = false;
    if (opts.invocationRecordStore) {
      const runningRecords = await opts.invocationRecordStore.listRunningByThread(input.threadId, input.userId);
      const exactRecord = runningRecords.find(
        (record) => record.id === input.executionId && (record.targetCats as string[]).includes(input.catId),
      );
      if (exactRecord) {
        const siblingStillActive = (exactRecord.targetCats as string[])
          .filter((catId) => catId !== input.catId)
          .some((catId) => invocationTracker.has(input.threadId, catId));
        if (!siblingStillActive) {
          await opts.invocationRecordStore.update(exactRecord.id, { status: 'canceled' });
          canceledRecord = true;
        }
      }
    }

    if (invocationTracker.has(input.threadId, input.catId)) {
      const replacementExecutionId = invocationTracker.getExecutionId?.(input.threadId, input.catId);
      const result = cancelTrackedInvocation(input);
      return {
        reconciled: result.cancelled,
        ...(replacementExecutionId !== input.executionId ? { replacement: true } : {}),
      };
    }
    const lockRelease = releaseAgentSessionLocks(
      { threadId: input.threadId, userId: input.userId, catId: input.catId },
      input.request,
      'cancel',
    );
    const canReleaseSlot = queueProcessor.canReleaseSlotForUser(input.threadId, input.catId, input.userId);
    if (canReleaseSlot && !invocationTracker.has(input.threadId, input.catId)) {
      queueProcessor.releaseSlot(input.threadId, input.catId);
    }
    // The socket projection is only a legacy witness. Once every authoritative
    // source says the exact run is gone, publish convergence even when there was
    // no remaining local artifact to remove.
    socketManager.broadcastAgentMessage(
      {
        type: 'done',
        catId: createCatId(input.catId),
        invocationId: input.executionId,
        isFinal: true,
        timestamp: Date.now(),
      },
      input.threadId,
    );
    return {
      reconciled: Boolean(
        inflight ||
          canceledRecord ||
          (closure && closure.closedInvocationIds.length > 0) ||
          lockRelease.releasedHolders > 0 ||
          lockRelease.rejectedWaiters > 0 ||
          canReleaseSlot,
      ),
    };
  };

  const activeReadRepair = new ActiveExecutionReadRepair();
  const resolveAndRepairLiveExecutions = async (
    threadId: string,
    userId: string,
    request: FastifyRequest,
  ): Promise<LiveExecutionCandidate[]> => {
    const candidates = await resolveLiveExecutionCandidates(threadId, userId, request, opts);
    // Without an owner service nobody can tell whether a process owns a running record: the
    // classifier then lists it as unverified, and repairing it here would erase that.
    const invocationRecords = opts.invocationRecordStore;
    if (!invocationRecords || !opts.cliExecutionOwnerService) return candidates;
    // 11-10 boot 84: the Hub reconnected within a second of listen, this repair ended three
    // restart-interrupted executions as owner loss 16s before startup recovery reached them, and
    // no cat was woken. Until recovery finishes, a running record is listed, never repaired.
    if (opts.isStartupRecoveryComplete?.() === false) return candidates;
    const processSnapshot = await processOwnerSnapshotForRequest(request, opts.cliExecutionOwnerService);
    if (!processSnapshot.complete) {
      activeReadRepair.forgetThread(threadId, userId);
      return candidates;
    }
    const ownerExecutionTargets = new Set(
      processSnapshot.owners
        .filter((owner) => owner.threadId === threadId && owner.userId === userId)
        .map((owner) => `${owner.executionId}\u0000${owner.catId}`),
    );
    const repairedExecutionIds = new Set<string>();
    const runningRecords = await invocationRecords.listRunningByThread(threadId, userId);
    for (const record of runningRecords) {
      if (Date.now() - record.updatedAt <= DEFAULT_PRESTART_RESERVATION_TTL_MS) {
        activeReadRepair.forget(record);
        continue;
      }
      // Provider/tracker ownership can end before Queue commits the aggregate
      // terminal (outbound delivery and cursor acknowledgement still await).
      // The exact local producer owns that whole parent, including sibling cats.
      if (record.targetCats.some((catId) => queueProcessor.hasProcessingSlotReservation(threadId, catId, record.id))) {
        activeReadRepair.forget(record);
        continue;
      }
      const repairTargets = (record.targetCats as string[]).filter((catId) => {
        const canceled = invocationTracker.getCanceledSlotIdentity?.(threadId, catId);
        const exactCanceledOwner = canceled?.executionId === record.id && canceled.userId === userId;
        return (
          !exactCanceledOwner &&
          !invocationTracker.has(threadId, catId) &&
          !ownerExecutionTargets.has(`${record.id}\u0000${catId}`)
        );
      });
      if (repairTargets.length === 0) {
        activeReadRepair.forget(record);
        continue;
      }
      // Freeze exactly the backlog owned by this repair before the retry controller awaits
      // new child evidence. Work arriving during that observation belongs to a later operation.
      const pendingStops = repairTargets.map((catId) => ({
        catId,
        retirePending: snapshotPendingPrivateStop(threadId, userId, [catId]),
      }));
      const repaired = await activeReadRepair.run({
        record,
        targetCats: repairTargets,
        owners: processSnapshot.owners,
        readChildren: () => opts.turnExecutionStore?.listByParent(record.id) ?? [],
        repair: async () => {
          for (const { catId, retirePending } of pendingStops) {
            await failUncontrollableInvocation(
              {
                threadId,
                userId,
                catId,
                executionId: record.id,
                request,
                reason: 'execution_owner_lost',
              },
              retirePending,
            );
          }
          const repairedRecord = await invocationRecords.get(record.id);
          return repairedRecord?.status !== 'running';
        },
        log: request.log,
      });
      if (repaired) repairedExecutionIds.add(record.id);
    }
    return candidates.filter((candidate) => !candidate.executionId || !repairedExecutionIds.has(candidate.executionId));
  };

  registerActiveExecutionRoutes(app, {
    threadStore,
    ...(opts.controlReceipts ? { controlReceipts: opts.controlReceipts } : {}),
    ...(opts.turnExecutionStore ? { turnExecutions: opts.turnExecutionStore } : {}),
    invocationTracker,
    dynamicTaskStore: opts.dynamicTaskStore,
    // F297 AC-D3：与 Sidebar 共用同一个 composition service；project scan 只取
    // live/child 候选，managed-command 表留给随后完整投影读取一次。
    ...(opts.activeExecutionService
      ? {
          buildLiveCandidateSnapshot: async (userId: string, request: FastifyRequest) => {
            const live = await opts.activeExecutionService!.buildLiveCandidateSnapshot(userId);
            const processOwners = await processOwnerSnapshotForRequest(request, opts.cliExecutionOwnerService);
            return {
              threadIds: [...new Set([...live.threadIds, ...processOwners.owners.map((owner) => owner.threadId)])],
              complete: live.complete && processOwners.complete,
            };
          },
        }
      : {}),
    resolveLiveExecutions: resolveAndRepairLiveExecutions,
    isLiveExecutionControlPlaneComplete: async (request) =>
      (await processOwnerSnapshotForRequest(request, opts.cliExecutionOwnerService)).complete,
    cancelExactLiveInvocation: async ({
      threadId,
      userId,
      catId,
      executionId,
      candidate,
      providerFinalizing,
      finalizingStopReadFailed,
      request,
    }) => {
      if (candidate.controlSource === 'process_owner' && opts.cliExecutionOwnerService && candidate.invocationId) {
        return cancelProcessOwnedInvocation({
          threadId,
          userId,
          catId,
          executionId,
          invocationId: candidate.invocationId,
          ownerUserId: candidate.ownerUserId,
          request,
        });
      }
      if (finalizingStopReadFailed && !providerFinalizing) return { cancelled: false, controlPlaneUnavailable: true };
      if (candidate.controlSource === 'tracker' && invocationTracker.has(threadId, catId)) {
        // Settle the exact queue preparation before provider start. An active
        // Windows finalizer still owns the turn and its durable Stop receipt.
        if (!providerFinalizing) {
          const preparation = queueProcessor.requestPreparationStop?.(
            threadId,
            catId,
            candidate.ownerUserId ?? userId,
            executionId,
          );
          if (preparation) return { cancelled: true, phase: 'preparing', entryId: preparation.entryId };
        }
        const turns = opts.turnExecutionStore;
        const controller = invocationTracker.getController?.(threadId, catId);
        const projectedChildId = candidate.activeRun?.invocationId;
        const childId = candidate.invocationId ?? projectedChildId;
        let abandonedSettled = false;
        let child: TurnExecutionRecord | undefined;
        let stopIntentPersistenceUnconfirmed = finalizingStopReadFailed === true;
        if (turns && childId && !stopIntentPersistenceUnconfirmed) {
          try {
            abandonedSettled = await cancelAbandonedWindowsTurns({
              threadId,
              userId,
              catId,
              executionId,
              invocationId: childId,
              request,
              reason: STOP_RESPONSE_REASON.userStop,
            });
          } catch (err) {
            request.log.error({ err, executionId, invocationId: childId }, 'Windows Stop settlement failed');
            return {
              cancelled: false,
              controlPlaneUnavailable: true,
              error: '原执行终态未能写入，请重试',
              code: 'EXECUTION_RESPONSE_SETTLEMENT_FAILED',
            };
          }
          if (!abandonedSettled) {
            try {
              const turn = await turns.get(childId);
              if (
                turn?.parentInvocationId === executionId &&
                turn.threadId === threadId &&
                turn.userId === (providerFinalizing ? (candidate.ownerUserId ?? userId) : userId) &&
                turn.catId === catId
              ) {
                // The original child can win its terminal write while the Stop is in flight.
                // A terminal turn whose provider teardown is unconfirmed is not settled: its
                // exact provider may still occupy this thread/role, so the Stop stays pending.
                if (turn.status !== 'running')
                  return hasUnconfirmedProviderTeardown(turn)
                    ? { cancelled: false, cancellationRequested: true }
                    : { cancelled: false };
                child = turn;
                // Record the request before handing it to the provider: teardown can outlive this Host.
                if (!(await turns.recordUserStopRequested(childId, Date.now()))) return { cancelled: false };
              }
            } catch (err) {
              request.log.error({ err, invocationId: childId }, 'could not confirm exact user Stop persistence');
              stopIntentPersistenceUnconfirmed = true;
            }
          }
        }
        // The original child can be settled even if the slot changed during ledger I/O.
        // Only the originally selected controller and child can receive the live Stop.
        const activeChildId = invocationTracker.getActiveSlots(threadId).find((slot) => slot.catId === catId)
          ?.activeRun?.invocationId;
        if (
          invocationTracker.getExecutionId?.(threadId, catId) !== executionId ||
          invocationTracker.getController?.(threadId, catId) !== controller ||
          (projectedChildId && activeChildId !== projectedChildId) ||
          ((abandonedSettled || child || stopIntentPersistenceUnconfirmed) &&
            activeChildId &&
            activeChildId !== childId)
        )
          return { cancelled: abandonedSettled, reconciled: abandonedSettled };
        const receipt = stopIntentPersistenceUnconfirmed ? { stopIntentPersistence: 'unconfirmed' as const } : {};
        if (providerFinalizing && !abandonedSettled) {
          const invocationId = child?.invocationId ?? (stopIntentPersistenceUnconfirmed ? childId : undefined);
          if (!invocationId) return { cancelled: false, controlPlaneUnavailable: true };
          // The finalizer keeps the original response and reservation until the Job exit is proven.
          const requested = requestWindowsProviderFinalizationStop(
            { executionId, invocationId, threadId, userId: candidate.ownerUserId ?? userId, catId },
            stopIntentPersistenceUnconfirmed,
          );
          if (!requested && stopIntentPersistenceUnconfirmed)
            return { cancelled: false, controlPlaneUnavailable: true };
          return { cancelled: false, cancellationRequested: true, ...receipt };
        }
        const result = cancelTrackedInvocation({ threadId, userId, catId, request });
        if (abandonedSettled) return { cancelled: true, reconciled: true };
        if (!result.cancelled) return result;
        const teardownPending = child ? hasUnconfirmedProviderTeardown(child) : stopIntentPersistenceUnconfirmed;
        return teardownPending
          ? { cancelled: false, cancellationRequested: true, ...receipt }
          : { ...result, ...receipt };
      }
      const snapshot = await retryProcessOwnerSnapshot(request, opts.cliExecutionOwnerService);
      if (!snapshot.complete) {
        try {
          const failed = await failUncontrollableInvocation({
            threadId,
            userId,
            catId,
            executionId,
            ...(candidate.invocationId ? { invocationId: candidate.invocationId } : {}),
            request,
          });
          if (!failed.reconciled) return { cancelled: false, ...failed };
          return { cancelled: false, reconciled: true };
        } catch (err) {
          request.log.error({ err, threadId, catId, executionId }, 'failed to persist control-plane failure terminal');
          return { cancelled: false, controlPlaneUnavailable: true };
        }
      }
      const owner = snapshot.owners.find(
        (item) => item.threadId === threadId && item.catId === catId && item.userId === userId,
      );
      if (owner) {
        return cancelProcessOwnedInvocation({
          threadId,
          userId,
          catId,
          executionId: owner.executionId,
          invocationId: owner.invocationId,
          ownerUserId: owner.userId,
          request,
        });
      }
      const reconciled = await reconcileInactiveLiveInvocation({ threadId, userId, catId, executionId, request });
      return {
        cancelled: false,
        reconciled: reconciled.reconciled,
        // The exact refusal (its code and its reason) is what the user needs to see, so it travels
        // with controlPlaneUnavailable instead of being flattened into a generic control-plane error.
        ...(reconciled.controlPlaneUnavailable ? { controlPlaneUnavailable: true } : {}),
        ...(reconciled.error ? { error: reconciled.error } : {}),
        ...(reconciled.code ? { code: reconciled.code } : {}),
      };
    },
    reconcileInactiveLiveInvocation,
  });

  // GET /api/threads/:threadId/queue
  app.get<{ Params: { threadId: string } }>('/api/threads/:threadId/queue', async (request, reply) => {
    const { threadId } = request.params;
    const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
    if (!guard) return;

    const ownerSnapshot = opts.cliExecutionOwnerService
      ? await processOwnerSnapshotForRequest(request, opts.cliExecutionOwnerService)
      : undefined;
    const activeInvocations = (
      await resolveActiveInvocations(
        threadId,
        guard.userId,
        invocationTracker,
        opts.invocationRecordStore,
        opts.messageStore ? responseStatusFromMessages(opts.messageStore) : undefined,
        opts.turnExecutionStore,
        request.log,
        ownerSnapshot,
      )
    ).map((invocation) => ({
      ...invocation,
      freshnessCarrierCapability: opts.resolveCarrierCapability?.(invocation.catId as CatId) ?? {
        provider: 'other' as const,
        carrier: 'other' as const,
        deliverySemantics: 'undeclared' as const,
        activeInvocationGuidance: 'undeclared' as const,
      },
    }));
    const queueEntries = invocationQueue.list(threadId, guard.userId);
    const queueRevision = invocationQueue.snapshotRevision(threadId, guard.userId);
    const enrichedQueue = await enrichQueue(queueEntries);
    return {
      queue: await Promise.all(
        enrichedQueue.map(async (entry) => {
          const internal = queueEntries.find((candidate) => candidate.id === entry.id);
          if (!internal || !messageStore) return entry;
          const sources = await Promise.all(queueEntryMessageIds(internal).map((id) => messageStore.getById(id)));
          const taskSource = sources.find(isTaskHandoffSource);
          if (taskSource) {
            const wait =
              internal.status === 'queued'
                ? await opts.ordinaryTaskHandoffs?.describeQueuedWait(taskSource, internal.enqueuedAt)
                : undefined;
            return { ...entry, taskHandoff: true, ...(wait ? { taskHandoffWait: wait } : {}) };
          }
          const projection = projectLifecycleAppendAction({
            threadId,
            userId: guard.userId,
            queueRevision,
            entry: internal,
            invocationTracker,
          });
          return projection.available ? { ...entry, lifecycleActions: { append: projection.action } } : entry;
        }),
      ),
      queueRevision,
      activeInvocations,
    };
  });

  app.post<{ Params: { threadId: string; entryId: string } }>(
    '/api/threads/:threadId/queue/:entryId/append',
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;
      const parsed = appendBodySchema.safeParse(request.body);
      if (!parsed.success) {
        reply.status(400);
        return { error: 'Append 请求格式无效', code: 'INVALID_APPEND_REQUEST' };
      }
      const result = await queueProcessor.appendExactEntry({
        threadId,
        userId: guard.userId,
        entryId,
        ...parsed.data,
      });
      if (result.outcome === 'appended') {
        const queueRevision = invocationQueue.snapshotRevision(threadId, guard.userId);
        return {
          ...result,
          queue: await enrichQueue(invocationQueue.list(threadId, guard.userId)),
          queueRevision,
        };
      }
      if (result.recovery?.length) {
        reply.status(202);
        return {
          outcome: 'recovered',
          recovery: result.recovery,
          queue: await enrichQueue(invocationQueue.list(threadId, guard.userId)),
          queueRevision: invocationQueue.snapshotRevision(threadId, guard.userId),
        };
      }
      const status = result.reason === 'custody_unavailable' ? 503 : result.reason === 'provider_rejected' ? 502 : 409;
      const code = result.reason.toUpperCase();
      request.log.info({ threadId, entryId, code }, 'Queue append rejected');
      reply.status(status);
      return {
        error:
          result.reason === 'append_unavailable'
            ? '当前回复已不能接收补充，消息仍保留在队列中'
            : result.reason === 'state_changed'
              ? 'Queue 或 Active Run 已变化，请刷新后重试'
              : result.reason === 'provider_rejected'
                ? '这次补充未能确认送达，正在核对消息状态'
                : '暂时无法更新消息状态，请稍后核对',
        code,
        ...(result.rejectedTargetIds ? { rejectedTargetIds: result.rejectedTargetIds } : {}),
      };
    },
  );

  // DELETE /api/threads/:threadId/queue/:entryId
  app.delete<{
    Params: { threadId: string; entryId: string };
    Querystring: { deleteMessage?: string; expectedSourceMessageId?: string; expectedTargetCatId?: string };
  }>(
    '/api/threads/:threadId/queue/:entryId',
    nativeControlReceiptHooks(opts.controlReceipts, nativeQueueControlCommand),
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;

      // Check if entry exists and is not processing
      const entries = invocationQueue.list(threadId, guard.userId);
      const entry = entries.find((e) => e.id === entryId);
      if (!entry || !isPublicQueueEntry(entry)) {
        reply.status(404);
        return { error: '队列条目不存在', code: 'ENTRY_NOT_FOUND' };
      }
      if (entry.status !== 'queued') {
        reply.status(409);
        return { error: '条目正在处理中，无法撤回', code: 'ENTRY_PROCESSING' };
      }
      const { expectedSourceMessageId, expectedTargetCatId } = request.query;
      const scoped = expectedSourceMessageId !== undefined || expectedTargetCatId !== undefined;
      const expected = scoped
        ? z
            .object({ messageId: z.string().min(1).max(256), catId: z.string().min(1).max(100) })
            .safeParse({ messageId: expectedSourceMessageId, catId: expectedTargetCatId })
        : undefined;
      if (expected && !expected.success)
        return reply.code(400).send({ error: 'Invalid exact queue source', code: 'INVALID_REQUEST' });
      const matchesScope = (row: QueueEntry) =>
        !expected?.success ||
        (row.payload.messageId === expected.data.messageId &&
          row.targets.length === 1 &&
          row.targets[0] === expected.data.catId);
      if (!matchesScope(entry))
        return reply.code(409).send({ error: '该队列项不再只包含这次请求，尚未撤回', code: 'ENTRY_SCOPE_CHANGED' });
      const claimed = await invocationQueue.claimQueuedEntryForWithdrawal(threadId, guard.userId, entryId);
      if (!claimed) {
        reply.status(409);
        return { error: '条目正在处理中，无法撤回', code: 'ENTRY_PROCESSING' };
      }
      let removed: QueueEntry | null = null;
      try {
        // The async canonical claim may return a newer target set. Never apply a
        // frozen native control request to it, and never leave a rejected claim held.
        if (!matchesScope(claimed)) {
          if (!(await invocationQueue.restoreClaimedEntries(threadId, [entryId])))
            throw new Error('Scoped Queue withdrawal could not release its claim');
          return reply.code(409).send({ error: '该队列项范围已变化，尚未撤回', code: 'ENTRY_SCOPE_CHANGED' });
        }
        if (expected?.success) {
          const source = await messageStore?.getById(expected.data.messageId);
          if (!source || source.userId !== guard.userId || source.threadId !== threadId)
            throw new Error('Exact Queue source History unavailable');
          if (source.lifecycle?.dispatchRefs?.some((ref) => ref.targetId !== expected.data.catId)) {
            if (!(await invocationQueue.restoreClaimedEntries(threadId, [entryId])))
              throw new Error('Scoped Queue withdrawal could not release its claim');
            return reply.code(409).send({ error: '该消息还对应其他目标，尚未撤回', code: 'ENTRY_SCOPE_CHANGED' });
          }
          if (source.extra?.taskHandoff && !source.extra.taskHandoffWithdrawn) {
            await messageStore?.updateExtra(source.id, {
              taskHandoffWithdrawn: {
                v: 1,
                sourceMessageId: source.id,
                taskId: source.extra.taskHandoff.taskId,
                targetCatId: expected.data.catId,
                operatorUserId: guard.userId,
                reason: 'user_withdrew',
                at: Date.now(),
              },
            });
          }
        }
        const messageIds = queueEntryMessageIds(claimed);
        const remaining = invocationQueue.list(threadId, guard.userId).filter((candidate) => candidate.id !== entryId);
        for (const messageId of messageIds) {
          const hasSibling = remaining.some((candidate) => queueEntryMessageIds(candidate).includes(messageId));
          if (!hasSibling) await cancelUnpublishedQueueSource(messageStore, messageId);
        }
        removed = await invocationQueue.commitClaimedWithdrawal(threadId, entryId);
        if (!removed) throw new Error('Queue withdrawal claim changed before commit');
      } catch (err) {
        await invocationQueue.restoreClaimedEntries(threadId, [entryId]);
        request.log.error({ err, entryId, threadId }, 'durable Queue withdrawal failed; entry restored');
        await emitQueueUpdated(
          socketManager,
          guard.userId,
          threadId,
          invocationQueue.list(threadId, guard.userId),
          'withdraw_failed',
        );
        reply.status(503);
        return {
          error: '撤出未完成，消息仍保留在待处理队列中',
          code: 'QUEUE_WITHDRAWAL_FAILED',
          queue: await enrichQueue(invocationQueue.list(threadId, guard.userId)),
        };
      }
      if (removed) {
        queueProcessor.registerCallerDispatchQueueWithdrawal(removed);
        try {
          await retireWithdrawnManagedWake(opts, removed);
        } catch (err) {
          request.log.error({ err, entryId, threadId }, 'managed wake producer retirement deferred to recovery sweep');
        }
      }
      // F122B B6 P2: Clean up completion hook to prevent leak when entry removed before execution
      queueProcessor.unregisterEntryCompleteHook?.(entryId);

      await emitQueueUpdated(
        socketManager,
        guard.userId,
        threadId,
        invocationQueue.list(threadId, guard.userId),
        'removed',
      );

      return { removed: removed ? projectPublicQueueEntry(removed) : removed };
    },
  );

  // GET /api/threads/:threadId/queue/:entryId/targets
  // Join the one pending Queue target set with actual History dispatch refs.
  // Queue never manufactures delivered or terminal target state.
  app.get<{ Params: { threadId: string; entryId: string } }>(
    '/api/threads/:threadId/queue/:entryId/targets',
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;

      const anchor = invocationQueue
        .list(threadId, guard.userId)
        .find((candidate) => candidate.id === entryId && isPublicQueueEntry(candidate));
      if (
        !anchor ||
        anchor.status !== 'queued' ||
        !isQueueMessageSelectionEligible(anchor) ||
        !anchor.payload.messageId
      ) {
        reply.status(409);
        return { error: '该消息当前不可 Steer', code: 'STEER_ENTRY_UNAVAILABLE' };
      }

      const source = await messageStore?.getById(anchor.payload.messageId);
      if (!source || source.threadId !== threadId || source.userId !== guard.userId) {
        reply.status(409);
        return { error: '该消息当前不可 Steer', code: 'STEER_SOURCE_UNAVAILABLE' };
      }
      const pending = new Set(anchor.targets);
      const dispatchRefs = source.lifecycle?.dispatchRefs ?? [];
      const dispatched = new Map(dispatchRefs.map((ref) => [ref.targetId, ref]));
      const targetIds = [...new Set([...pending, ...dispatched.keys()])];
      return {
        sourceRecordId: source.id,
        targets: targetIds.map((targetCatId) => ({
          targetCatId,
          state: dispatched.get(targetCatId)?.phase ?? 'pending',
          actionable: pending.has(targetCatId) && !dispatched.has(targetCatId),
          ...(dispatched.get(targetCatId)?.dispatchedAt !== undefined
            ? { dispatchedAt: dispatched.get(targetCatId)!.dispatchedAt }
            : {}),
          ...(dispatched.get(targetCatId)?.statusMessageId
            ? { statusMessageId: dispatched.get(targetCatId)!.statusMessageId }
            : {}),
        })),
      };
    },
  );

  type TargetExecutionResult = { status: number; result: Record<string, unknown> };

  // Both the combined Console operation and the legacy single-target routes use
  // the same Queue handoff. Intent is bound once, before these execution steps.
  const guideQueuedTarget = async (
    threadId: string,
    userId: string,
    entryId: string,
    targetCatId: CatId,
    authorIntent: NonNullable<ReturnType<typeof resolveQueueAuthorIntentByCatId>[string]>,
    drain = true,
    onHandoff?: () => void,
  ): Promise<TargetExecutionResult> => {
    if (authorIntent.fallbackAt === undefined) {
      const append = await queueProcessor.tryAutoAppendExactEntry(
        { threadId, userId, entryId, targetCatId },
        onHandoff,
      );
      if (append.outcome === 'appended') return { status: 200, result: append };
      if (append.reason === 'active_run_pending') {
        if (drain) void queueProcessor.requestDrain(threadId);
        await emitQueueUpdated(
          socketManager,
          userId,
          threadId,
          invocationQueue.list(threadId, userId),
          'continue_current_pending',
        );
        return {
          status: 200,
          result: { outcome: 'queued', targetCatId, effective: 'continue_current', reason: 'active_run_pending' },
        };
      }
      if (append.reason === 'provider_rejected') {
        return {
          status: 502,
          result: { error: '当前 Agent Client 拒绝了 Append；失败回执已保留', code: 'PROVIDER_REJECTED' },
        };
      }
      await invocationQueue.fallbackQueuedAuthorIntentDurable(
        threadId,
        userId,
        entryId,
        targetCatId,
        'parent_terminal_before_exposure',
      );
    }

    if (drain) void queueProcessor.requestDrain(threadId);
    await emitQueueUpdated(
      socketManager,
      userId,
      threadId,
      invocationQueue.list(threadId, userId),
      'continue_current_fallback',
    );
    return {
      status: 200,
      result: {
        outcome: 'queued',
        targetCatId,
        effective: 'next_work',
        reason: authorIntent.fallbackReason ?? 'parent_terminal_before_exposure',
      },
    };
  };

  const interruptQueuedTarget = async (
    threadId: string,
    userId: string,
    entryId: string,
    steerCatId: string,
    request: FastifyRequest,
  ): Promise<TargetExecutionResult> => {
    // The ledger claim is the one durable dequeue fence. It happens before
    // cancellation so a losing claim cannot kill the active turn, and it can
    // be restored in place if cancellation fails.
    let claimed;
    try {
      claimed = await invocationQueue.claimExactSteerEntryDurable(threadId, userId, entryId, steerCatId);
    } catch (err) {
      request.log.error({ err, threadId, entryId }, 'Failed to claim durable Queue row before Steer preemption');
      return { status: 503, result: { error: 'Steer 暂不可用', code: 'STEER_CLAIM_FAILED' } };
    }
    if (claimed.outcome === 'rejected') {
      const status = claimed.reason === 'entry_not_found' ? 404 : 409;
      return {
        status,
        result:
          claimed.reason === 'entry_processing'
            ? { error: '条目正在处理中，无法 steer', code: 'ENTRY_PROCESSING' }
            : { error: '队列条目不存在', code: 'ENTRY_NOT_FOUND' },
      };
    }

    let handedOff = false;
    try {
      const preemption = await preemptSteerTarget(threadId, userId, steerCatId, entryId, request);
      if (!preemption.ok) {
        await invocationQueue.restoreClaimedEntries(threadId, [entryId]);
        return { status: preemption.status, result: { error: preemption.error, code: preemption.code } };
      }

      if (preemption.deferred) {
        handedOff = true;
        await emitQueueUpdated(
          socketManager,
          userId,
          threadId,
          invocationQueue.list(threadId, userId),
          'steer_deferred_prior_turn',
        );
        // Other recipients of the restored row can still run during teardown.
        void queueProcessor
          .requestDrain(threadId)
          .catch((error) =>
            request.log.warn(
              { err: error, threadId, entryId },
              'Deferred Steer source saved but immediate drain failed',
            ),
          );
        return {
          status: 200,
          result: { outcome: 'queued', targetCatId: steerCatId, effective: 'next_work', reason: 'prior_turn_stopping' },
        };
      }
      const result = await queueProcessor.processClaimedSteerEntries(threadId, userId, [entryId], steerCatId);
      if (!result.started) {
        await invocationQueue.restoreClaimedEntries(threadId, [entryId]);
        await emitQueueUpdated(socketManager, userId, threadId, invocationQueue.list(threadId, userId), 'steer_failed');
        return { status: 503, result: { error: 'Steer 启动失败，请重试', code: 'STEER_START_FAILED' } };
      }

      handedOff = true;
      await emitQueueUpdated(
        socketManager,
        userId,
        threadId,
        invocationQueue.list(threadId, userId),
        'steer_immediate',
      );

      return { status: 200, result: projectQueueStartResult(result) };
    } catch (error) {
      if (!handedOff) await invocationQueue.restoreClaimedEntries(threadId, [entryId]);
      throw error;
    }
  };

  // POST /api/threads/:threadId/queue/:entryId/targets
  // Merge explicit modal edits into current Queue + History truth. Delivery
  // that wins while the modal is open is an idempotent no-op, not a conflict.
  app.post<{ Params: { threadId: string; entryId: string } }>(
    '/api/threads/:threadId/queue/:entryId/targets',
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;
      const parsed = steerTargetsBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        reply.status(400);
        return { error: '请选择至少一位当前对话成员', code: 'STEER_TARGETS_REQUIRED' };
      }
      if (!messageStore) {
        reply.status(503);
        return { error: 'Steer 目标映射暂不可用', code: 'STEER_TARGET_MAPPING_UNAVAILABLE' };
      }

      const { sourceRecordId, observedPendingTargetIds } = parsed.data;
      if (queueEntryId(sourceRecordId) !== entryId) {
        reply.status(400);
        return { error: 'Steer 来源身份不匹配', code: 'STEER_SOURCE_IDENTITY_MISMATCH' };
      }
      const source = await messageStore.getById(sourceRecordId);
      if (
        !source ||
        source.threadId !== threadId ||
        source.userId !== guard.userId ||
        !source.from ||
        source.recall ||
        source.deliveryStatus === 'canceled'
      ) {
        reply.status(409);
        return { error: '该消息当前不可 Steer', code: 'STEER_ENTRY_UNAVAILABLE' };
      }

      if (isTaskHandoffSource(source))
        return reply.code(409).send({ error: '正式交接的接手成员由原授权指定', code: 'TASK_HANDOFF_TARGET_LOCKED' });

      const currentEntries = invocationQueue.list(threadId, guard.userId);
      const anchor = currentEntries.find((candidate) => candidate.id === entryId);
      if (
        anchor &&
        (!isPublicQueueEntry(anchor) ||
          anchor.status !== 'queued' ||
          !isQueueMessageSelectionEligible(anchor) ||
          anchor.payload.messageId !== sourceRecordId)
      ) {
        reply.status(409);
        return { error: '该消息当前不可 Steer', code: 'STEER_ENTRY_UNAVAILABLE' };
      }

      // Preserve the user's per-target choice exactly. Unsupported guide is a
      // truthful next-work fallback in /continue; it must never be rewritten
      // into the destructive /steer action.
      const normalizedTargets = parsed.data.targets;
      const alreadyDispatched = new Set((source.lifecycle?.dispatchRefs ?? []).map((ref) => ref.targetId));
      const eligibleTargets = normalizedTargets.filter((target) => {
        if (alreadyDispatched.has(target.targetCatId)) return false;
        const currentMember = guard.thread.participants.includes(target.targetCatId as CatId);
        return !(
          opts.isCatAvailable?.(target.targetCatId as CatId) === false ||
          (target.membershipAtOpen === 'member' && !currentMember)
        );
      });
      const selectedIds = new Set(eligibleTargets.map((target) => target.targetCatId));
      const observedPending = new Set(observedPendingTargetIds);
      const addTargetIds = [...selectedIds].filter((targetId) => !observedPending.has(targetId));
      const removeTargetIds = [
        ...new Set([
          ...observedPendingTargetIds.filter((targetId) => !selectedIds.has(targetId)),
          ...alreadyDispatched,
        ]),
      ].filter((targetId) => !addTargetIds.includes(targetId));
      const tracker = invocationTracker.getExecutionId
        ? {
            has: (candidateThreadId: string, catId: CatId) => invocationTracker.has(candidateThreadId, catId),
            getUserId: (candidateThreadId: string, catId: CatId) =>
              invocationTracker.getUserId(candidateThreadId, catId),
            getExecutionId: (candidateThreadId: string, catId: CatId) =>
              invocationTracker.getExecutionId?.(candidateThreadId, catId),
          }
        : undefined;
      const authorIntentByCatId = Object.fromEntries(
        eligibleTargets.flatMap((target) => {
          const intent = resolveQueueAuthorIntentByCatId({
            targetCats: [target.targetCatId as CatId],
            requested: target.strategy === 'guide_reply' ? 'continue_current' : 'next_work',
            threadId,
            userId: guard.userId,
            invocationTracker: tracker,
            resolveCarrierCapability: opts.resolveCarrierCapability,
          })[target.targetCatId];
          return intent ? [[target.targetCatId, intent] as const] : [];
        }),
      );
      const buildQueueInput = (targetCats: string[]) => ({
        threadId,
        userId: guard.userId,
        owner: { kind: 'user' as const, userId: guard.userId },
        sourceId: source.id,
        kind: 'conversation_input' as const,
        ownerAuthProvenance: 'strict' as const,
        content: source.content,
        messageId: source.id,
        from: source.from!,
        targetCats,
        ...(source.extra?.routingWarnings ? { routingWarnings: [...source.extra.routingWarnings] } : {}),
        authorIntentByCatId,
        intent: anchor?.execution.intent ?? 'execute',
        autoExecute: anchor?.execution.autoExecute ?? true,
        priority: anchor?.priority ?? 'normal',
        ...(anchor?.sourceCategory ? { sourceCategory: anchor.sourceCategory } : {}),
      });

      let reconciled = await invocationQueue.reconcileQueuedMessageTargetsDurable(
        threadId,
        guard.userId,
        entryId,
        addTargetIds,
        removeTargetIds,
        authorIntentByCatId,
      );
      if (reconciled.outcome === 'not_found' && addTargetIds.length > 0) {
        // An A2A row's execution/provenance cannot be rebuilt from History alone.
        if (source.from.kind === 'agent') {
          reply.status(409);
          return { error: '该消息当前不可 Steer', code: 'STEER_ENTRY_UNAVAILABLE' };
        }
        try {
          const admitted = await invocationQueue.enqueueDurable(buildQueueInput(addTargetIds));
          if (admitted.outcome === 'full') {
            reply.status(429);
            return { error: '消息队列已满', code: 'QUEUE_FULL' };
          }
          reconciled = { outcome: 'updated' as const, entry: admitted.entry ?? null };
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith('Queue admission identity conflict')) throw error;
          reconciled = await invocationQueue.reconcileQueuedMessageTargetsDurable(
            threadId,
            guard.userId,
            entryId,
            addTargetIds,
            removeTargetIds,
            authorIntentByCatId,
          );
        }
      }
      if (reconciled.outcome === 'state_changed') {
        // Claims are short reversible reservations. Yield once so the winning
        // delivery removes its exact target, then merge against current truth.
        await new Promise((resolve) => setTimeout(resolve, 0));
        reconciled = await invocationQueue.reconcileQueuedMessageTargetsDurable(
          threadId,
          guard.userId,
          entryId,
          addTargetIds,
          removeTargetIds,
          authorIntentByCatId,
        );
      }
      if (reconciled.outcome === 'state_changed') {
        reply.status(409);
        return { error: 'Steer 正在与投递收敛，请重试', code: 'STEER_DELIVERY_IN_FLIGHT' };
      }
      const pendingAfter = new Set('entry' in reconciled ? (reconciled.entry?.targets ?? []) : []);
      queueProcessor.registerCallerDispatchSteerChanges?.(source, {
        addedTargetIds: addTargetIds.filter((targetId) => pendingAfter.has(targetId)),
        removedTargetIds: removeTargetIds.filter(
          (targetId) => !alreadyDispatched.has(targetId) && !pendingAfter.has(targetId),
        ),
      });
      const targets = eligibleTargets
        .filter((target) => pendingAfter.has(target.targetCatId))
        .map((target) => ({ targetCatId: target.targetCatId, strategy: target.strategy, entryId }));
      try {
        await admitThreadParticipants({
          userId: guard.userId,
          threadId,
          targetCats: eligibleTargets
            .filter((target) => target.membershipAtOpen === 'admit' && pendingAfter.has(target.targetCatId))
            .map((target) => target.targetCatId as CatId),
          threadStore,
          socketManager,
          emitPolicy: 'membership-changed',
        });
      } catch (error) {
        request.log.error(
          { error, threadId, entryId, targets },
          'Steer target changes committed; participant admission remains retryable',
        );
        reply.status(503);
        return {
          error: '目标工单已保存，成员加入尚未完成；请重试同一操作',
          code: 'STEER_PARTICIPANT_ADMISSION_PENDING',
          mappingCommitted: true,
          targets,
        };
      }
      await emitQueueUpdated(
        socketManager,
        guard.userId,
        threadId,
        invocationQueue.list(threadId, guard.userId),
        'steer_targets_resolved',
      );
      // Serialize Queue claims until their durable handoff, not until native ACK.
      // Keep every completion so late rejection still returns its exact result
      // after the processor records failure and detaches the refused input.
      const completions: Array<Promise<(typeof targets)[number] & TargetExecutionResult>> = [];
      for (const target of targets) {
        let releaseHandoff!: () => void;
        const handoff = new Promise<void>((resolve) => {
          releaseHandoff = resolve;
        });
        const completion = (async () => {
          try {
            const execution =
              target.strategy === 'interrupt_reply'
                ? await interruptQueuedTarget(threadId, guard.userId, entryId, target.targetCatId, request)
                : await guideQueuedTarget(
                    threadId,
                    guard.userId,
                    entryId,
                    target.targetCatId as CatId,
                    authorIntentByCatId[target.targetCatId]!,
                    false,
                    releaseHandoff,
                  );
            return { ...target, ...execution };
          } catch (error) {
            request.log.error(
              { error, threadId, entryId, targetCatId: target.targetCatId },
              'Queue target execution failed',
            );
            return {
              ...target,
              status: 503,
              result: { code: 'STEER_EXECUTION_FAILED', error: '投递未完成，请查看队列状态后重试' },
            };
          }
        })();
        completions.push(completion);
        await Promise.race([completion, handoff]);
      }
      void queueProcessor.requestDrain(threadId);
      return {
        targets: await Promise.all(completions),
        skippedAlreadyDispatched: normalizedTargets
          .filter((target) => alreadyDispatched.has(target.targetCatId))
          .map((target) => target.targetCatId),
      };
    },
  );

  // POST /api/threads/:threadId/queue/:entryId/continue
  app.post<{ Params: { threadId: string; entryId: string } }>(
    '/api/threads/:threadId/queue/:entryId/continue',
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;
      const parsed = continueBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        reply.status(400);
        return { error: '请选择当前对话中的成员', code: 'CONTINUE_TARGET_REQUIRED' };
      }

      const entry = invocationQueue.list(threadId, guard.userId).find((candidate) => candidate.id === entryId);
      if (!entry || !isPublicQueueEntry(entry)) {
        reply.status(404);
        return { error: '队列条目不存在', code: 'ENTRY_NOT_FOUND' };
      }
      if (entry.status !== 'queued') {
        reply.status(409);
        return { error: '条目正在处理中，无法改派', code: 'ENTRY_PROCESSING' };
      }
      if (!isQueueMessageSelectionEligible(entry)) {
        reply.status(409);
        return { error: '该条目不支持不中断发送', code: 'ENTRY_CONTINUE_UNAVAILABLE' };
      }

      const targetCatId = parsed.data.targetCatId as CatId;
      const taskSourceId = entry.execution.a2aTriggerMessageId ?? entry.payload.messageId;
      const taskSource = taskSourceId ? await messageStore?.getById(taskSourceId) : null;
      if (taskSource && isTaskHandoffSource(taskSource)) {
        if (
          taskSource.userId !== guard.userId ||
          taskSource.threadId !== threadId ||
          entry.targets.length !== 1 ||
          entry.targets[0] !== targetCatId
        )
          return reply.code(409).send({ error: '交接来源或接手成员已变化', code: 'ENTRY_SCOPE_CHANGED' });
        try {
          if (!(await opts.ordinaryTaskHandoffs?.recheckQueuedHandoff(taskSource)))
            return reply.code(409).send({
              error: '尚未确认原执行已退出，交接仍在队列中',
              code: 'TASK_HANDOFF_EXIT_UNCONFIRMED',
            });
        } catch (error) {
          if (!(error instanceof OrdinaryTaskHandoffError)) throw error;
          return reply.code(409).send({ error: '交接授权已变化', code: error.code });
        }
        await queueProcessor.requestDrain(threadId);
        return { outcome: 'checked' };
      }
      const currentTargets = queueEntryTargetCats(entry);
      if (
        !guard.thread.participants.includes(targetCatId) ||
        (currentTargets.length > 0 && !currentTargets.includes(targetCatId))
      ) {
        reply.status(400);
        return { error: '所选成员不属于此消息的当前对话目标', code: 'INVALID_CONTINUE_TARGET' };
      }

      const authorIntent = resolveQueueAuthorIntentByCatId({
        targetCats: [targetCatId],
        requested: 'continue_current',
        threadId,
        userId: guard.userId,
        invocationTracker: invocationTracker.getExecutionId
          ? {
              has: (candidateThreadId, catId) => invocationTracker.has(candidateThreadId, catId),
              getUserId: (candidateThreadId, catId) => invocationTracker.getUserId(candidateThreadId, catId),
              getExecutionId: (candidateThreadId, catId) =>
                invocationTracker.getExecutionId?.(candidateThreadId, catId),
            }
          : undefined,
        resolveCarrierCapability: opts.resolveCarrierCapability,
      })[targetCatId];
      if (!authorIntent) {
        reply.status(409);
        return { error: '无法保存发送意图', code: 'CONTINUE_STATE_CHANGED' };
      }
      const bound = await invocationQueue.bindContinueCurrentIntentDurable(
        threadId,
        guard.userId,
        entryId,
        targetCatId,
        authorIntent,
      );
      if (!bound) {
        reply.status(409);
        return { error: '队列状态已变化，请刷新后重试', code: 'CONTINUE_STATE_CHANGED' };
      }

      const execution = await guideQueuedTarget(threadId, guard.userId, entryId, targetCatId, authorIntent);
      reply.status(execution.status);
      return execution.result;
    },
  );

  // POST /api/threads/:threadId/queue/:entryId/steer
  app.post<{ Params: { threadId: string; entryId: string } }>(
    '/api/threads/:threadId/queue/:entryId/steer',
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;

      const parseResult = steerBodySchema.safeParse(request.body ?? {});
      if (!parseResult.success) {
        reply.status(400);
        return { error: 'Invalid body', details: parseResult.error.issues };
      }

      const entries = invocationQueue.list(threadId, guard.userId);
      const entry = entries.find((e) => e.id === entryId);
      if (!entry || !isPublicQueueEntry(entry)) {
        reply.status(404);
        return { error: '队列条目不存在', code: 'ENTRY_NOT_FOUND' };
      }
      if (entry.status !== 'queued') {
        reply.status(409);
        return { error: '条目正在处理中，无法 steer', code: 'ENTRY_PROCESSING' };
      }
      if (isSystemPinnedQueueEntry(entry)) {
        reply.status(409);
        return { error: '系统续接条目不可手动调整位置', code: 'ENTRY_POSITION_LOCKED' };
      }

      const taskSourceId = entry.execution.a2aTriggerMessageId ?? entry.payload.messageId;
      if (taskSourceId && isTaskHandoffSource(await messageStore?.getById(taskSourceId)))
        return reply.code(409).send({ error: '正式交接请先核对原执行是否退出', code: 'TASK_HANDOFF_RECHECK_REQUIRED' });

      // Steer has exactly one meaning: cancel the current target invocation and
      // immediately start this same durable queue entry. Reordering remains a
      // separate drag/move interaction and is never accepted as a Steer mode.
      const requestedTargetCatId = parseResult.data.targetCatId;
      const targetCats = queueEntryTargetCats(entry);
      const steerCatId = requestedTargetCatId ?? targetCats[0];
      if (!steerCatId) {
        reply.status(400);
        return { error: '请选择当前对话中的成员', code: 'STEER_TARGET_REQUIRED' };
      }
      const targetInThread = guard.thread.participants.includes(steerCatId as CatId);
      const targetMatchesEntry = targetCats.length === 0 || targetCats.includes(steerCatId);
      if (!targetInThread || !targetMatchesEntry) {
        reply.status(400);
        return { error: '所选成员不属于此消息的当前对话目标', code: 'INVALID_STEER_TARGET' };
      }
      const execution = await interruptQueuedTarget(threadId, guard.userId, entryId, steerCatId, request);
      reply.status(execution.status);
      return execution.result;
    },
  );

  // PATCH /api/threads/:threadId/queue/:entryId/move
  app.patch<{ Params: { threadId: string; entryId: string } }>(
    '/api/threads/:threadId/queue/:entryId/move',
    async (request, reply) => {
      const { threadId, entryId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;

      const parseResult = moveBodySchema.safeParse(request.body);
      if (!parseResult.success) {
        reply.status(400);
        return { error: 'Invalid body', details: parseResult.error.issues };
      }

      // Check if entry is processing
      const entries = invocationQueue.list(threadId, guard.userId);
      const entry = entries.find((e) => e.id === entryId);
      if (!entry || !isPublicQueueEntry(entry)) {
        reply.status(404);
        return { error: '队列条目不存在', code: 'ENTRY_NOT_FOUND' };
      }
      if (entry.status !== 'queued') {
        reply.status(409);
        return { error: '正在处理中的条目不可移动', code: 'ENTRY_PROCESSING' };
      }
      if (isSystemPinnedQueueEntry(entry)) {
        reply.status(409);
        return { error: '系统续接条目不可手动调整位置', code: 'ENTRY_POSITION_LOCKED' };
      }

      const queued = entries.filter((candidate) => candidate.status === 'queued');
      const index = queued.findIndex((candidate) => candidate.id === entryId);
      const neighborIndex = parseResult.data.direction === 'up' ? index - 1 : index + 1;
      if (neighborIndex >= 0 && neighborIndex < queued.length) {
        const neighbor = queued[neighborIndex]!;
        if (!(await invocationQueue.setPositionDurable(threadId, guard.userId, entryId, neighborIndex))) {
          reply.status(409);
          return { error: '队列状态已变化，请重试', code: 'ENTRY_PROCESSING' };
        }
        if (!(await invocationQueue.setPositionDurable(threadId, guard.userId, neighbor.id, index))) {
          reply.status(409);
          return { error: '队列状态已变化，请重试', code: 'ENTRY_PROCESSING' };
        }
      }
      await emitQueueUpdated(
        socketManager,
        guard.userId,
        threadId,
        invocationQueue.list(threadId, guard.userId),
        'reordered',
      );

      return { ok: true };
    },
  );

  // PATCH /api/threads/:threadId/queue/reorder (F175)
  app.patch<{ Params: { threadId: string } }>('/api/threads/:threadId/queue/reorder', async (request, reply) => {
    const { threadId } = request.params;
    const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
    if (!guard) return;

    const reorderSchema = z.object({
      positions: z
        .array(z.object({ entryId: z.string(), position: z.number().int().nonnegative().finite() }))
        .superRefine((items, ctx) => {
          const ids = new Set<string>();
          for (const { entryId } of items) {
            if (ids.has(entryId)) {
              ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Duplicate entryId: ${entryId}` });
            }
            ids.add(entryId);
          }
        }),
    });
    const parseResult = reorderSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid body', details: parseResult.error.issues };
    }

    const entries = invocationQueue.list(threadId, guard.userId);
    for (const { entryId } of parseResult.data.positions) {
      const entry = entries.find((e) => e.id === entryId);
      if (!entry || !isPublicQueueEntry(entry)) {
        reply.status(400);
        return { error: `Cannot reorder entry ${entryId} (not found)` };
      }
      if (entry.status !== 'queued') {
        request.log.info({ threadId, entryId, code: 'ENTRY_PROCESSING' }, 'Queue reorder rejected');
        reply.status(409);
        return { error: `Cannot reorder entry ${entryId} (processing)`, code: 'ENTRY_PROCESSING' };
      }
      if (isSystemPinnedQueueEntry(entry)) {
        reply.status(409);
        return { error: '系统续接条目不可手动调整位置', code: 'ENTRY_POSITION_LOCKED' };
      }
    }

    for (const { entryId, position } of parseResult.data.positions) {
      if (!(await invocationQueue.setPositionDurable(threadId, guard.userId, entryId, position))) {
        request.log.info(
          { threadId, entryId, code: 'ENTRY_PROCESSING', reason: 'state_changed' },
          'Queue reorder rejected',
        );
        reply.status(409);
        return { error: `Cannot reorder entry ${entryId} (state changed)`, code: 'ENTRY_PROCESSING' };
      }
    }

    await emitQueueUpdated(
      socketManager,
      guard.userId,
      threadId,
      invocationQueue.list(threadId, guard.userId),
      'reordered',
    );
    return { ok: true };
  });

  // DELETE /api/threads/:threadId/queue
  app.delete<{ Params: { threadId: string } }>('/api/threads/:threadId/queue', async (request, reply) => {
    const { threadId } = request.params;
    const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
    if (!guard) return;

    // Claim one exact ledger row at a time; the canonical claim also protects in-flight Append custody.
    const cleared: QueueEntry[] = [];
    const candidates = invocationQueue.list(threadId, guard.userId);
    for (const candidate of candidates) {
      if (!isPublicQueueEntry(candidate)) continue;
      const current = invocationQueue.getEntrySnapshot(threadId, guard.userId, candidate.id);
      if (!current || current.status === 'processing') continue;
      const claimed = await invocationQueue.claimQueuedEntryForWithdrawal(threadId, guard.userId, current.id);
      if (!claimed) continue;

      try {
        const messageIds = queueEntryMessageIds(claimed);
        const remaining = invocationQueue.list(threadId, guard.userId).filter((entry) => entry.id !== claimed.id);
        for (const messageId of messageIds) {
          const hasSibling = remaining.some((entry) => queueEntryMessageIds(entry).includes(messageId));
          if (!hasSibling) await cancelUnpublishedQueueSource(messageStore, messageId);
        }
        const removed = await invocationQueue.commitClaimedWithdrawal(threadId, claimed.id);
        if (!removed) throw new Error('Queue clear claim changed before commit');
      } catch (err) {
        await invocationQueue.restoreClaimedEntries(threadId, [claimed.id]);
        request.log.error(
          { err, entryId: claimed.id, threadId, clearedCount: cleared.length },
          'durable Queue clear stopped; unsettled entries retained',
        );
        const remaining = invocationQueue.list(threadId, guard.userId);
        await emitQueueUpdated(socketManager, guard.userId, threadId, remaining, 'withdraw_failed');
        reply.status(503);
        return {
          error:
            cleared.length > 0
              ? '只撤出了部分消息；其余消息仍保留在待处理队列中'
              : '撤出未完成，消息仍保留在待处理队列中',
          code: cleared.length > 0 ? 'QUEUE_WITHDRAWAL_PARTIAL' : 'QUEUE_WITHDRAWAL_FAILED',
          cleared: cleared.map(projectPublicQueueEntry),
          queue: await enrichQueue(remaining),
        };
      }

      queueProcessor.registerCallerDispatchQueueWithdrawal(claimed);

      try {
        await retireWithdrawnManagedWake(opts, claimed);
      } catch (err) {
        request.log.error(
          { err, entryId: claimed.id, threadId },
          'managed wake producer retirement deferred to recovery sweep',
        );
      }

      queueProcessor.unregisterEntryCompleteHook?.(claimed.id);
      cleared.push(claimed);
    }
    const remaining = invocationQueue.list(threadId, guard.userId);
    const queue = await enrichQueue(remaining);
    await emitQueueUpdated(
      socketManager,
      guard.userId,
      threadId,
      remaining,
      queue.length ? 'withdraw_failed' : 'cleared',
    );
    const result = { cleared: cleared.map(projectPublicQueueEntry), queue };
    if (queue.length) {
      reply.status(409);
      return {
        ...result,
        code: cleared.length ? 'QUEUE_WITHDRAWAL_PARTIAL' : 'QUEUE_WITHDRAWAL_FAILED',
        error: cleared.length ? '已停止部分消息；其余消息仍保留在待处理队列中' : '尚未停止，消息仍保留在待处理队列中',
      };
    }
    return result;
  });

  // POST /api/threads/:threadId/cancel/:catId — F122B AC-B9: Per-cat cancel
  app.post<{ Params: { threadId: string; catId: string } }>(
    '/api/threads/:threadId/cancel/:catId',
    async (request, reply) => {
      const { threadId, catId } = request.params;
      const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
      if (!guard) return;

      // A Stop ends this member's backoff window too: no timer may revive the
      // work the user just stopped.
      queueProcessor.forgetRetryDeferrals?.(threadId, catId);

      // A claimed entry that has not produced its first child is "preparing": it may own a
      // tracker slot but no provider turn yet. Stopping it through the ordinary cancel path
      // alone leaves its preparation running, so a preparation arriving after the Stop would
      // start a provider the user already stopped. Abort that exact preparation first.
      const preparationStop = queueProcessor.requestPreparationStop?.(threadId, catId, guard.userId);
      if (preparationStop) {
        if (invocationTracker.has(threadId, catId)) {
          invocationTracker.cancel(threadId, catId, guard.userId, 'user_cancel');
        }
        for (const m of buildCancelMessages({ cancelled: true, catIds: [catId] })) {
          socketManager.broadcastAgentMessage(m, threadId);
        }
        return { ok: true, cancelled: true, phase: 'preparing', entryId: preparationStop.entryId };
      }

      if (!invocationTracker.has(threadId, catId)) {
        const retirePending = snapshotPendingPrivateStop(threadId, guard.userId, [catId]);
        // F-invocation-stale-recovery: 404 short-circuit blocked orphan cleanup (Thread 1 bug).
        // When the in-memory tracker has no slot, the invocation may still have a persistent
        // running InvocationRecord (e.g., CLI exited before record was marked done, or process
        // restarted mid-invocation). Check the record store and mark any found record canceled
        // so F194 liveness won't classify it as a zombie forever.
        if (opts.invocationRecordStore) {
          const runningRecords = await opts.invocationRecordStore.listRunningByThread(threadId, guard.userId);
          const orphanRecord = runningRecords.find((r) => (r.targetCats as string[]).includes(catId));
          if (orphanRecord) {
            // P2 guard: only cancel the record when it's safe — i.e., when no sibling cat
            // of this multi-cat invocation still has an active tracker slot.
            // Marking a record canceled while siblings are still running would remove it from
            // liveness tracking prematurely, causing state inconsistency for the sibling.
            const siblingCats = (orphanRecord.targetCats as string[]).filter((c) => c !== catId);
            const siblingStillActive = siblingCats.some((c) => invocationTracker.has(threadId, c));
            if (siblingStillActive) {
              releaseAgentSessionLocks({ threadId, userId: guard.userId, catId }, request, 'cancel');
              // Orphan cancel skipped — a sibling cat is still active; let normal lifecycle handle it
              reply.status(404);
              return { error: '该猫当前未在执行', code: 'CAT_NOT_ACTIVE' };
            }
            // #1838: canceling the record must not strand a started provider of any member: that
            // child would leave the live list while it still blocks its thread/role.
            for (const memberCat of orphanRecord.targetCats as string[]) {
              const refusal = await refuseUnconfirmedProviderStop({
                threadId,
                userId: guard.userId,
                catId: memberCat,
                executionId: orphanRecord.id,
                request,
              });
              if (refusal) {
                reply.status(503);
                return refusal;
              }
            }

            await snapshotPendingPrivateStop(threadId, guard.userId, orphanRecord.targetCats)();
            // The whole record is canceled, so every cat's turns end with it: canceled, R settled,
            // before the record — except a cat whose R a route still claims, or whose exact CLI owner
            // is alive (this route never stops one); that producer ends them.
            // What cannot be written is left for a recovery retry: this route exists so an
            // orphan can always be cleared.
            for (const orphanCat of orphanRecord.targetCats as string[]) {
              const run = { threadId, userId: guard.userId, catId: orphanCat, executionId: orphanRecord.id, request };
              await closeExecutionChildTurns(turnClosureDeps, {
                ...run,
                status: 'canceled',
                reason: STOP_RESPONSE_REASON.userStop,
                endedAt: Date.now(),
                producerMayRemain: () => runMayStillProduce(run),
                onSettlementError: (invocationId, err) =>
                  request.log.error(
                    { err, threadId, catId: orphanCat, executionId: orphanRecord.id, invocationId },
                    'orphan turn response left for recovery retry',
                  ),
              }).catch((err: unknown) =>
                request.log.error(
                  { err, threadId, catId: orphanCat, executionId: orphanRecord.id },
                  'orphan turns left for recovery retry',
                ),
              );
            }
            await opts.invocationRecordStore.update(orphanRecord.id, { status: 'canceled' });
            // P2-1 + P2 (codex 第4轮 a5e8eea2): the WHOLE record is being canceled, so broadcast
            // done + release slot for EVERY targetCat — not just the requested one.
            // Otherwise sibling cats in a multi-cat orphan record stay stuck in the client's active
            // state and their processingSlots leak; and since the record is no longer running,
            // force-reset can't rediscover those siblings via listRunningByThread.
            const orphanCats = orphanRecord.targetCats as string[];
            for (const orphanCat of orphanCats) {
              releaseAgentSessionLocks({ threadId, userId: guard.userId, catId: orphanCat }, request, 'cancel');
            }
            const terminalOrphanCats = orphanCats.filter((orphanCat) =>
              queueProcessor.canReleaseSlotForUser(threadId, orphanCat, guard.userId),
            );
            if (terminalOrphanCats.length > 0) {
              for (const m of buildCancelMessages({ cancelled: true, catIds: terminalOrphanCats })) {
                socketManager.broadcastAgentMessage(m, threadId);
              }
            }
            for (const c of terminalOrphanCats) {
              queueProcessor.releaseSlot(threadId, c);
            }
            return { ok: true, cancelled: true };
          }
        }
        // #1838: a started child whose parent already ended is no running record, so the branch above
        // cannot reach it. Stop it through its exact parent before reporting the cat as inactive.
        const endedScopes = (await endedParentStopScopes(threadId, guard.userId)).filter(
          (scope) => scope.catId === catId,
        );
        for (const scope of endedScopes) {
          const refusal = await refuseUnconfirmedProviderStop({
            threadId,
            userId: guard.userId,
            ...scope,
            request,
            publishResponse: true,
          });
          if (refusal) {
            reply.status(503);
            return refusal;
          }
        }
        const lockRelease = releaseAgentSessionLocks({ threadId, userId: guard.userId, catId }, request, 'cancel');
        if (endedScopes.length > 0) {
          await retirePending();
          for (const m of buildCancelMessages({ cancelled: true, catIds: [catId] })) {
            socketManager.broadcastAgentMessage(m, threadId);
          }
          if (queueProcessor.canReleaseSlotForUser(threadId, catId, guard.userId))
            queueProcessor.releaseSlot(threadId, catId);
          return { ok: true, cancelled: true };
        }
        if (
          (lockRelease.releasedHolders > 0 || lockRelease.rejectedWaiters > 0) &&
          queueProcessor.canReleaseSlotForUser(threadId, catId, guard.userId)
        ) {
          await retirePending();
          for (const m of buildCancelMessages({ cancelled: true, catIds: [catId] })) {
            socketManager.broadcastAgentMessage(m, threadId);
          }
          queueProcessor.releaseSlot(threadId, catId);
          return { ok: true, cancelled: true };
        }
        if (lockRelease.releasedHolders > 0 || lockRelease.rejectedWaiters > 0) {
          return { ok: true, cancelled: false };
        }
        reply.status(404);
        return { error: '该猫当前未在执行', code: 'CAT_NOT_ACTIVE' };
      }

      const cancelResult = invocationTracker.cancel(threadId, catId, guard.userId, 'user_cancel');
      releaseAgentSessionLocks(
        { threadId, userId: guard.userId, catId },
        request,
        'cancel',
        cancelResult.executionIds ?? [],
      );
      if (cancelResult.cancelled) {
        const scopedResult = { ...cancelResult, catIds: [catId] };
        for (const m of buildCancelMessages(scopedResult)) {
          socketManager.broadcastAgentMessage(m, threadId);
        }
        releaseSlotUnlessExecutionOwnsRetirement(threadId, catId);
      }

      return { ok: true, cancelled: cancelResult.cancelled };
    },
  );

  // POST /api/threads/:threadId/force-reset — escape hatch for stuck threads
  // Bug: both Thread 1 (cancel 404 short-circuit) and Thread 2 (empty-result session stale)
  // could leave the thread in a permanently stuck state that users could not recover from.
  // This endpoint provides a last-resort manual reset:
  //   1. invocationTracker.cancelAll — aborts all active controllers + clears tracker slots
  //   2. queueProcessor.releaseSlot — clears only the canceled cats' in-memory slots
  //   3. listRunningByThread + update canceled — marks all persistent running records done
  // Returns { ok: true, canceledRecords: N }
  app.post<{ Params: { threadId: string } }>('/api/threads/:threadId/force-reset', async (request, reply) => {
    const { threadId } = request.params;
    const guard = await guardThreadOwnership(request, reply, threadStore, threadId);
    if (!guard) return;

    const retirePending = snapshotPendingPrivateStop(threadId, guard.userId);
    // #1838: a running record may still own a started provider whose stop is unconfirmed, exactly
    // like the orphan-cancel path. Consume the same exact proof *before* mutating anything: a reset
    // that canceled the parent but left that child running would hide it from the live list while it
    // still blocks the next message of the same thread and role. A cat this API still controls
    // locally is not one of those: cancelAll below aborts it through its normal path, so demanding
    // external kernel proof there would refuse a reset the product can perform itself.
    const preResetRunningRecords = opts.invocationRecordStore
      ? await opts.invocationRecordStore.listRunningByThread(threadId, guard.userId)
      : [];
    for (const record of preResetRunningRecords) {
      for (const memberCat of record.targetCats as string[]) {
        if (invocationTracker.has(threadId, memberCat)) {
          try {
            await cancelAbandonedWindowsTurns({
              threadId,
              userId: guard.userId,
              catId: memberCat,
              executionId: record.id,
              request,
              reason: STOP_RESPONSE_REASON.forceReset,
            });
          } catch (err) {
            request.log.error({ err, executionId: record.id }, 'Windows reset settlement failed');
            return reply.code(503).send({
              error: '原执行终态未能写入，请重试',
              code: 'EXECUTION_RESPONSE_SETTLEMENT_FAILED',
            });
          }
          continue;
        }
        const refusal = await refuseUnconfirmedProviderStop({
          threadId,
          userId: guard.userId,
          catId: memberCat,
          executionId: record.id,
          request,
        });
        if (refusal) {
          reply.status(503);
          return refusal;
        }
      }
    }
    // A child whose parent already ended is never in the running records above, yet it still blocks.
    for (const scope of await endedParentStopScopes(threadId, guard.userId)) {
      if (invocationTracker.has(threadId, scope.catId)) continue;
      const refusal = await refuseUnconfirmedProviderStop({
        threadId,
        userId: guard.userId,
        ...scope,
        request,
        publishResponse: true,
      });
      if (refusal) {
        reply.status(503);
        return refusal;
      }
    }
    // 1. Abort all active InvocationTracker slots (controllers + slot deletion).
    //    This clears the primary busy source (invocationTracker.has) that hasActiveExecution checks.
    //    cancelAll aborts in-flight requests and removes active slots atomically.
    //    P2 (codex 第5轮 34e07c79): use the 'cancel_all' abort reason (NOT a bespoke 'force_reset').
    //    QueueProcessor.executeEntry only routes 'user_cancel'/'cancel_all' to canceled_by_user, and
    //    only 'cancel_all' suppresses auto-resume. A custom reason falls into the plain 'canceled'
    //    branch → pause + 10s auto-recover → queued work restarts, re-busying the thread right after
    //    reset. 'cancel_all' matches force-reset's "stop everything" intent and suppresses auto-resume.
    const cancelAllResult = invocationTracker.cancelAll?.(threadId, guard.userId, 'cancel_all') ?? {
      catIds: [],
      executionIds: [],
      executionIdByCatId: {},
    };
    // The Queue reservation is canonical pre-start ownership. Tracker, record,
    // and session-lock rows are only secondary witnesses and may all still be
    // absent in the create→startAll window. Install exact retirement barriers
    // before this route performs another await, then close the durable group.
    const prestartRetirement = await queueProcessor.retireThreadPrestartProcessingGroups(threadId, guard.userId);
    if (prestartRetirement.outcome === 'terminalization_failed') {
      reply.status(503);
      return {
        error: '启动中的队列条目未能写入持久终态，请重试',
        code: 'PRESTART_TERMINALIZATION_FAILED',
      };
    }
    if (prestartRetirement.outcome === 'state_changed') {
      reply.status(409);
      return { error: '启动中的队列状态已变化，请重试', code: 'PRESTART_STATE_CHANGED' };
    }
    // Force-reset means stop, not "retry in ten seconds": clear every backoff
    // timer this thread still holds so no drain revives canceled work.
    queueProcessor.forgetRetryDeferrals?.(threadId);
    await retirePending();
    if (prestartRetirement.retiredCatIds.length > 0) {
      await emitQueueUpdated(
        socketManager,
        guard.userId,
        threadId,
        invocationQueue.list(threadId, guard.userId),
        'force_reset',
      );
    }
    const managedWakeRetirement = await opts
      .getManagedCommandWakeRecovery?.()
      ?.retireThread(threadId, guard.userId, 'force_reset');
    if (managedWakeRetirement && managedWakeRetirement.messageIds.length > 0) {
      const managedMessageIds = new Set(managedWakeRetirement.messageIds);
      const managedCarriers = invocationQueue
        .list(threadId, guard.userId)
        .filter((entry) => queueEntryMessageIds(entry).some((messageId) => managedMessageIds.has(messageId)));
      for (const carrier of managedCarriers) {
        const claimed = await invocationQueue.claimQueuedEntryForWithdrawal(threadId, guard.userId, carrier.id);
        if (!claimed) continue;
        try {
          const withdrawn = await invocationQueue.commitClaimedWithdrawal(threadId, carrier.id);
          if (!withdrawn) {
            await invocationQueue.restoreClaimedEntries(threadId, [carrier.id]);
            continue;
          }
        } catch (err) {
          await invocationQueue.restoreClaimedEntries(threadId, [carrier.id]);
          request.log.error(
            { err, entryId: carrier.id, threadId },
            'force-reset could not terminalize managed wake carrier; producer remains retired',
          );
          continue;
        }
        queueProcessor.unregisterEntryCompleteHook?.(claimed.id);
      }
      await emitQueueUpdated(
        socketManager,
        guard.userId,
        threadId,
        invocationQueue.list(threadId, guard.userId),
        'force_reset',
      );
    }
    const cancelledCatIds = cancelAllResult.catIds;
    const canceledExecutionIdsByCatId = new Map<string, Set<string>>();
    const addCanceledExecution = (catId: string, executionId: string): void => {
      const executionIds = canceledExecutionIdsByCatId.get(catId) ?? new Set<string>();
      executionIds.add(executionId);
      canceledExecutionIdsByCatId.set(catId, executionIds);
    };
    for (const [catId, executionId] of Object.entries(cancelAllResult.executionIdByCatId ?? {})) {
      addCanceledExecution(catId, executionId);
    }

    // 2+3. Collect EVERY user-owned cat whose processingSlot may still pin hasActiveExecution:
    //    cancelledCatIds (tracker slots just aborted) ∪ pre-start reservation owners ∪ running
    //    records' targetCats. The latter two cover both recordless and recorded stale slots after
    //    the tracker slot is gone, so force-reset does not leave hasActiveExecution pinned until TTL.
    //    Sources are guard.userId-scoped, but QueueProcessor slots are not; the final owner check
    //    below prevents a stale source from colliding with a newer foreign tracker slot.
    const slotsToRelease = new Set<string>([...cancelledCatIds, ...prestartRetirement.retiredCatIds]);
    // The runs cancelAll just aborted still execute here; their routes commit R as canceled.
    const abortedExecutionIds = new Set(cancelAllResult.executionIds);
    let canceledRecords = 0;
    if (opts.invocationRecordStore) {
      const runningRecords = await opts.invocationRecordStore.listRunningByThread(threadId, guard.userId);
      for (const record of runningRecords) {
        for (const c of record.targetCats as string[]) {
          slotsToRelease.add(c);
          addCanceledExecution(c, record.id);
        }
        // Every other run's turns end with its record: canceled, R settled, before the record —
        // except a cat whose R a route still claims (cancelAll just aborted it, or it is finishing
        // after an earlier Stop), or whose exact CLI owner is alive (force-reset never stops one).
        // Force-reset is the last escape hatch, so what cannot be written is left for a recovery
        // retry instead of failing the reset.
        for (const catId of record.targetCats as string[]) {
          const run = { threadId, userId: guard.userId, catId, executionId: record.id, request };
          await closeExecutionChildTurns(turnClosureDeps, {
            ...run,
            status: 'canceled',
            reason: STOP_RESPONSE_REASON.forceReset,
            endedAt: Date.now(),
            producerMayRemain: async () => abortedExecutionIds.has(record.id) || (await runMayStillProduce(run)),
            onSettlementError: (invocationId, err) =>
              request.log.error(
                { err, threadId, catId, executionId: record.id, invocationId },
                'force-reset turn response left for recovery retry',
              ),
          }).catch((err: unknown) =>
            request.log.error(
              { err, threadId, catId, executionId: record.id },
              'force-reset turns left for recovery retry',
            ),
          );
        }
        await opts.invocationRecordStore.update(record.id, { status: 'canceled' });
        canceledRecords++;
      }
    }
    // A repeated reset may find no active tracker after ending the logical turn. Its exact
    // abandoned Jobs still retain their session mutex while physical stop remains unconfirmed.
    const abandonedExecutions = queueProcessor.listAbandonedProviderTeardowns?.(threadId, guard.userId) ?? [];
    const awaitingJobStop = await Promise.all(
      abandonedExecutions.map(async (executionId) => {
        const children = (await opts.turnExecutionStore?.listByParent(executionId)) ?? [];
        const owned = children.filter(
          (child) =>
            child.parentInvocationId === executionId && child.threadId === threadId && child.userId === guard.userId,
        );
        const pending = await Promise.all(owned.map((child) => pendingWindowsJobLink(child)));
        return pending.some((state) => state !== 'none') ? [executionId] : [];
      }),
    );
    const lockRelease = releaseAgentSessionLocks({ threadId, userId: guard.userId }, request, 'force-reset', [
      ...new Set([...cancelAllResult.executionIds, ...awaitingJobStop.flat()]),
    ]);
    for (const catId of lockRelease.catIds ?? []) slotsToRelease.add(catId);

    // QueueProcessor slots are not user-scoped. Re-check ownership at the final cleanup boundary,
    // after all awaited record writes, so a foreign invocation that started during force-reset is
    // never terminal-broadcast or released by this user's stale record/lock cleanup.
    const terminalCatIds = [...slotsToRelease].filter((catId) =>
      queueProcessor.canReleaseSlotForUser(threadId, catId, guard.userId),
    );

    // Broadcast cancel + release processingSlot for EVERY still-owned cat in
    // terminalCatIds. P2 (opus-4.6 cross-cat
    // review): broadcasting only cancelledCatIds left stale records' cats without a done broadcast,
    // so the frontend "正在回复中" never cleared after force-reset (user had to F5). Doing all three
    // over the owner-filtered set keeps force-reset aligned with the orphan/normal cancel paths and
    // covers the stale case cancelAll missed without touching a foreign live slot.
    if (terminalCatIds.length > 0) {
      for (const m of buildCancelMessages({ cancelled: true, catIds: terminalCatIds })) {
        socketManager.broadcastAgentMessage(m, threadId);
      }
    }
    for (const cid of terminalCatIds) {
      // Force-reset means stop, not "retry in ten seconds". Fence both Queue
      // cleanup and a late connector wake before releasing the slot. Terminal
      // consumption is restricted to executions this reset actually canceled.
      const canceledExecutionIds = [...(canceledExecutionIdsByCatId.get(cid) ?? [])];
      if (canceledExecutionIds.length > 0) {
        queueProcessor.suppressAutoResume(threadId, cid, canceledExecutionIds);
      }
      releaseSlotUnlessExecutionOwnsRetirement(threadId, cid);
    }

    return { ok: true, canceledRecords };
  });
};

/**
 * Re-export：`resolveActiveInvocations` 的实现已迁到 domain
 * (`active-execution-service.ts`，R3 P2-1)，此处仅为既有 import 路径保持兼容。
 */
export { type ActiveInvocationProjection, type InvocationTrackerLike, resolveActiveInvocations };
