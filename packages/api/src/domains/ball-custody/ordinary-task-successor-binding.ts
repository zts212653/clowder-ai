import type { TaskExecutionRef, TaskItem } from '@cat-cafe/shared';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import {
  type OrdinaryTaskMutationResult,
  ordinaryTaskExpectation,
  ordinaryTaskSuccessorOriginMatches,
  sameTaskExecution,
  type TaskMutationActor,
} from '../cats/services/stores/ports/OrdinaryTaskMutation.js';
import { MessageKeys } from '../cats/services/stores/redis-keys/message-keys.js';
import { TurnExecutionKeys } from '../cats/services/stores/redis-keys/turn-execution-keys.js';
import { hasStoppedOrdinaryTaskExecution } from './OrdinaryTaskHandoffAuthority.js';
import { OrdinaryTaskHandoffError } from './OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffService } from './OrdinaryTaskHandoffService.js';
import { readManagedTaskNotification, readOrdinaryTaskManagedCommandWake } from './ordinary-task-managed-command.js';
import { matchesTaskReviewRequestOrigin, readTaskReviewReturn } from './ordinary-task-review-continuation.js';
import { isOrdinaryManagedCommandWake } from './task-handoff-source.js';

type ManagedWake = Awaited<ReturnType<typeof readManagedTaskNotification>>;

export async function readOrdinaryTaskSuccessorSource(
  service: OrdinaryTaskHandoffService,
  source: StoredMessage,
  managedWake?: ManagedWake,
) {
  if (isOrdinaryManagedCommandWake(source)) {
    const { task, handoff, assignment, originInvocationId, watchKeys } = await readOrdinaryTaskManagedCommandWake(
      service,
      source,
      managedWake,
    );
    return {
      task,
      handoff,
      assignment,
      origin: { kind: 'managed_command' as const, invocationId: originInvocationId },
      request: undefined,
      watchKeys,
    };
  }
  const { task, handoff, assignment, request, proof } = await readTaskReviewReturn(service.deps, source);
  return {
    task,
    handoff,
    assignment,
    origin: { kind: 'review' as const, invocationId: proof.predecessorInvocationId },
    request,
    watchKeys: [MessageKeys.detail(source.id), MessageKeys.detail(request.id)],
  };
}

export async function readTaskSuccessorAdmission(
  service: OrdinaryTaskHandoffService,
  source: StoredMessage,
  attempt?: TaskExecutionRef & Pick<TaskMutationActor, 'userId'>,
) {
  // A malformed, withdrawn, or wrong-target wake has no delivery entitlement.
  const managedWake = isOrdinaryManagedCommandWake(source)
    ? await readManagedTaskNotification(service, source, attempt)
    : undefined;
  try {
    return await readTaskSuccessorBinding(service, source, attempt, managedWake);
  } catch (error) {
    if (managedWake && error instanceof OrdinaryTaskHandoffError) {
      const current = await service.deps.messages.getById(source.id);
      if (!current) throw new OrdinaryTaskHandoffError('task_managed_command_source_invalid');
      await readManagedTaskNotification(service, current, attempt);
      return { kind: 'notification' as const, reason: error.code };
    }
    throw error;
  }
}

