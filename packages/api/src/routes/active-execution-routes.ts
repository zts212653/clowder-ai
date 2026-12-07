import type {
  ActiveExecutionListResponse,
  ActiveExecutionProjection,
  LifecycleActiveRun,
  LifecycleInputCapabilities,
} from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { listPendingHoldWaits } from '../domains/ball-custody/hold-wait-projection.js';
import {
  listManagedCommandExecutions,
  type ManagedCommandExecution,
} from '../domains/cats/services/agents/invocation/active-execution-service.js';
import type { NativeControlReceiptPort } from '../domains/cats/services/agents/invocation/NativeControlReceipt.js';
import { resolveThreadAccess, threadAccessDeniedBody } from '../domains/cats/services/session/thread-access-policy.js';
import type { IThreadStore, Thread } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../domains/cats/services/stores/ports/TurnExecutionStore.js';
import type { DynamicTaskDef } from '../infrastructure/scheduler/DynamicTaskStore.js';
import { migrateStoredProjectPath } from '../utils/persistent-project-path.js';
import { resolveUserId } from '../utils/request-identity.js';
import { isWindowsProviderFinalizing } from '../utils/windows-provider-host.js';
import { projectHoldWaits } from './active-hold-wait-projection.js';
import { nativeControlReceiptHooks, nativeLiveControlCommand } from './native-control-receipts.js';

export interface LiveExecutionCandidate {
  readonly activeRun?: LifecycleActiveRun;
  readonly preparing?: true;
  readonly catId: string;
  readonly startedAt: number;
  readonly executionId?: string;
  /** Exact child identity; projected for navigation only after the principal check. */
  readonly invocationId?: string;
  /** Runtime principal. Visibility and control authority are separate decisions. */
  readonly ownerUserId?: string;
  readonly controlSource?: 'tracker' | 'process_owner' | 'unavailable';
  /** Exact request-owned input capability, projected from the live dispatcher. */
  readonly inputCapabilities?: LifecycleInputCapabilities;
  readonly executionKind?: ActiveExecutionProjection['executionKind'];
}

interface ActiveExecutionTracker {
  getUserId(threadId: string, catId: string): string | null;
  getExecutionId?(threadId: string, catId: string): string | undefined;
}

/** 稀疏 live 候选来源（F297 AC-D3）：只收窄 live 定性；managed command 由自己的投影读取。 */
export type LiveExecutionCandidateSnapshotSource = (
  userId: string,
  request: FastifyRequest,
) => Promise<{ readonly threadIds: readonly string[]; readonly complete: boolean }>;

export interface ActiveExecutionRouteDeps {
  readonly controlReceipts?: () => NativeControlReceiptPort | undefined;
  readonly threadStore: IThreadStore;
  readonly turnExecutions?: Pick<ITurnExecutionStore, 'get'>;
  /**
   * F297 AC-D3：把 F295 的 4 秒 project scan 从 O(T) 收窄到 O(A)。这里只读取
   * live/child 候选；managed-command 表随后会为完整投影读取一次，不能在候选阶段重复读取。
   * 缺省（未接线）时退回全量扫描，行为不变。
   */
  readonly buildLiveCandidateSnapshot?: LiveExecutionCandidateSnapshotSource;
  readonly invocationTracker: ActiveExecutionTracker;
  readonly dynamicTaskStore?: {
    getAll(): DynamicTaskDef[];
    listManagedCommandCandidates?(): DynamicTaskDef[];
    listHoldWaitCandidates?(): DynamicTaskDef[];
  };
  readonly resolveLiveExecutions: (
    threadId: string,
    userId: string,
    request: FastifyRequest,
  ) => Promise<LiveExecutionCandidate[]>;
  /** Absence is authoritative only when the process-owner snapshot is complete. */
  readonly isLiveExecutionControlPlaneComplete?: (request: FastifyRequest) => Promise<boolean>;
  readonly cancelExactLiveInvocation: (input: {
    threadId: string;
    userId: string;
    catId: string;
    executionId: string;
    candidate: LiveExecutionCandidate;
    providerFinalizing: boolean;
    finalizingStopReadFailed?: boolean;
    request: FastifyRequest;
  }) =>
    | {
        cancelled: boolean;
        cancellationRequested?: boolean;
        stopIntentPersistence?: 'unconfirmed';
        phase?: 'preparing';
        entryId?: string;
        reconciled?: boolean;
        controlPlaneUnavailable?: boolean;
        error?: string;
        code?: string;
      }
    | Promise<{
        cancelled: boolean;
        cancellationRequested?: boolean;
        stopIntentPersistence?: 'unconfirmed';
        phase?: 'preparing';
        entryId?: string;
        reconciled?: boolean;
        controlPlaneUnavailable?: boolean;
        error?: string;
        code?: string;
      }>;
  /**
   * Reconcile an exact execution that disappeared between projection and Stop.
   * This runs only after the process-owner snapshot is complete and no newer
   * controllable execution for the same cat exists.
   */
  readonly reconcileInactiveLiveInvocation?: (input: {
    threadId: string;
    userId: string;
    catId: string;
    executionId: string;
    request: FastifyRequest;
  }) =>
    | {
        reconciled: boolean;
        replacement?: boolean;
        controlPlaneUnavailable?: boolean;
        error?: string;
        code?: string;
      }
    | Promise<{
        reconciled: boolean;
        replacement?: boolean;
        controlPlaneUnavailable?: boolean;
        error?: string;
        code?: string;
      }>;
}

