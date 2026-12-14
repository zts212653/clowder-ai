import { isDeepStrictEqual } from 'node:util';
import { createCatId, type TaskItem } from '@cat-cafe/shared';
import { createModuleLogger } from '../../infrastructure/logger.js';
import type { InvocationTracker } from '../cats/services/agents/invocation/InvocationTracker.js';
import type { IMessageStore, StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import {
  ordinaryTaskExpectation,
  sameTaskExecution,
  type TaskMutationActor,
} from '../cats/services/stores/ports/OrdinaryTaskMutation.js';
import type { IProposalStore } from '../cats/services/stores/ports/ProposalStore.js';
import type { ITaskStore } from '../cats/services/stores/ports/TaskStore.js';
import { isOrdinaryImplementTask } from '../cats/services/stores/ports/TaskStoreContract.js';
import type { IThreadStore } from '../cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore, TurnExecutionRecord } from '../cats/services/stores/ports/TurnExecutionStore.js';
import { MessageKeys } from '../cats/services/stores/redis-keys/message-keys.js';
import { ProposalKeys } from '../cats/services/stores/redis-keys/proposals/proposal-keys.js';
import { ThreadKeys } from '../cats/services/stores/redis-keys/thread-keys.js';
import type { TaskApprovedDelegateProvider } from './action-subject-delegate-contract.js';
import { adoptOrdinaryTaskTenant } from './adopt-ordinary-task-tenant.js';
import { matchesApprovedTaskIdentity } from './approved-development-proposal.js';
import type { LegacyTaskExecutionResolver } from './LegacyTaskExecution.js';
import { assertTaskHandoffSource, authorizeTaskHandoff, currentTaskDelegates } from './OrdinaryTaskHandoffAuthority.js';
import {
  OrdinaryTaskHandoffError,
  type OrdinaryTaskHandoffInput,
  type OrdinaryTaskHandoffRequest,
  type OrdinaryTaskHandoffResult,
} from './OrdinaryTaskHandoffContract.js';
import {
  assignedManualRecoveryTask,
  bindManualRecoveryExecution,
  manualRecoveryRecord,
} from './task-manual-recovery.js';

const log = createModuleLogger('ball-custody/ordinary-task-handoff');

export interface OrdinaryTaskHandoffDeps {
  tasks: ITaskStore;
  messages: Pick<IMessageStore, 'getById' | 'updateExtra'>;
  threads: Pick<IThreadStore, 'get'>;
  proposals?: Pick<IProposalStore, 'get'>;
  delegates?: TaskApprovedDelegateProvider;
  turns: Pick<ITurnExecutionStore, 'get'> &
    Partial<Pick<ITurnExecutionStore, 'recordProviderTeardown' | 'transitionTerminal'>>;
  dispatchAuthority?: {
    keys(request: OrdinaryTaskHandoffRequest): string[];
    assertCurrent(source: StoredMessage, request: OrdinaryTaskHandoffRequest): Promise<void>;
  };
  legacy?: Pick<LegacyTaskExecutionResolver, 'resolve'>;
  providerIsStopped?: (ref: NonNullable<TaskItem['executionRef']>, userId: string) => Promise<boolean>;
  stopExecution?: (ref: NonNullable<TaskItem['executionRef']>, userId: string) => Promise<boolean>;
  tracker?: Pick<InvocationTracker, 'cancelExact' | 'getActiveSlots'>;
  onExecutionReleased?: (threadId: string) => void | Promise<void>;
}

/**
 * Bounded automatic provider probing window, measured from the Queue entry's
 * `enqueuedAt` (entry age), not from a particular recovery attempt. Past this
 * window the handoff stops auto-probing a still-unconfirmed provider exit and
 * reports `blocked`, expecting an explicit `recheck` — this is intentional: a
 * backlogged entry must not keep spawning probes for every retry.
 */
export const TASK_HANDOFF_AUTO_WAIT_MS = 120_000;

function hasReleaseEvidence(turn: TurnExecutionRecord): boolean {
  return (
    turn.status !== 'running' &&
    (turn.providerTeardownAt !== undefined ||
      (turn.providerLifecycleTracked === true &&
        turn.providerStartedAt === undefined &&
        turn.terminalReason === 'process_restart'))
  );
}

/** Orchestrates existing Task/Message/execution owners. It owns no state or recovery loop. */
export class OrdinaryTaskHandoffService {
  private readonly pendingStops = new Map<string, Promise<void>>();

  constructor(readonly deps: OrdinaryTaskHandoffDeps) {}

  async prepare(input: OrdinaryTaskHandoffInput): Promise<OrdinaryTaskHandoffRequest> {
    let task = await this.deps.tasks.get(input.taskId);
    if (!task || !isOrdinaryImplementTask(task) || !task.ownerCatId || task.status === 'done')
      throw new OrdinaryTaskHandoffError('ordinary_task_unavailable');
    if (!task.userId) {
      if (input.actor.threadId !== task.threadId || input.actor.catId !== task.ownerCatId)
        throw new OrdinaryTaskHandoffError('task_issuer_has_no_standing');
      task = await adoptOrdinaryTaskTenant({
        task,
        userId: input.actor.userId,
        tasks: this.deps.tasks,
        threads: this.deps.threads,
      });
      if (!task?.ownerCatId) throw new OrdinaryTaskHandoffError('task_thread_authority_mismatch');
    }
    if (!Number.isSafeInteger(input.expectedOwnerRevision) || (task.ownerRevision ?? 0) !== input.expectedOwnerRevision)
      throw new OrdinaryTaskHandoffError('task_assignment_changed');
    const request: OrdinaryTaskHandoffRequest = {
      v: 1,
      issuerCreatedAt: input.issuerCreatedAt,
      taskId: task.id,
      expected: ordinaryTaskExpectation(task),
      issuer: {
        userId: input.actor.userId,
        catId: input.actor.catId,
        threadId: input.actor.threadId,
        invocationId: input.actor.invocationId,
      },
      targetCatId: input.targetCatId,
      targetThreadId: input.targetThreadId,
      ownerCatId: input.targetThreadId === task.threadId ? input.targetCatId : task.ownerCatId,
      stopPrevious: input.stopPrevious === true,
      ...(await this.anchor(task, input.targetCatId, input.targetThreadId)),
    };
    await authorizeTaskHandoff(this.deps, task, request);
    return request;
  }

  private async anchor(task: TaskItem, catId: string, threadId: string) {
    if (threadId === task.threadId) return {};
    const exact = (await currentTaskDelegates(task, this.deps.delegates)).find(
      (d) => d.catId === catId && d.threadId === threadId,
    );
    if (exact) return { approvedAnchor: exact };
    const previousId = task.lastAppliedHandoffMessageRef?.slice('message:'.length);
    const previous = previousId ? await this.deps.messages.getById(previousId) : null;
    return previous?.extra?.taskHandoff?.approvedAnchor
      ? { approvedAnchor: previous.extra.taskHandoff.approvedAnchor }
      : {};
  }

  async apply(
    sourceMessageId: string,
    legacyStopAcceptedAt?: number,
    enqueuedAt?: number,
  ): Promise<OrdinaryTaskHandoffResult> {
    try {
      return await this.applyCurrent(sourceMessageId, legacyStopAcceptedAt, enqueuedAt);
    } catch (error) {
      if (error instanceof OrdinaryTaskHandoffError) return { kind: 'refused', reason: error.code };
      throw error;
    }
  }

  private async applyCurrent(
    sourceMessageId: string,
    legacyStopAcceptedAt?: number,
    enqueuedAt?: number,
  ): Promise<OrdinaryTaskHandoffResult> {
    const source = await this.deps.messages.getById(sourceMessageId);
    if (source?.extra?.taskHandoffInvalid) throw new OrdinaryTaskHandoffError('task_handoff_source_invalid');
    if (source?.extra?.taskHandoffWithdrawn) throw new OrdinaryTaskHandoffError('task_handoff_withdrawn');
    if (source?.extra?.taskManualRecovery) {
      const record = source.extra.taskManualRecovery;
      const task = await assignedManualRecoveryTask(
        this.deps,
        source,
        source.userId,
        source.threadId,
        record.targetCatId,
      );
      if (task.executionRef) return { kind: 'refused', reason: 'execution_changed' };
      const blocked = await this.manualRecoveryBlocker(source.userId, record.oldExecutionRef);
      return blocked ? { kind: 'refused', reason: blocked } : { kind: 'applied', task };
    }
    const request = source?.extra?.taskHandoff;
    if (!source || !request) return { kind: 'refused', reason: 'task_handoff_source_missing' };
    assertTaskHandoffSource(source, request);
    let task = await this.deps.tasks.get(request.taskId);
    if (!task || !isOrdinaryImplementTask(task)) return { kind: 'refused', reason: 'ordinary_task_unavailable' };
    const applied = task.lastAppliedHandoffMessageRef === `message:${sourceMessageId}`;
    const revision = request.expected.ownerRevision + Number(request.expected.ownerCatId !== request.ownerCatId);
    if (applied) {
      if (
        task.userId !== request.issuer.userId ||
        task.ownerCatId !== request.ownerCatId ||
        (task.ownerRevision ?? 0) !== revision
      )
        return { kind: 'refused', reason: 'task_assignment_changed' };
      await this.assertCurrentSource(sourceMessageId, request);
      return { kind: 'replayed', task };
    }
    if (
      task.ownerCatId !== request.expected.ownerCatId ||
      task.threadId !== request.expected.threadId ||
      (task.ownerRevision ?? 0) !== request.expected.ownerRevision ||
      (task.lastAppliedHandoffMessageRef ?? null) !== request.expected.lastAppliedHandoffMessageRef
    )
      return { kind: 'refused', reason: 'task_assignment_changed' };
    await this.assertCurrentSource(sourceMessageId, request);
    task = await this.adoptLegacyExecution(task);
    if (task.executionRef) {
      const mayProbe = enqueuedAt === undefined || Date.now() < enqueuedAt + TASK_HANDOFF_AUTO_WAIT_MS;
      if (!(await this.releaseStoppedExecution(task, mayProbe))) {
        if (
          request.stopPrevious &&
          sameTaskExecution(task.executionRef, request.expected.executionRef) &&
          source.extra?.taskHandoffStopAcceptedAt === undefined &&
          legacyStopAcceptedAt === undefined
        ) {
          await this.requestPreviousStop(sourceMessageId, task.executionRef, request);
          if (await this.releaseStoppedExecution(task, mayProbe)) {
            return this.applyCurrent(sourceMessageId, legacyStopAcceptedAt, enqueuedAt);
          }
        }
        return { kind: 'waiting', task, executionRef: task.executionRef };
      }
      const released = await this.deps.tasks.get(task.id);
      if (!released) return { kind: 'refused', reason: 'ordinary_task_unavailable' };
      task = released;
    }
    const current = task;
    const result = await this.deps.tasks.mutateOrdinaryTask(
      {
        kind: 'handoff',
        taskId: task.id,
        expected: { ...request.expected, executionRef: null },
        ownerCatId: createCatId(request.ownerCatId),
        messageRef: `message:${sourceMessageId}`,
      },
      await this.authorityFence(sourceMessageId, current, request),
    );
    return result.kind === 'updated' || result.kind === 'replayed'
      ? { kind: result.kind === 'updated' ? 'applied' : 'replayed', task: result.task }
      : { kind: 'refused', reason: result.kind === 'refused' ? result.reason : 'ordinary_task_unavailable' };
  }

  private requestPreviousStop(
    sourceId: string,
    execution: NonNullable<TaskItem['executionRef']>,
    request: OrdinaryTaskHandoffRequest,
  ): Promise<void> {
    const pending = this.pendingStops.get(sourceId);
    if (pending) return pending;
    const stop = (async () => {
      const [source, current] = await Promise.all([
        this.deps.messages.getById(sourceId),
        this.deps.tasks.get(request.taskId),
      ]);
      if (!source?.extra?.taskHandoff || JSON.stringify(source.extra.taskHandoff) !== JSON.stringify(request))
        throw new OrdinaryTaskHandoffError('task_handoff_source_changed');
      assertTaskHandoffSource(source, request);
      if (source.extra.taskHandoffWithdrawn) throw new OrdinaryTaskHandoffError('task_handoff_withdrawn');
      if (source.extra.taskHandoffStopAcceptedAt !== undefined) return;
      if (
        !current ||
        current.status === 'done' ||
        current.userId !== request.issuer.userId ||
        current.ownerCatId !== request.expected.ownerCatId ||
        (current.ownerRevision ?? 0) !== request.expected.ownerRevision ||
        !sameTaskExecution(current.executionRef, execution)
      )
        return;

      const { catId, threadId, invocationId, parentInvocationId } = execution;
      const { userId } = request.issuer;
      const tracker = this.deps.tracker;
      const activeChild = tracker?.getActiveSlots(threadId).find((slot) => slot.catId === catId)?.activeRun;
      const tracked =
        (!activeChild || activeChild.invocationId === invocationId) &&
        tracker?.cancelExact(threadId, catId, parentInvocationId, userId, 'task_handoff').cancelled;
      if (!tracked && !(await this.deps.stopExecution?.(execution, userId))) return;

      const recorded = await this.deps.messages.updateExtra(sourceId, { taskHandoffStopAcceptedAt: Date.now() });
      if (!recorded) throw new Error('Could not record the accepted Task handoff Stop');
    })().finally(() => this.pendingStops.delete(sourceId));
    this.pendingStops.set(sourceId, stop);
    return stop;
  }

  private async authorityFence(source: string, task: TaskItem, request: OrdinaryTaskHandoffRequest) {
    const previousId = request.expected.lastAppliedHandoffMessageRef?.slice('message:'.length);
    const previous = previousId ? await this.deps.messages.getById(previousId) : null;
    const predecessor = previous?.extra?.taskHandoff;
    const predecessorSnapshot = JSON.stringify(predecessor);
    const proposals = [request.approvedAnchor, predecessor?.approvedAnchor].flatMap((anchor) => {
      const id = /^proposal:([^:]+):/.exec(anchor?.evidenceRef ?? '')?.[1];
      return id ? [ProposalKeys.detail(id)] : [];
    });
    const watchKeys = [
      ...(this.deps.dispatchAuthority?.keys(request) ?? []),
      MessageKeys.detail(source),
      ThreadKeys.detail(task.threadId),
      ThreadKeys.detail(request.issuer.threadId),
      ThreadKeys.detail(request.targetThreadId),
      ...(task.sourceMessageId ? [MessageKeys.detail(task.sourceMessageId)] : []),
      ...(previousId ? [MessageKeys.detail(previousId)] : []),
      ...proposals,
    ];
    return {
      watchKeys,
      assertCurrent: async () => {
        const currentPrevious = previousId ? await this.deps.messages.getById(previousId) : null;
        if (JSON.stringify(currentPrevious?.extra?.taskHandoff) !== predecessorSnapshot)
          throw new OrdinaryTaskHandoffError('task_handoff_predecessor_changed');
        await this.assertCurrentSource(source, request);
      },
    };
  }

  private async assertCurrentSource(id: string, request: OrdinaryTaskHandoffRequest) {
    const source = await this.deps.messages.getById(id);
    if (!source?.extra?.taskHandoff || JSON.stringify(source.extra.taskHandoff) !== JSON.stringify(request))
      throw new OrdinaryTaskHandoffError('task_handoff_source_changed');
    assertTaskHandoffSource(source, request);
    const currentTask = await this.deps.tasks.get(request.taskId);
    if (!currentTask || !isOrdinaryImplementTask(currentTask) || currentTask.status === 'done')
      throw new OrdinaryTaskHandoffError('ordinary_task_unavailable');
    await authorizeTaskHandoff(this.deps, currentTask, request);
    await this.deps.dispatchAuthority?.assertCurrent(source, request);
  }

  async adoptLegacyExecution(task: TaskItem): Promise<TaskItem> {
    if (task.ownerRevision !== undefined || task.executionRef) return task;
    const legacy = await this.deps.legacy?.resolve(task);
    if (!legacy || legacy.kind === 'unknown') throw new OrdinaryTaskHandoffError('task_legacy_execution_unknown');
    if (legacy.kind === 'idle') return task;
    const result = await this.deps.tasks.mutateOrdinaryTask({
      kind: 'adopt_legacy_execution',
      taskId: task.id,
      expected: ordinaryTaskExpectation(task),
      execution: legacy.execution,
    });
    if (result.kind !== 'updated' && result.kind !== 'replayed')
      throw new OrdinaryTaskHandoffError('task_assignment_changed');
    return result.task;
  }

  private async taskForQueuedHandoff(source: StoredMessage) {
    const request = source.extra?.taskHandoff;
    if (!request || source.deliveryStatus === 'canceled' || source.extra?.taskHandoffWithdrawn) return;
    const task = await this.deps.tasks.get(request.taskId);
    if (
      !task ||
      !isOrdinaryImplementTask(task) ||
      task.status === 'done' ||
      task.userId !== source.userId ||
      task.ownerCatId !== request.expected.ownerCatId ||
      (task.ownerRevision ?? 0) !== request.expected.ownerRevision ||
      task.threadId !== request.expected.threadId ||
      (task.lastAppliedHandoffMessageRef ?? null) !== request.expected.lastAppliedHandoffMessageRef
    )
      return;
    return { request, task };
  }

  async describeQueuedWait(source: StoredMessage, enqueuedAt: number) {
    const handoff = await this.taskForQueuedHandoff(source);
    if (!handoff?.task.executionRef || !handoff.task.ownerCatId) return;
    const turn = await this.readExactTurn(handoff.task);
    if (turn && hasReleaseEvidence(turn)) return;
    const deadlineAt = enqueuedAt + TASK_HANDOFF_AUTO_WAIT_MS;
    return {
      phase: Date.now() < deadlineAt ? ('waiting' as const) : ('blocked' as const),
      reason: turn?.status === 'running' ? ('execution_active' as const) : ('exit_unconfirmed' as const),
      ownerCatId: handoff.task.ownerCatId,
      deadlineAt,
    };
  }

  /** Explicit check of the old binding. Only the ordinary Queue claim can start the successor. */
  async recheckQueuedHandoff(source: StoredMessage): Promise<boolean> {
    const handoff = await this.taskForQueuedHandoff(source);
    if (!handoff) return false;
    await this.assertCurrentSource(source.id, handoff.request);
    return this.releaseStoppedExecution(handoff.task);
  }

  private async readExactTurn(
    task: Pick<TaskItem, 'userId' | 'executionRef'>,
  ): Promise<TurnExecutionRecord | undefined> {
    const ref = task.executionRef;
    if (!ref) return;
    const turn = await this.deps.turns.get(ref.invocationId);
    if (
      turn?.invocationId === ref.invocationId &&
      turn.userId === task.userId &&
      turn.threadId === ref.threadId &&
      turn.catId === ref.catId &&
      turn.parentInvocationId === ref.parentInvocationId
    )
      return turn;
  }

  private async observeExecutionStop(
    userId: string | undefined,
    ref: NonNullable<TaskItem['executionRef']>,
    probeProvider: boolean,
  ) {
    const identity = { userId, executionRef: ref };
    const turn = await this.readExactTurn(identity);
    if (
      !turn ||
      !probeProvider ||
      hasReleaseEvidence(turn) ||
      !userId ||
      !(await this.deps.providerIsStopped?.(ref, userId))
    )
      return turn;
    // The supervisor observed the exact carrier gone now. Preserve any earlier terminal and its time.
    const verifiedAt = Date.now();
    await this.deps.turns.recordProviderTeardown?.(ref.invocationId, verifiedAt);
    if (turn.status === 'running')
      await this.deps.turns.transitionTerminal?.(ref.invocationId, {
        status: 'interrupted',
        endedAt: verifiedAt,
        terminalReason: 'provider_stopped',
        providerTeardownAt: verifiedAt,
      });
    return this.readExactTurn(identity);
  }

  async releaseStoppedExecution(task: TaskItem, probeProvider = true): Promise<boolean> {
    const ref = task.executionRef;
    if (!ref) return true;
    const turn = await this.observeExecutionStop(task.userId, ref, probeProvider);
    if (!turn || !hasReleaseEvidence(turn)) return false;
    const result = await this.deps.tasks.mutateOrdinaryTask({
      kind: 'release_execution',
      taskId: task.id,
      expected: ordinaryTaskExpectation(task),
      execution: ref,
    });
    return result.kind === 'updated' || result.kind === 'replayed';
  }

  private async manualRecoveryBlocker(userId: string, executionRef: NonNullable<TaskItem['executionRef']>) {
    const turn = await this.observeExecutionStop(userId, executionRef, true);
    if (!turn) return 'old_execution_unknown';
    if (turn.status === 'running') return 'old_execution_active';
    // Native providers use the thread workspace. Client-declared roots cannot isolate the old writer.
    return hasReleaseEvidence(turn) ? undefined : 'RECOVERY_CARRIER_UNSUPPORTED';
  }

  async checkNewManualRecovery(
    task: TaskItem,
    userId: string,
    expectedOwnerRevision: number,
    executionRef: NonNullable<TaskItem['executionRef']>,
  ) {
    if (task.userId !== userId || (task.ownerRevision ?? 0) !== expectedOwnerRevision) return 'assignment_changed';
    if (task.status === 'done') return 'task_closed';
    if (!sameTaskExecution(task.executionRef, executionRef)) return 'execution_changed';
    return this.manualRecoveryBlocker(userId, executionRef);
  }

  async recoverManually(input: {
    task: TaskItem;
    userId: string;
    expectedOwnerRevision: number;
    executionRef: NonNullable<TaskItem['executionRef']>;
    targetCatId: string;
    reason: string;
    sourceMessageId: string;
    isolation: { newWorkspaceRoot: string; oldWorkspaceRoots: string[]; snapshotRef: string };
  }): Promise<
    | {
        kind: 'recovered';
        task: TaskItem;
        executionRef: NonNullable<TaskItem['executionRef']>;
        sourceMessageId: string;
        replayed?: true;
        needsAdmission?: true;
      }
    | { kind: 'refused'; reason: string }
  > {
    const { task } = input;
    if (task.userId !== input.userId) return { kind: 'refused', reason: 'actor_mismatch' };
    const source = await this.deps.messages.getById(input.sourceMessageId);
    if (!source) return { kind: 'refused', reason: 'recovery_source_missing' };
    const record = manualRecoveryRecord(source, input.userId, task.threadId);
    if (
      !record ||
      record.taskId !== task.id ||
      record.expectedOwnerRevision !== input.expectedOwnerRevision ||
      record.targetCatId !== input.targetCatId ||
      record.reason !== input.reason ||
      !sameTaskExecution(record.oldExecutionRef, input.executionRef) ||
      !isDeepStrictEqual(record.isolation, input.isolation)
    )
      return { kind: 'refused', reason: 'recovery_source_mismatch' };
    // An exact retry acknowledges the applied source only once its successor is
    // really bound to that source. A Task moved by recover_execution whose
    // successor never reached bind_execution (crash between the two) must go back
    // through the idempotent Queue instead of being reported as already complete.
    const applied =
      task.lastAppliedHandoffMessageRef === `message:${source.id}` && task.ownerCatId === record.targetCatId;
    if (
      applied &&
      (task.executionRef?.sourceMessageId === source.id || task.lastReleasedExecutionSourceId === source.id)
    )
      return { kind: 'recovered', task, executionRef: input.executionRef, sourceMessageId: source.id, replayed: true };
    if (applied && task.executionRef) return { kind: 'refused', reason: 'execution_changed' };
    const blocked = applied
      ? await this.manualRecoveryBlocker(input.userId, input.executionRef)
      : await this.checkNewManualRecovery(task, input.userId, input.expectedOwnerRevision, input.executionRef);
    if (blocked) return { kind: 'refused', reason: blocked };
    if (applied)
      return {
        kind: 'recovered',
        task,
        executionRef: input.executionRef,
        sourceMessageId: source.id,
        needsAdmission: true,
      };
    const handoff = await this.deps.tasks.mutateOrdinaryTask({
      kind: 'recover_execution',
      taskId: task.id,
      expected: ordinaryTaskExpectation(task),
      ownerCatId: createCatId(input.targetCatId),
      messageRef: `message:${source.id}`,
    });
    if (handoff.kind !== 'updated' && handoff.kind !== 'replayed')
      return { kind: 'refused', reason: handoff.kind === 'refused' ? handoff.reason : 'assignment_changed' };
    return { kind: 'recovered', task: handoff.task, executionRef: input.executionRef, sourceMessageId: source.id };
  }
  async start(
    sourceMessageId: string,
    actor: TaskMutationActor,
    parentInvocationId: string,
  ): Promise<string | undefined> {
    const source = await this.deps.messages.getById(sourceMessageId);
    if (source?.extra?.taskHandoffInvalid) throw new OrdinaryTaskHandoffError('task_handoff_source_invalid');
    if (source?.extra?.taskHandoffWithdrawn) throw new OrdinaryTaskHandoffError('task_handoff_withdrawn');
    if (source?.extra?.taskManualRecovery) {
      const blocked = await this.manualRecoveryBlocker(actor.userId, source.extra.taskManualRecovery.oldExecutionRef);
      if (blocked) throw new OrdinaryTaskHandoffError(blocked);
      return bindManualRecoveryExecution(this.deps, source, actor, parentInvocationId);
    }
    const request = source?.extra?.taskHandoff;
    if (!request) return undefined;
    if (
      actor.userId !== request.issuer.userId ||
      actor.catId !== request.targetCatId ||
      actor.threadId !== request.targetThreadId
    )
      throw new OrdinaryTaskHandoffError('task_execution_target_mismatch');
    const applied = await this.apply(sourceMessageId);
    if (applied.kind === 'waiting' || applied.kind === 'refused')
      throw new OrdinaryTaskHandoffError(applied.kind === 'waiting' ? 'task_execution_still_running' : applied.reason);
    const task = applied.task;
    const result = await this.deps.tasks.mutateOrdinaryTask(
      {
        kind: 'bind_execution',
        taskId: task.id,
        expected: ordinaryTaskExpectation(task),
        execution: {
          invocationId: actor.invocationId,
          parentInvocationId,
          catId: actor.catId,
          threadId: actor.threadId,
          sourceMessageId,
        },
      },
      await this.authorityFence(sourceMessageId, task, request),
    );
    if (result.kind !== 'updated' && result.kind !== 'replayed')
      throw new OrdinaryTaskHandoffError(result.kind === 'refused' ? result.reason : 'ordinary_task_unavailable');
    return task.id;
  }

  async finish(taskId: string, invocationId: string): Promise<void> {
    const task = await this.deps.tasks.get(taskId);
    if (task?.executionRef?.invocationId !== invocationId) return;
    await this.finishTask(task);
  }

  private async finishTask(task: TaskItem): Promise<void> {
    const wake = this.deps.onExecutionReleased;
    if (!(await this.releaseStoppedExecution(task)) || !wake) return;
    // The release is committed. A failed notification must not interrupt other Tasks of this writer.
    const notify = async (threadId: string) => {
      try {
        if (threadId !== task.threadId) {
          const child = await this.deps.threads.get(threadId);
          if (!child || child.deletedAt || child.createdBy !== task.userId) return;
        }
        await wake(threadId);
      } catch (err) {
        log.warn({ err, taskId: task.id, threadId }, 'Failed to wake queue after Task release');
      }
    };
    await notify(task.threadId);
    // Even an inherited handoff anchor must still be a current delegate of this Task.
    const delegates = await currentTaskDelegates(task, this.deps.delegates).catch((err) => {
      log.warn({ err, taskId: task.id }, 'Failed to resolve delegates after Task release');
      return [];
    });
    const children = new Set(delegates.map((delegate) => delegate.threadId));
    children.delete(task.threadId);
    await Promise.all(Array.from(children, notify));
  }

  async finishInvocation(actor: TaskMutationActor): Promise<void> {
    const matches = (task: TaskItem) =>
      isOrdinaryImplementTask(task) &&
      task.userId === actor.userId &&
      task.executionRef?.invocationId === actor.invocationId &&
      task.executionRef.catId === actor.catId &&
      task.executionRef.threadId === actor.threadId;
    for (const task of await this.deps.tasks.listByThread(actor.threadId)) {
      if (matches(task)) await this.finishTask(task);
    }

    // A delegated writer runs in the proposal's child, but its Task stays indexed at home.
    if (!this.deps.proposals) return;
    const child = await this.deps.threads.get(actor.threadId);
    if (!child?.createdFromProposalId || child.createdBy !== actor.userId) return;
    const proposal = await this.deps.proposals.get(child.createdFromProposalId);
    if (!proposal?.subjectTaskId || proposal.createdThreadId !== actor.threadId || proposal.createdBy !== actor.userId)
      return;
    const task = await this.deps.tasks.get(proposal.subjectTaskId);
    if (task && task.threadId !== actor.threadId && matches(task) && matchesApprovedTaskIdentity(proposal, task)) {
      await this.finishTask(task);
    }
  }
}