async function readTaskSuccessorBinding(
  service: OrdinaryTaskHandoffService,
  source: StoredMessage,
  attempt?: TaskExecutionRef & Pick<TaskMutationActor, 'userId'>,
  managedWake?: ManagedWake,
) {
  const accepted = await readOrdinaryTaskSuccessorSource(service, source, managedWake);
  const { task, handoff, assignment, request, origin } = accepted;
  if (
    attempt &&
    (attempt.userId !== assignment.issuer.userId ||
      attempt.catId !== assignment.targetCatId ||
      attempt.threadId !== assignment.targetThreadId)
  )
    throw new OrdinaryTaskHandoffError('task_execution_target_mismatch');
  const cursor = task.ordinaryReviewExecution;
  const predecessor = cursor?.execution;
  if (
    task.status === 'done' ||
    cursor?.handoffMessageId !== handoff.id ||
    !predecessor ||
    predecessor.catId !== assignment.targetCatId ||
    predecessor.threadId !== assignment.targetThreadId
  )
    throw new OrdinaryTaskHandoffError('task_review_execution_changed');

  const authority = await service.authorityFence(handoff.id, task, assignment);
  await authority.assertCurrent();
  if (predecessor.sourceMessageId === source.id) {
    if (attempt && isExactSuccessorBinding(task, handoff.id, attempt)) return { kind: 'bound' as const, task };
    if ((!attempt || managedWake) && task.executionRef && sameTaskExecution(task.executionRef, predecessor))
      return { kind: 'waiting' as const, task, executionRef: task.executionRef };
    throw new OrdinaryTaskHandoffError('task_review_execution_changed');
  }
  if (
    !ordinaryTaskSuccessorOriginMatches(cursor, origin) ||
    (request && !(await matchesTaskReviewRequestOrigin(service, task, request, origin.invocationId)))
  )
    throw new OrdinaryTaskHandoffError('task_review_execution_changed');

  const predecessorIsStopped = async () =>
    hasStoppedOrdinaryTaskExecution(task.userId, predecessor, await service.deps.turns.get(predecessor.invocationId));
  const fence = {
    watchKeys: [
      ...authority.watchKeys,
      ...accepted.watchKeys,
      TurnExecutionKeys.record(predecessor.invocationId),
      ...(request && origin.invocationId !== predecessor.invocationId
        ? [TurnExecutionKeys.record(origin.invocationId)]
        : []),
    ],
    assertCurrent: async () => {
      await authority.assertCurrent();
      const current = await service.deps.messages.getById(source.id);
      if (!current || current.extra?.taskHandoffInvalid)
        throw new OrdinaryTaskHandoffError('task_review_source_invalid');
      const verified = await readOrdinaryTaskSuccessorSource(service, current);
      if (
        verified.origin.kind !== origin.kind ||
        verified.origin.invocationId !== origin.invocationId ||
        verified.handoff.id !== handoff.id ||
        verified.task.id !== task.id ||
        verified.request?.id !== request?.id ||
        (verified.request &&
          !(await matchesTaskReviewRequestOrigin(service, task, verified.request, origin.invocationId)))
      )
        throw new OrdinaryTaskHandoffError('task_review_source_invalid');
      if (!(await predecessorIsStopped())) throw new OrdinaryTaskHandoffError('task_review_predecessor_unverified');
    },
  };
  if (task.executionRef) {
    if (!sameTaskExecution(task.executionRef, predecessor))
      return { kind: 'waiting' as const, task, executionRef: task.executionRef };
    if (!(await service.releaseStoppedExecution(task, fence))) {
      const current = await service.deps.tasks.get(task.id);
      if (!current) throw new OrdinaryTaskHandoffError('ordinary_task_unavailable');
      if (current.executionRef) return { kind: 'waiting' as const, task: current, executionRef: current.executionRef };
    }
  }
  if (!(await predecessorIsStopped())) throw new OrdinaryTaskHandoffError('task_review_predecessor_unverified');
  return { kind: 'ready' as const, task, handoff, predecessor, origin, fence };
}

function isExactSuccessorBinding(task: TaskItem | null, handoffId: string, attempt: TaskExecutionRef): boolean {
  const cursor = task?.ordinaryReviewExecution;
  return Boolean(
    task &&
      task.status !== 'done' &&
      task.lastAppliedHandoffMessageRef === `message:${handoffId}` &&
      cursor?.handoffMessageId === handoffId &&
      sameTaskExecution(task.executionRef, attempt) &&
      sameTaskExecution(cursor.execution, attempt),
  );
}

export async function bindTaskSuccessor(
  service: OrdinaryTaskHandoffService,
  source: StoredMessage,
  actor: TaskMutationActor,
  parentInvocationId: string,
): Promise<string | undefined> {
  const execution = {
    invocationId: actor.invocationId,
    parentInvocationId,
    catId: actor.catId,
    threadId: actor.threadId,
    sourceMessageId: source.id,
  };
  const attempt = { ...execution, userId: actor.userId };
  const ready = await readTaskSuccessorAdmission(service, source, attempt);
  if (ready.kind === 'waiting') throw new OrdinaryTaskHandoffError('task_execution_still_running');
  if (ready.kind === 'bound') return ready.task.id;
  if (ready.kind === 'notification') return;
  const { task, handoff, predecessor, origin, fence } = ready;
  const confirmBinding = async (current: TaskItem | null) => {
    if (!isExactSuccessorBinding(current, handoff.id, execution)) return false;
    await fence.assertCurrent();
    return true;
  };
  try {
    const result: OrdinaryTaskMutationResult = await service.deps.tasks.mutateOrdinaryTask(
      {
        kind: 'bind_successor_execution',
        taskId: task.id,
        expected: { ...ordinaryTaskExpectation(task), executionRef: null },
        handoffMessageId: handoff.id,
        predecessor,
        origin,
        execution,
      },
      fence,
    );
    if (result.kind === 'updated' || (result.kind !== 'not_found' && (await confirmBinding(result.task))))
      return task.id;
    throw new OrdinaryTaskHandoffError(result.kind === 'refused' ? result.reason : 'ordinary_task_unavailable');
  } catch (error) {
    // A lost response to the conditional write can recover only the original invocation.
    if (!(error instanceof OrdinaryTaskHandoffError) && (await confirmBinding(await service.deps.tasks.get(task.id))))
      return task.id;
    if (error instanceof OrdinaryTaskHandoffError && isOrdinaryManagedCommandWake(source)) {
      const current = await service.deps.messages.getById(source.id);
      if (!current) throw new OrdinaryTaskHandoffError('task_managed_command_source_invalid');
      const recovery = await readTaskSuccessorAdmission(service, current, attempt);
      if (recovery.kind === 'notification') return;
      if (recovery.kind === 'bound') return recovery.task.id;
      if (recovery.kind === 'waiting') throw new OrdinaryTaskHandoffError('task_execution_still_running');
    }
    throw error;
  }
}