const cancelLiveBodySchema = z
  .object({
    catId: z.string().min(1).max(100),
    expectedInvocationId: z.string().min(1).max(256).optional(),
    expectedPreparation: z.literal(true).optional(),
  })
  .strict();
const activeExecutionQuerySchema = z.union([
  z.object({ projectPath: z.string().min(1).max(4096) }).strict(),
  z.object({ scope: z.literal('all') }).strict(),
]);

type ActiveProjectionStage = 'candidate_enumeration' | 'owner_truth' | 'classification_assembly' | 'total';

function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 1_000) / 1_000;
}

function traceActiveProjectionStage(
  request: FastifyRequest,
  stage: ActiveProjectionStage | 'single_flight_join',
  durationMs: number,
  counts: { threadCount?: number; scanTargetCount?: number; executionCount?: number } = {},
): void {
  request.log.info(
    {
      feature: 'F295',
      measurement: 'active_execution_projection',
      resourceScope: (request.query as { scope?: string } | undefined)?.scope === 'all' ? 'user' : 'user_project',
      stage,
      durationMs,
      ...counts,
    },
    '[F295] active execution projection stage completed',
  );
}

/** `listByProject` is already user-index scoped; retain the legacy owner/system guard against malformed indexes. */
function canProjectThread(thread: Thread, userId: string): boolean {
  return thread.createdBy === 'system' || thread.createdBy === userId;
}

function unresolvedExecutionId(threadId: string, candidate: LiveExecutionCandidate): string {
  return `unresolved:${threadId}:${candidate.catId}:${candidate.startedAt}`;
}

/**
 * Occupancy identity for a run this viewer does not own.
 *
 * The real `task.id` is a capability handle, not just a label: it resolves at
 * `GET/DELETE /api/callbacks/hold-ball/:taskId`, whose authorization is
 * thread-scoped rather than principal-scoped. Publishing it would have turned a
 * foreign scheduler round into a discoverable read-and-cancel handle, so foreign
 * rows carry a stable but deliberately unresolvable id instead.
 */
function foreignOccupancyExecutionId(threadId: string, catId: string, startedAt: number): string {
  return `occupied:${threadId}:${catId}:${startedAt}`;
}

function canControlLiveExecution(thread: Thread, userId: string, candidate: LiveExecutionCandidate): boolean {
  const ownerUserId = candidate.ownerUserId ?? userId;
  if (ownerUserId === userId) return true;
  return thread.createdBy === userId && (ownerUserId === 'scheduler' || ownerUserId === 'system');
}

