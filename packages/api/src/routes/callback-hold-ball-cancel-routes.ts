import { randomUUID } from 'node:crypto';
import type { ScheduleMutationAuditEntry } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  cancelDurableManagedGateJob,
  type DurableManagedGateJob,
  validateDurableManagedGateJob,
} from '../domains/ball-custody/durable-managed-gate-job.js';
import {
  type HoldAccessDecision,
  projectHoldOwner,
  resolveHoldAccess,
} from '../domains/ball-custody/hold-ball-access-policy.js';
import type { ManagedCommandWakeRecoverySweep } from '../domains/ball-custody/ManagedCommandWakeRecoverySweep.js';
import {
  managedCommandJobMatchesTask,
  resolveManagedCommandJob,
} from '../domains/ball-custody/managed-command-job-reference.js';
import { readManagedCommandWakeProjection } from '../domains/ball-custody/managed-command-wake-task-projection.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { type ManagedJobAccess, ManagedJobService } from '../domains/managed-job/ManagedJobService.js';
import { createModuleLogger } from '../infrastructure/logger.js';
import type { DynamicTaskDef, DynamicTaskStore } from '../infrastructure/scheduler/DynamicTaskStore.js';
import type { TaskRunnerV2 } from '../infrastructure/scheduler/TaskRunnerV2.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';
import { requireCallbackPrincipal } from './callback-auth-prehandler.js';
import { cancelManagedWakeIfTaskMatches } from './callback-hold-ball-routes.js';
import {
  findHoldBallTask,
  isCancelableHoldBallTask,
  isCancelableHoldJobRecord,
  isHoldBallTask,
  isPendingHoldBallTask,
  readHoldLifecycle,
} from './hold-ball-cancel.js';
import { formatHoldOwnerName, persistHoldTerminalVisibility } from './hold-ball-terminal-visibility.js';
import { resolveManagedHoldTriggerUserId } from './managed-hold-trigger-user.js';

const log = createModuleLogger('routes/callback-hold-ball-cancel');

const holdBallFeedbackSchema = z.object({
  threadId: z.string().min(1).max(100),
  taskId: z.string().min(1).max(200).optional(),
  catId: z.string().min(1).max(100).optional(),
});

export interface HoldBallCancelRouteDeps {
  dynamicTaskStore: DynamicTaskStore;
  taskRunner: TaskRunnerV2;
  messageStore: IMessageStore;
  socketManager: SocketManager;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  ownerUserId: string;
  managedCommandWakeRecovery?: Pick<ManagedCommandWakeRecoverySweep, 'recoverTask'>;
  scheduleMutationAuditStore: {
    deleteTaskWithAudit(taskId: string, audit: ScheduleMutationAuditEntry): boolean;
    setTaskEnabledWithAudit(taskId: string, enabled: boolean, audit: ScheduleMutationAuditEntry): boolean;
    updateTaskParamsAndEnabledWithAudit(
      taskId: string,
      currentParams: Record<string, unknown>,
      nextParams: Record<string, unknown>,
      enabled: boolean,
      audit: ScheduleMutationAuditEntry,
    ): boolean;
  };
  /** Injectable exact-task fence for route tests; defaults to the managed runner registry. */
  cancelManagedWakeIfTaskMatches?: (taskId: string, threadId: string, catId: string) => boolean;
  onHoldBallCancelFeedback?: (input: {
    taskId: string;
    threadId: string;
    userId: string;
    catId: string;
  }) => void | Promise<void>;
}

async function isThreadVisibleToUser(
  deps: HoldBallCancelRouteDeps,
  userId: string,
  threadId: string,
): Promise<boolean> {
  const visible = await deps.threadStore.list(userId);
  return visible.some((thread) => thread.id === threadId);
}

