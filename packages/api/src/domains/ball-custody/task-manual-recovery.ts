import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import { ordinaryTaskExpectation, type TaskMutationActor } from '../cats/services/stores/ports/OrdinaryTaskMutation.js';
import { isOrdinaryImplementTask } from '../cats/services/stores/ports/TaskStoreContract.js';
import { MessageKeys } from '../cats/services/stores/redis-keys/message-keys.js';
import { ThreadKeys } from '../cats/services/stores/redis-keys/thread-keys.js';
import { TurnExecutionKeys } from '../cats/services/stores/redis-keys/turn-execution-keys.js';
import { OrdinaryTaskHandoffError } from './OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffDeps } from './OrdinaryTaskHandoffService.js';

export function manualRecoveryRecord(source: StoredMessage, userId: string, threadId: string) {
  const record = source.extra?.taskManualRecovery;
  if (
    record &&
    !source.deletedAt &&
    !source.recall &&
    !source._tombstone &&
    source.deliveryStatus !== 'canceled' &&
    !source.extra?.taskHandoffInvalid &&
    !source.extra?.taskHandoffWithdrawn &&
    source.from?.kind === 'user' &&
    source.from.userId === userId &&
    source.userId === userId &&
    source.threadId === threadId &&
    source.origin === 'callback' &&
    record.operatorUserId === userId &&
    source.mentions.length === 1 &&
    source.mentions[0] === record.targetCatId
  )
    return record;
  return undefined;
}

export async function assignedManualRecoveryTask(
  deps: OrdinaryTaskHandoffDeps,
  source: StoredMessage,
  userId: string,
  threadId: string,
  targetCatId: string,
) {
  const record = manualRecoveryRecord(source, userId, threadId);
  if (!record || record.targetCatId !== targetCatId)
    throw new OrdinaryTaskHandoffError('task_execution_target_mismatch');
  const task = await deps.tasks.get(record.taskId);
  if (
    !task ||
    !isOrdinaryImplementTask(task) ||
    task.status === 'done' ||
    task.userId !== userId ||
    task.ownerCatId !== targetCatId ||
    task.threadId !== threadId ||
    task.lastAppliedHandoffMessageRef !== `message:${source.id}` ||
    task.lastReleasedExecutionSourceId === source.id
  )
    throw new OrdinaryTaskHandoffError('task_assignment_changed');
  return task;
}

export async function bindManualRecoveryExecution(
  deps: OrdinaryTaskHandoffDeps,
  source: StoredMessage,
  actor: TaskMutationActor,
  parentInvocationId: string,
) {
  const task = await assignedManualRecoveryTask(deps, source, actor.userId, actor.threadId, actor.catId);
  const result = await deps.tasks.mutateOrdinaryTask(
    {
      kind: 'bind_execution',
      taskId: task.id,
      expected: ordinaryTaskExpectation(task),
      execution: {
        invocationId: actor.invocationId,
        parentInvocationId,
        catId: actor.catId,
        threadId: actor.threadId,
        sourceMessageId: source.id,
      },
    },
    {
      watchKeys: [
        MessageKeys.detail(source.id),
        ThreadKeys.detail(task.threadId),
        TurnExecutionKeys.record(actor.invocationId),
      ],
      assertCurrent: async () => {
        const [current, home, turn] = await Promise.all([
          deps.messages.getById(source.id),
          deps.threads.get(task.threadId),
          deps.turns.get(actor.invocationId),
        ]);
        const receipt = current && manualRecoveryRecord(current, actor.userId, actor.threadId);
        if (
          !receipt ||
          receipt.taskId !== task.id ||
          receipt.targetCatId !== actor.catId ||
          !home ||
          home.deletedAt ||
          home.createdBy !== actor.userId ||
          turn?.status !== 'running' ||
          turn.executionKind !== 'ordinary' ||
          turn.parentInvocationId !== parentInvocationId ||
          turn.userId !== actor.userId ||
          turn.threadId !== actor.threadId ||
          turn.catId !== actor.catId
        )
          throw new OrdinaryTaskHandoffError('task_execution_target_mismatch');
      },
    },
  );
  if (result.kind !== 'updated' && result.kind !== 'replayed')
    throw new OrdinaryTaskHandoffError(result.kind === 'refused' ? result.reason : 'ordinary_task_unavailable');
  return task.id;
}