function isFinalizingLiveExecution(threadId: string, userId: string, candidate: LiveExecutionCandidate): boolean {
  return Boolean(
    candidate.executionId &&
      candidate.invocationId &&
      isWindowsProviderFinalizing({
        executionId: candidate.executionId,
        invocationId: candidate.invocationId,
        threadId,
        userId: candidate.ownerUserId ?? userId,
        catId: candidate.catId,
      }),
  );
}

function projectLiveExecution(
  thread: Thread,
  userId: string,
  candidate: LiveExecutionCandidate,
): ActiveExecutionProjection {
  const canControl = canControlLiveExecution(thread, userId, candidate);
  const finalizing = isFinalizingLiveExecution(thread.id, userId, candidate);
  const realExecutionId = candidate.executionId ?? unresolvedExecutionId(thread.id, candidate);
  const executionId = canControl
    ? realExecutionId
    : foreignOccupancyExecutionId(thread.id, candidate.catId, candidate.startedAt);
  return {
    executionId,
    ...(canControl && candidate.invocationId ? { turnInvocationId: candidate.invocationId } : {}),
    threadId: thread.id,
    threadTitle: thread.title,
    catId: candidate.catId,
    kind: 'live_invocation',
    ...(finalizing ? { phase: 'finalizing' as const } : {}),
    ...(candidate.preparing ? { phase: 'preparing' as const } : {}),
    ...(canControl && candidate.executionKind ? { executionKind: candidate.executionKind } : {}),
    startedAt: candidate.startedAt,
    cancelability: canControl
      ? {
          state: 'cancelable',
          target: {
            kind: 'live_invocation',
            threadId: thread.id,
            catId: candidate.catId,
            executionId: realExecutionId,
          },
        }
      : {
          state: 'not_cancelable',
          reason: 'foreign_principal',
        },
    ...(canControl && candidate.inputCapabilities ? { inputCapabilities: candidate.inputCapabilities } : {}),
  };
}

function sortExecutions(executions: ActiveExecutionProjection[]): ActiveExecutionProjection[] {
  return executions.sort(
    (left, right) =>
      left.startedAt - right.startedAt ||
      left.threadId.localeCompare(right.threadId) ||
      left.executionId.localeCompare(right.executionId),
  );
}

/**
 * managed command → 列表投影。判别式**不在这里**：它属于 domain 的
 * `listManagedCommandExecutions`（PR #3748 R3 P2-1）。以前这里有一份独立的
 * active/retired 判别拷贝，Sidebar 又有另一份候选判别，两份漂移就会让
 * "执行列表说在跑、Sidebar 说 done"。现在两个 consumer 共用同一个枚举器。
 *
 * PR #3763（rebase 合流）：枚举器 principal-blind——thread access 是可见性边界
 * （threadById 只含该用户可读的 thread），trigger ownership 只决定"能不能停"，
 * 不决定"能不能看见"。把 scheduler 拥有的 round 从列表里滤掉会让被占用的
 * cat slot 看起来空闲，新工作在隐形占用者后面排队。投影不携带 command 文本；
 * foreign 行的 executionId 用不可解析的合成 id（真 task.id 是 capability handle）。
 */
function projectManagedCommandExecution(
  execution: ManagedCommandExecution,
  userId: string,
  threadById: ReadonlyMap<string, Thread>,
): ActiveExecutionProjection | null {
  const thread = threadById.get(execution.threadId);
  if (!thread) return null;
  const ownedByViewer = execution.userId === userId;
  return {
    executionId: ownedByViewer
      ? execution.taskId
      : foreignOccupancyExecutionId(thread.id, execution.catId, execution.startedAt),
    threadId: thread.id,
    threadTitle: thread.title,
    catId: execution.catId,
    kind: 'managed_command',
    activity: execution.activity,
    startedAt: execution.startedAt,
    cancelability: ownedByViewer
      ? { state: 'cancelable', target: { kind: 'managed_command', taskId: execution.taskId } }
      : { state: 'not_cancelable', reason: 'foreign_principal' },
  };
}