async function authorizeHoldAccess(
  deps: HoldBallCancelRouteDeps,
  request: FastifyRequest,
  task: DynamicTaskDef,
  reply: FastifyReply,
): Promise<{ threadId: string; access: HoldAccessDecision } | null> {
  const threadId = task.deliveryThreadId;
  if (!threadId) {
    reply.status(403);
    return null;
  }
  const thread = await deps.threadStore.get(threadId);
  if (!thread) {
    reply.status(403);
    return null;
  }

  let principal = request.callbackPrincipal;
  if (principal?.kind === 'invocation' && readManagedCommandWakeProjection(task)?.jobId) {
    // Admission and later reads/cancellation must agree on the same thread-owned
    // identity for an internal scheduler invocation. Other users retain theirs.
    principal = {
      ...principal,
      userId: await resolveManagedHoldTriggerUserId({
        actorUserId: principal.userId,
        threadId,
        threadStore: { get: () => thread },
      }),
    };
  }
  const operatorUserId = principal ? null : resolveDirectLocalAuthorizationUserId(request);
  const principalCanAccessThread = principal
    ? principal.kind === 'invocation'
      ? principal.threadId === threadId
      : await isThreadVisibleToUser(deps, principal.userId, threadId)
    : false;
  const operatorCanAccessThread = operatorUserId ? await isThreadVisibleToUser(deps, operatorUserId, threadId) : false;
  const access = resolveHoldAccess({
    task,
    thread,
    ...(principal ? { callbackPrincipal: principal } : {}),
    ...(operatorUserId ? { operatorUserId } : {}),
    configuredOwnerUserId: deps.ownerUserId,
    principalCanAccessThread,
    operatorCanAccessThread,
  });
  if (!access) {
    reply.status(principal || operatorUserId ? 403 : 401);
    return null;
  }
  return { threadId, access };
}

async function authorizeOperatorThreadAccess(
  deps: HoldBallCancelRouteDeps,
  request: FastifyRequest,
  threadId: string,
  reply: FastifyReply,
): Promise<string | null> {
  if (request.callbackPrincipal) {
    reply.status(403);
    return null;
  }
  const operatorUserId = resolveDirectLocalAuthorizationUserId(request);
  if (!operatorUserId) {
    reply.status(401);
    return null;
  }
  if (operatorUserId !== deps.ownerUserId || !(await isThreadVisibleToUser(deps, operatorUserId, threadId))) {
    reply.status(403);
    return null;
  }
  return operatorUserId;
}

function cancelExactManagedRunner(deps: HoldBallCancelRouteDeps, taskId: string, threadId: string, catId: string) {
  const cancel = deps.cancelManagedWakeIfTaskMatches ?? cancelManagedWakeIfTaskMatches;
  cancel(taskId, threadId, catId);
}

function projectLifecycle(lifecycle: ReturnType<typeof readHoldLifecycle>, access: HoldAccessDecision) {
  if (!lifecycle || access.lifecycleVisibility === 'full') return lifecycle;
  return { mode: lifecycle.mode, status: lifecycle.status };
}

function mayCancelHold(task: DynamicTaskDef, access: HoldAccessDecision): boolean {
  return !readManagedCommandWakeProjection(task)?.jobId || access.actor.role !== 'thread_collaborator';
}

function jobAccess(access: HoldAccessDecision, threadId: string): ManagedJobAccess {
  return access.actor.kind === 'operator'
    ? { kind: 'operator', userId: access.actor.userId, threadId }
    : { userId: access.actor.userId, catId: access.actor.id, threadId };
}

async function observeHoldStatus(
  deps: HoldBallCancelRouteDeps,
  task: DynamicTaskDef,
  access: HoldAccessDecision,
  tailBytes?: number,
) {
  const jobId = readManagedCommandWakeProjection(task)?.jobId;
  if (!jobId) {
    // Timer and legacy carriers do not enter the managed-job database in this predicate.
    return { job: undefined, cancelable: mayCancelHold(task, access) && isCancelableHoldBallTask(task) };
  }
  if (!task.deliveryThreadId || access.lifecycleVisibility !== 'full') return { job: undefined, cancelable: false };
  const service = new ManagedJobService(undefined, 4, deps.ownerUserId);
  const principal = jobAccess(access, task.deliveryThreadId);
  const snapshot = await service.readStatus(principal, jobId, { tailBytes });
  if (!managedCommandJobMatchesTask(task, snapshot.job)) return { job: undefined, cancelable: false };
  return {
    cancelable: mayCancelHold(task, access) && isCancelableHoldJobRecord(snapshot.status),
    job: {
      ...snapshot.status,
      ...(tailBytes
        ? {
            tail: snapshot.tail,
            transitions: snapshot.transitions?.slice(-25).map((entry) => ({
              revision: entry.revision,
              at: entry.updatedAt,
              state: entry.terminalStatus ?? entry.state,
              epoch: entry.supervisorEpoch,
              fence: entry.supervisorFence,
            })),
          }
        : {}),
    },
  };
}