async function requireAccessibleThread(
  request: FastifyRequest<{ Params: { threadId: string } }>,
  reply: FastifyReply,
  threadStore: IThreadStore,
  action: 'read' | 'cancel',
): Promise<{ userId: string; thread: Thread; visibleThreads?: readonly Thread[] } | null> {
  const userId = resolveUserId(request);
  if (!userId) {
    reply.status(401).send({ error: 'Identity required', code: 'AUTH_REQUIRED' });
    return null;
  }
  const thread = await threadStore.get(request.params.threadId);
  const decision = await resolveThreadAccess({
    threadStore,
    thread,
    userId,
    request: { resource: 'executions', action },
  });
  if (decision.status !== 200) {
    reply.status(decision.status).send(threadAccessDeniedBody(decision));
    return null;
  }
  if (!thread) throw new Error('Thread access policy allowed a missing thread');
  return {
    userId,
    thread,
    ...(decision.basis === 'user_index' ? { visibleThreads: decision.visibleThreads } : {}),
  };
}

/**
 * F297 AC-D3：用稀疏候选收窄 project scan 的定性面。
 *
 * **降级方向与 Sidebar 相反，这是刻意的。** 两处漏报的后果不同：
 * - Sidebar 漏报 → 该行显示 `idle`（少显示，用户无损）⇒ 知识不完整时 **fail-closed**。
 * - 本列表漏报 → 正在跑的执行**不出现在可取消列表里**，用户想停也停不掉（功能损坏）
 *   ⇒ 知识不完整时 **fail-open**：退回全量扫描，宁可多花往返也不能少一条。
 *
 * 因此只有快照**完整**时才收窄；未接线、读失败、`complete=false` 一律走全量。
 */