function createHoldCancelAudit(
  deps: HoldBallCancelRouteDeps,
  taskId: string,
  threadId: string,
  access: HoldAccessDecision,
): ScheduleMutationAuditEntry {
  return {
    auditId: `hold-cancel-${randomUUID()}`,
    ownerUserId: deps.ownerUserId,
    actorKind: access.actor.kind === 'operator' ? 'cvo' : 'cat',
    actorId: access.actor.id,
    action: 'delete',
    taskId,
    detail: {
      resourceKind: 'hold_ball',
      threadId,
      ownerCatId: access.owner.catId,
      ownerUserId: access.owner.userId,
      accessRole: access.actor.role,
      authKind: access.actor.authKind,
    },
    createdAt: Date.now(),
  };
}

function persistHoldCancellation(
  deps: HoldBallCancelRouteDeps,
  task: DynamicTaskDef,
  audit: ScheduleMutationAuditEntry,
  retain = false,
) {
  const command = readManagedCommandWakeProjection(task);
  const durableJob = resolveManagedCommandJob(task);
  if (!durableJob && !command?.jobId && !retain) {
    return { applied: deps.scheduleMutationAuditStore.deleteTaskWithAudit(task.id, audit), durableJob };
  }
  const cancellationRequestedAt = Date.now();
  const nextParams = {
    ...task.params,
    holdLifecycle: {
      ...(task.params.holdLifecycle as Record<string, unknown>),
      status: 'cancel_requested',
      cancellationRequestedAt:
        (task.params.holdLifecycle as Record<string, unknown>).cancellationRequestedAt ?? cancellationRequestedAt,
      cancelledBy:
        (task.params.holdLifecycle as Record<string, unknown>).cancelledBy ?? `${audit.actorKind}:${audit.actorId}`,
    },
  };
  const pauseAudit: ScheduleMutationAuditEntry = { ...audit, action: 'pause' };
  const applied = deps.scheduleMutationAuditStore.updateTaskParamsAndEnabledWithAudit(
    task.id,
    task.params,
    nextParams,
    false,
    pauseAudit,
  );
  return { applied, durableJob };
}

/**
 * Both durable shapes cancel through the same off-loop worker, so the identity reads inside cancel + inspect
 * never run on this HTTP loop. A valid pre-SQLite descriptor (no recordStorage) is carried as it is: it is
 * not re-admitted, re-owned or rewritten to reach the new path.
 */
async function cancelDurableGateIfPresent(
  durableJob: DurableManagedGateJob | undefined,
  taskId: string,
  access: HoldAccessDecision,
  operatorUserId: string,
): Promise<ReturnType<typeof cancelDurableManagedGateJob> | null> {
  if (!durableJob || !validateDurableManagedGateJob(durableJob, taskId)) return null;
  const service = new ManagedJobService(undefined, 4, operatorUserId);
  if (durableJob.recordStorage === 'sqlite_v1') {
    return service.cancelOffLoop(jobAccess(access, durableJob.wakeTarget.threadId), durableJob.jobId);
  }
  return service.cancelDescriptorOffLoop(durableJob, {
    cancelledBy: `${access.actor.kind}:${access.actor.id}:${access.actor.userId}`,
    reason: 'explicit_hold_cancel',
  });
}

type DurableHoldCancellationState =
  | 'ordinary_cancelled'
  | 'retained_pending'
  | 'durable_pending'
  | 'durable_cancelled'
  | 'durable_conflict';

function resolveDurableHoldCancellationState(
  durableJob: DurableManagedGateJob | undefined,
  outcome: ReturnType<typeof cancelDurableManagedGateJob> | null,
): DurableHoldCancellationState {
  if (!durableJob) return 'ordinary_cancelled';
  if (outcome?.state === 'pending') return 'durable_pending';
  if (outcome?.state === 'cancelled') return 'durable_cancelled';
  return 'durable_conflict';
}

function cancellationVisibilityMessage(catId: string, state: DurableHoldCancellationState): string {
  const catName = formatHoldOwnerName(catId);
  if (state === 'retained_pending') return `🏓 ${catName} 持球取消已受理，原命令终态仍待核实`;
  if (state === 'ordinary_cancelled') return `🏓 ${catName} 持球已取消`;
  if (state === 'durable_pending') return `🏓 ${catName} 持球取消已受理，等待 durable gate 终止`;
  if (state === 'durable_cancelled') return `🏓 ${catName} 持球已取消`;
  return `🏓 ${catName} 持球取消尚未受理，请重试或检查 durable gate 身份`;
}