async function buildActiveExecutionList(
  projectPath: string | null,
  userId: string,
  request: FastifyRequest,
  deps: ActiveExecutionRouteDeps,
): Promise<ActiveExecutionListResponse> {
  const totalStartedAt = performance.now();
  const candidateStartedAt = performance.now();
  // A store without the narrow selectors falls back to one full read per request, shared by both faces.
  let allTasks: DynamicTaskDef[] | undefined;
  const readAllTasks = () => (allTasks ??= deps.dynamicTaskStore?.getAll() ?? []);
  const managed = listManagedCommandExecutions(
    deps.dynamicTaskStore?.listManagedCommandCandidates?.() ?? readAllTasks(),
  );
  const holds = listPendingHoldWaits(deps.dynamicTaskStore?.listHoldWaitCandidates?.() ?? readAllTasks());
  let snapshot: Awaited<ReturnType<LiveExecutionCandidateSnapshotSource>> | undefined;
  try {
    snapshot = await deps.buildLiveCandidateSnapshot?.(userId, request);
  } catch {
    /* fall back to complete enumeration */
  }
  const sparse =
    snapshot?.complete === true &&
    (projectPath === null
      ? deps.threadStore.listCandidates !== undefined
      : deps.threadStore.hasByProject !== undefined && deps.threadStore.listProjectCandidates !== undefined);
  const candidateIds = new Set([
    ...(snapshot?.threadIds ?? []),
    ...managed.map((item) => item.threadId),
    ...holds.map((item) => item.threadId),
  ]);
  const visibleThreads: Thread[] = [];
  if (sparse) {
    visibleThreads.push(
      ...(await (projectPath === null
        ? deps.threadStore.listCandidates!(userId, [...candidateIds])
        : deps.threadStore.listProjectCandidates!(userId, projectPath, [...candidateIds]))),
    );
  } else {
    visibleThreads.push(
      ...(await (projectPath === null
        ? deps.threadStore.list(userId)
        : deps.threadStore.listByProject(userId, projectPath))),
    );
  }
  const threads = visibleThreads.filter(
    (thread) => (projectPath === null || thread.projectPath === projectPath) && canProjectThread(thread, userId),
  );
  traceActiveProjectionStage(request, 'candidate_enumeration', elapsedMs(candidateStartedAt), {
    threadCount: threads.length,
  });
  if (
    projectPath !== null &&
    threads.length === 0 &&
    (!sparse || !(await deps.threadStore.hasByProject?.(userId, projectPath)))
  ) {
    throw new ActiveProjectionProjectNotFoundError();
  }
  const threadById = new Map(threads.map((thread) => [thread.id, thread]));
  const ownerTruthStartedAt = performance.now();
  const liveIds = snapshot?.complete ? new Set(snapshot.threadIds) : undefined;
  const scanTargets = liveIds ? threads.filter((thread) => liveIds.has(thread.id)) : threads;
  traceActiveProjectionStage(request, 'owner_truth', elapsedMs(ownerTruthStartedAt), {
    threadCount: threads.length,
    scanTargetCount: scanTargets.length,
  });
  const classificationStartedAt = performance.now();
  const liveGroups = await Promise.all(
    scanTargets.map(async (thread) => {
      try {
        const live = await deps.resolveLiveExecutions(thread.id, userId, request);
        const candidates = await Promise.all(
          live.map(async (candidate) => {
            const turn =
              candidate.invocationId && canControlLiveExecution(thread, userId, candidate)
                ? await deps.turnExecutions?.get(candidate.invocationId)
                : undefined;
            // The candidate's label is not authority for its role; use the exact owned child.
            return {
              ...candidate,
              executionKind:
                turn?.invocationId === candidate.invocationId &&
                turn?.threadId === thread.id &&
                turn?.userId === userId &&
                turn?.catId === candidate.catId
                  ? turn.executionKind
                  : undefined,
            };
          }),
        );
        return { thread, candidates, unavailable: false };
      } catch (error) {
        if (projectPath !== null) throw error;
        request.log.warn({ err: error, threadId: thread.id }, 'Global execution project read unavailable');
        return { thread, candidates: [], unavailable: true };
      }
    }),
  );
  const executions = liveGroups.flatMap(({ thread, candidates }) =>
    candidates
      // Only queue-owned preparation is visible before a live run or durable child exists.
      .filter(
        (candidate) =>
          candidate.controlSource !== 'tracker' || candidate.preparing || candidate.activeRun || candidate.invocationId,
      )
      .map((candidate) => ({
        ...projectLiveExecution(thread, userId, candidate),
        ...(projectPath === null ? { projectPath: thread.projectPath } : {}),
      })),
  );

  for (const execution of managed) {
    const managedExecution = projectManagedCommandExecution(execution, userId, threadById);
    if (managedExecution)
      executions.push({
        ...managedExecution,
        ...(projectPath === null ? { projectPath: threadById.get(execution.threadId)!.projectPath } : {}),
      });
  }
  const unavailableProjectPaths = [
    ...new Set(liveGroups.filter((group) => group.unavailable).map((group) => group.thread.projectPath)),
  ];
  const waits = projectHoldWaits(holds, userId, threadById, projectPath === null);
  const response: ActiveExecutionListResponse =
    projectPath === null
      ? {
          scope: 'all',
          executions: sortExecutions(executions),
          waits,
          ...(unavailableProjectPaths.length ? { unavailableProjectPaths } : {}),
        }
      : { projectPath, executions: sortExecutions(executions), waits };
  traceActiveProjectionStage(request, 'classification_assembly', elapsedMs(classificationStartedAt), {
    threadCount: threads.length,
    scanTargetCount: scanTargets.length,
    executionCount: response.executions.length,
  });
  traceActiveProjectionStage(request, 'total', elapsedMs(totalStartedAt), {
    threadCount: threads.length,
    scanTargetCount: scanTargets.length,
    executionCount: response.executions.length,
  });
  return response;
}

class ActiveProjectionProjectNotFoundError extends Error {}

function activeProjectionKey(userId: string, projectPath: string | null): string {
  return JSON.stringify([userId, projectPath]);
}

export function registerActiveExecutionRoutes(app: FastifyInstance, deps: ActiveExecutionRouteDeps): void {
  const activeBuilds = new Map<string, Promise<ActiveExecutionListResponse>>();

  app.get<{ Params: { threadId: string } }>('/api/threads/:threadId/executions/active', async (request, reply) => {
    const access = await requireAccessibleThread(request, reply, deps.threadStore, 'read');
    if (!access) return;
    return buildActiveExecutionList(access.thread.projectPath, access.userId, request, deps);
  });

  app.get<{ Querystring: { projectPath?: string; scope?: 'all' } }>(
    '/api/executions/active',
    async (request, reply) => {
      const userId = resolveUserId(request);
      if (!userId) {
        reply.status(401);
        return { error: 'Identity required', code: 'AUTH_REQUIRED' };
      }
      const parsed = activeExecutionQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        reply.status(400);
        return { error: 'Invalid project selector', code: 'INVALID_REQUEST' };
      }
      const allProjects = 'scope' in parsed.data;
      const projectPath = 'projectPath' in parsed.data ? await migrateStoredProjectPath(parsed.data.projectPath) : null;
      if (!allProjects && !projectPath) {
        reply.status(404);
        return { error: 'Project not found', code: 'PROJECT_NOT_FOUND' };
      }

      const key = activeProjectionKey(userId, projectPath);
      const existing = activeBuilds.get(key);
      const joinedAt = performance.now();
      let build = existing;
      if (!build) {
        build = buildActiveExecutionList(projectPath, userId, request, deps).finally(() => {
          if (activeBuilds.get(key) === build) activeBuilds.delete(key);
        });
        activeBuilds.set(key, build);
      }

      try {
        const response = await build;
        if (existing) {
          traceActiveProjectionStage(request, 'single_flight_join', elapsedMs(joinedAt), {
            executionCount: response.executions.length,
          });
        }
        return response;
      } catch (error) {
        if (error instanceof ActiveProjectionProjectNotFoundError) {
          reply.status(404);
          return { error: 'Project not found', code: 'PROJECT_NOT_FOUND' };
        }
        throw error;
      }
    },
  );

  app.post<{
    Params: { threadId: string; executionId: string };
    Body: { catId: string; expectedInvocationId?: string; expectedPreparation?: true };
  }>(
    '/api/threads/:threadId/executions/live/:executionId/cancel',
    nativeControlReceiptHooks(deps.controlReceipts, nativeLiveControlCommand),
    async (request, reply) => {
      const access = await requireAccessibleThread(request, reply, deps.threadStore, 'cancel');
      if (!access) return;
      const parsed = cancelLiveBodySchema.safeParse(request.body);
      if (!parsed.success) {
        reply.status(400);
        return { error: 'Invalid request body', code: 'INVALID_REQUEST' };
      }

      const { threadId, executionId } = request.params;
      const { catId, expectedInvocationId, expectedPreparation } = parsed.data;
      const liveCandidates = await deps.resolveLiveExecutions(threadId, access.userId, request);
      let candidate = liveCandidates.find(
        (item) =>
          item.catId === catId &&
          item.executionId === executionId &&
          canControlLiveExecution(access.thread, access.userId, item),
      );
      if (!candidate) {
        // A foreign principal's execution is occupancy, not a capability. Keep
        // its identity masked and never run viewer-scoped cleanup against the
        // occupied cat merely because the supplied id is not controllable.
        if (
          liveCandidates.some(
            (item) => item.catId === catId && !canControlLiveExecution(access.thread, access.userId, item),
          )
        ) {
          reply.status(409);
          return { error: '该执行已结束或无法取消', code: 'EXECUTION_NOT_ACTIVE' };
        }
        const replacement = liveCandidates.find(
          (item) => item.catId === catId && canControlLiveExecution(access.thread, access.userId, item),
        );
        if (expectedInvocationId || expectedPreparation) {
          if (deps.isLiveExecutionControlPlaneComplete && !(await deps.isLiveExecutionControlPlaneComplete(request)))
            return reply
              .code(503)
              .send({ error: '执行控制面暂时不可用，请重试', code: 'EXECUTION_CONTROL_UNAVAILABLE' });
          return reply.code(409).send({
            error: replacement ? '该执行已被更新的回合替代' : '该执行已结束或无法取消',
            code: replacement ? 'EXECUTION_REPLACED' : 'EXECUTION_NOT_ACTIVE',
          });
        }
        if (replacement?.executionId) {
          candidate = replacement;
        } else if (deps.reconcileInactiveLiveInvocation) {
          const result = await deps.reconcileInactiveLiveInvocation({
            threadId,
            userId: access.userId,
            catId,
            executionId,
            request,
          });
          if (result.controlPlaneUnavailable) {
            reply.status(503);
            return {
              error: result.error ?? '执行控制面暂时不可用，请重试',
              code: result.code ?? 'EXECUTION_CONTROL_UNAVAILABLE',
            };
          }
          return {
            ok: true,
            cancelled: false,
            reconciled: result.reconciled,
            ...(result.replacement ? { replaced: true } : {}),
          };
        } else {
          return { ok: true, cancelled: false, reconciled: false };
        }
      }

      if (expectedInvocationId && candidate.invocationId !== expectedInvocationId)
        return reply.code(candidate.invocationId ? 409 : 503).send({
          error: candidate.invocationId ? '该回合已被新的执行替代' : '当前执行身份暂不可核验',
          code: candidate.invocationId ? 'EXECUTION_REPLACED' : 'EXECUTION_CONTROL_UNAVAILABLE',
        });
      let finalizingStopReadFailed = false;
      if (expectedInvocationId) {
        try {
          const turn = await deps.turnExecutions?.get(expectedInvocationId);
          if (!turn)
            return reply.code(503).send({ error: '原回合身份暂不可核验', code: 'EXECUTION_CONTROL_UNAVAILABLE' });
          if (
            turn.parentInvocationId !== executionId ||
            turn.threadId !== threadId ||
            turn.catId !== catId ||
            turn.userId !== (candidate.ownerUserId ?? access.userId)
          )
            return reply.code(409).send({ error: '原回合不属于这个执行对象', code: 'EXECUTION_REPLACED' });
          if (turn.status !== 'running')
            return reply.code(409).send({ error: '原回合已经结束', code: 'EXECUTION_NOT_ACTIVE' });
        } catch (err) {
          if (candidate.controlSource !== 'tracker' || !isFinalizingLiveExecution(threadId, access.userId, candidate))
            throw err;
          request.log.error({ err, invocationId: expectedInvocationId }, 'could not read the Windows finalizing turn');
          finalizingStopReadFailed = true;
        }
      }
      // Keep the tracker compare and its synchronous cancel adjacent: the canonical
      // child read above may have yielded while this slot moved to a newer parent.
      if (
        candidate.controlSource === 'tracker' &&
        deps.invocationTracker.getExecutionId?.(threadId, catId) !== candidate.executionId
      )
        return reply.code(409).send({ error: '运行槽已被新的执行替代', code: 'EXECUTION_REPLACED' });

      const result = await deps.cancelExactLiveInvocation({
        threadId,
        userId: access.userId,
        catId,
        executionId: candidate.executionId ?? executionId,
        candidate,
        providerFinalizing: isFinalizingLiveExecution(threadId, access.userId, candidate),
        ...(finalizingStopReadFailed ? { finalizingStopReadFailed } : {}),
        request,
      });
      if (result.controlPlaneUnavailable) {
        reply.status(503);
        return {
          error: result.error ?? '执行控制面暂时不可用，请重试',
          code: result.code ?? 'EXECUTION_CONTROL_UNAVAILABLE',
        };
      }
      const stopReceipt =
        result.stopIntentPersistence === 'unconfirmed' ? { stopIntentPersistence: 'unconfirmed' } : {};
      if (result.cancellationRequested)
        return reply.code(202).send({
          ok: true,
          status: 'pending',
          cancelled: false,
          cancellationRequested: true,
          ...stopReceipt,
        });
      return {
        ok: true,
        cancelled: result.cancelled,
        ...stopReceipt,
        ...(result.phase ? { phase: result.phase } : {}),
        ...(result.entryId ? { entryId: result.entryId } : {}),
        ...(result.reconciled ? { reconciled: true } : {}),
        ...(candidate.executionId !== executionId ? { replaced: true } : {}),
      };
    },
  );
}