export function registerHoldBallCancelRoutes(app: FastifyInstance, deps: HoldBallCancelRouteDeps): void {
  const { dynamicTaskStore, taskRunner, messageStore, socketManager } = deps;

  /**
   * F167 #1449 Slice 1 — Task-ID-independent hold observability.
   *
   * An MCP caller can query "do I have an active hold?" without knowing the
   * internal task ID. This closes the gap reported by mindfn: managed commands
   * that held the ball had no read surface to check hold status, leading to
   * operators killing healthy processes because they looked "stuck".
   *
   * Auth: invocation callback token (x-invocation-id + x-callback-token).
   * The principal's threadId + catId are extracted, so no query params needed.
   */
  app.get('/api/callbacks/hold-ball/current', async (request, reply) => {
    const principal = requireCallbackPrincipal(request, reply);
    if (!principal) return;

    // agent_key principals don't carry threadId — require invocation auth
    if (principal.kind !== 'invocation') {
      reply.status(403);
      return { error: 'Hold status requires invocation-scoped auth (not agent_key)' };
    }

    const { threadId, catId } = principal;
    const createdBy = `hold-ball:${catId}`;

    // Query by (threadId, catId) — no task ID required
    const candidates = dynamicTaskStore.findByDeliveryThreadAndCreatedBy(threadId, createdBy);
    const holdTasks = candidates.filter((t) => isHoldBallTask(t));

    // Observable hold = pending OR retired-with-running-managed-command.
    // The latter is a disabled carrier whose managed command is still running —
    // still cancelable and must be discoverable without a task ID (#1449 AC).
    const pendingHold = holdTasks.find((t) => isPendingHoldBallTask(t));
    const observableCandidates = pendingHold ? [pendingHold] : holdTasks;
    for (const observableHold of observableCandidates) {
      // Authorize before inspecting an execution, including retired carriers.
      const authorization = await authorizeHoldAccess(deps, request, observableHold, reply);
      if (!authorization) return { error: 'Not authorized to read holds in this thread' };
      const observation = await observeHoldStatus(deps, observableHold, authorization.access);
      if (!pendingHold && !observation.cancelable) continue;
      const lifecycle = readHoldLifecycle(observableHold);
      return {
        hasActiveHold: isPendingHoldBallTask(observableHold),
        taskId: observableHold.id,
        catId,
        threadId,
        cancelable: observation.cancelable,
        lifecycle: projectLifecycle(lifecycle, authorization.access),
        job: observation.job,
        owner: projectHoldOwner(authorization.access.owner, authorization.access.lifecycleVisibility),
        access: {
          role: authorization.access.actor.role,
          lifecycleVisibility: authorization.access.lifecycleVisibility,
        },
      };
    }
    return { hasActiveHold: false, taskId: null, catId, threadId, lifecycle: null };
  });

  app.post<{ Params: { taskId: string } }>('/api/callbacks/hold-ball/:taskId/recheck', async (request, reply) => {
    const task = findHoldBallTask(request.params.taskId, dynamicTaskStore);
    if (!task) return reply.code(404).send({ error: 'Hold task not found' });
    const authorization = await authorizeHoldAccess(deps, request, task, reply);
    if (!authorization) return;
    if (authorization.access.lifecycleVisibility !== 'full')
      return reply.code(403).send({ error: 'Only the command principal or operator may recheck its execution' });
    try {
      const waitOutcome = await deps.managedCommandWakeRecovery?.recoverTask(task.id, true);
      const command = readManagedCommandWakeProjection(task);
      const jobId = command?.jobId ?? command?.durableJob?.jobId;
      if (!jobId || !task.deliveryThreadId)
        return {
          outcome: waitOutcome === undefined ? 'unknown' : 'observed',
          taskId: task.id,
          recovery: dynamicTaskStore.getManagedCommandRecoveryState?.(task.id)?.fact,
        };
      const service = new ManagedJobService(undefined, 4, deps.ownerUserId);
      const principal = jobAccess(authorization.access, task.deliveryThreadId);
      const { job } = await service.readStatus(principal, jobId);
      if (!managedCommandJobMatchesTask(task, job)) return { outcome: 'unknown', taskId: task.id };
      // This existing owner observation can prove cleanup/termination. It never calls start or submit.
      await service.reconcileJob(principal, job.jobId);
      return {
        outcome: 'observed',
        taskId: task.id,
        waitOutcome,
        job: (await service.readStatus(principal, job.jobId)).status,
        recovery: dynamicTaskStore.getManagedCommandRecoveryState?.(task.id)?.fact,
      };
    } catch (err) {
      log.warn({ err, taskId: task.id }, 'Managed hold recheck could not observe original execution');
      return reply.code(503).send({ outcome: 'unknown', taskId: task.id });
    }
  });

  app.get<{ Params: { taskId: string }; Querystring: { tailBytes?: string } }>(
    '/api/callbacks/hold-ball/:taskId/status',
    async (request, reply) => {
      const { taskId } = request.params;
      const task = findHoldBallTask(taskId, dynamicTaskStore);
      if (!task) {
        reply.status(404);
        return { error: 'Hold task not found or not a hold-ball task' };
      }

      const authorization = await authorizeHoldAccess(deps, request, task, reply);
      if (!authorization) {
        return { error: 'Not authorized to read holds in this thread' };
      }
      const tailBytes = request.query.tailBytes === undefined ? undefined : Number(request.query.tailBytes);
      if (tailBytes !== undefined && (!Number.isSafeInteger(tailBytes) || tailBytes < 1 || tailBytes > 65_536)) {
        reply.status(400);
        return { error: 'tailBytes must be an integer between 1 and 65536' };
      }
      if (tailBytes && authorization.access.lifecycleVisibility !== 'full') {
        reply.status(403);
        return { error: 'Only the command principal or operator may read job output' };
      }

      const lifecycle = readHoldLifecycle(task);
      const status = lifecycle?.status ?? (task.enabled ? 'active' : 'inactive');
      const catId = task.createdBy?.replace('hold-ball:', '') ?? 'unknown';
      const observation = await observeHoldStatus(deps, task, authorization.access, tailBytes);
      return {
        taskId,
        status,
        cancelable: observation.cancelable,
        catId,
        lifecycle: projectLifecycle(lifecycle, authorization.access),
        recovery:
          authorization.access.lifecycleVisibility === 'full'
            ? dynamicTaskStore.getManagedCommandRecoveryState?.(task.id)?.fact
            : undefined,
        job: observation.job,
        owner: projectHoldOwner(authorization.access.owner, authorization.access.lifecycleVisibility),
        access: {
          role: authorization.access.actor.role,
          canCancel: observation.cancelable,
          lifecycleVisibility: authorization.access.lifecycleVisibility,
        },
      };
    },
  );

  app.delete<{ Params: { taskId: string }; Querystring: { withFeedback?: string } }>(
    '/api/callbacks/hold-ball/:taskId',
    async (request, reply) => {
      const { taskId } = request.params;
      const withFeedback = request.query.withFeedback === '1' || request.query.withFeedback === 'true';
      let task = findHoldBallTask(taskId, dynamicTaskStore);
      if (!task) {
        reply.status(404);
        return { error: 'Hold task not found or not a hold-ball task' };
      }

      const authorization = await authorizeHoldAccess(deps, request, task, reply);
      if (!authorization) {
        return { error: 'Not authorized to cancel holds in this thread' };
      }

      const { threadId, access } = authorization;
      if (!mayCancelHold(task, access)) {
        reply.status(403);
        return { error: 'Only the command principal or operator may cancel this job' };
      }
      const priorState = readManagedCommandWakeProjection(task)?.state;
      const retained = dynamicTaskStore.reconcileRetainedManagedCommand?.(task) ?? 'absent';
      if (retained === 'conflict') {
        reply.status(409);
        return { error: 'Hold task was replaced or already completed', code: 'HOLD_TASK_REPLACED' };
      }
      if (retained === 'not_started') {
        const reconciled = dynamicTaskStore.getById(taskId);
        if (!reconciled) {
          reply.status(409);
          return { error: 'Hold task was replaced or already completed', code: 'HOLD_TASK_REPLACED' };
        }
        task = reconciled;
        // A repeated click on a stale bubble must not duplicate visibility or
        // reach a newer runner occupying the same thread/cat slot.
        if (priorState === 'not_started')
          return {
            status: 'ok',
            cancelled: true,
            taskId,
            owner: projectHoldOwner(access.owner, access.lifecycleVisibility),
            actor: { kind: access.actor.kind, id: access.actor.id, role: access.actor.role },
          };
      } else if (!isCancelableHoldBallTask(task)) {
        reply.status(404);
        return { error: 'Hold task not found or not a hold-ball task' };
      }
      const audit = createHoldCancelAudit(deps, taskId, threadId, access);
      const mutation = persistHoldCancellation(deps, task, audit, retained !== 'absent');
      if (!mutation.applied) {
        reply.status(409);
        return { error: 'Hold task was replaced or already completed', code: 'HOLD_TASK_REPLACED' };
      }
      taskRunner.unregister(taskId);
      const catId = access.owner.catId;
      // F295: the deleted task may already have been replaced in the same thread+cat slot.
      // Fence by taskId so a stale bubble cannot terminate the replacement command.
      if (retained !== 'not_started') cancelExactManagedRunner(deps, taskId, threadId, catId);
      const durableCancellation = await cancelDurableGateIfPresent(
        mutation.durableJob,
        taskId,
        access,
        deps.ownerUserId,
      );
      const durableDescriptorInvalid = Boolean(mutation.durableJob && !durableCancellation);
      const cancellationState =
        retained === 'pending' && !mutation.durableJob
          ? 'retained_pending'
          : resolveDurableHoldCancellationState(mutation.durableJob, durableCancellation);
      const isDurableCancellation = cancellationState !== 'ordinary_cancelled';
      const durableCancelled = cancellationState === 'durable_cancelled';
      const durableConflict = cancellationState === 'durable_conflict';
      log.info(
        { taskId, threadId, ownerCatId: catId, actor: access.actor, durableCancellation, durableDescriptorInvalid },
        durableConflict
          ? 'F261: durable hold cancellation could not be admitted'
          : isDurableCancellation
            ? 'F261: durable hold cancellation requested by authorized actor'
            : 'F167: hold_ball cancelled by authorized actor',
      );

      if (withFeedback && deps.onHoldBallCancelFeedback) {
        try {
          await deps.onHoldBallCancelFeedback({ taskId, threadId, userId: access.actor.userId, catId });
        } catch (err) {
          log.warn({ taskId, threadId, err }, 'F222 UX-3: failed to trigger hold_ball cancel feedback');
        }
      }

      try {
        const cancelMessage = cancellationVisibilityMessage(catId, cancellationState);
        await persistHoldTerminalVisibility(
          { messageStore, socketManager },
          {
            taskId,
            threadId,
            userId: access.owner.userId ?? access.actor.userId,
            content: cancelMessage,
            catId,
            outcome: cancellationState,
            idempotencySuffix: 'cancel',
          },
        );
      } catch (err) {
        log.warn({ taskId, threadId, err }, 'F167 Phase J: failed to post hold cancel visibility message');
      }

      if (durableConflict) reply.status(409);
      else if (cancellationState === 'retained_pending' || (durableCancellation && !durableCancelled))
        reply.status(202);
      return {
        status: durableConflict
          ? 'conflict'
          : cancellationState === 'retained_pending' || (durableCancellation && !durableCancelled)
            ? 'pending'
            : 'ok',
        cancelled: isDurableCancellation ? durableCancelled : true,
        ...(isDurableCancellation && !durableConflict ? { cancellationRequested: true } : {}),
        taskId,
        owner: projectHoldOwner(access.owner, access.lifecycleVisibility),
        actor: { kind: access.actor.kind, id: access.actor.id, role: access.actor.role },
      };
    },
  );

  app.post('/api/callbacks/hold-ball/feedback', async (request, reply) => {
    const parsed = holdBallFeedbackSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    const { threadId, taskId, catId } = parsed.data;
    const userId = await authorizeOperatorThreadAccess(deps, request, threadId, reply);
    if (!userId) {
      return { error: 'Not authorized to report hold feedback in this thread' };
    }

    if (!deps.onHoldBallCancelFeedback) {
      reply.status(503);
      return { error: 'Hold feedback is not configured' };
    }

    await deps.onHoldBallCancelFeedback({
      taskId: taskId ?? 'hold-ball-stale',
      threadId,
      userId,
      catId: catId ?? 'unknown',
    });

    return { status: 'ok', feedback: true };
  });
}
