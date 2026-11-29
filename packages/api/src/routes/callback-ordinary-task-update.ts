import type { TaskItem, UpdateTaskInput } from '@cat-cafe/shared';
import { handoffUsesOrdinaryTaskResult } from '../domains/ball-custody/OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffService } from '../domains/ball-custody/OrdinaryTaskHandoffService.js';
import { hasOutstandingDeploymentWait } from '../domains/ball-custody/ordinary-task-deployment-wait.js';
import { isOrdinaryManagedCommandWake } from '../domains/ball-custody/task-handoff-source.js';
import {
  AuthInvocationKeys,
  authInvocationPurpose,
} from '../domains/cats/services/agents/invocation/auth-invocation-keys.js';
import type { InvocationRecord } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { readInvocationTriggerSource } from '../domains/cats/services/agents/invocation/invocation-trigger-source.js';
import {
  InvocationSourceError,
  type PrivateAdmissionReader,
  privateControlSourceWatchKeys,
  requireFailureSourceCoords,
  requirePrivateControlSource,
} from '../domains/cats/services/agents/invocation/private-control-source.js';
import { isWithdrawnMessageSource } from '../domains/cats/services/stores/admitted-system-source.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import {
  type OrdinaryTaskMutationResult,
  ordinaryTaskExpectation,
} from '../domains/cats/services/stores/ports/OrdinaryTaskMutation.js';
import type { ITaskStore } from '../domains/cats/services/stores/ports/TaskStore.js';
import type { TaskMutationWriteFence } from '../domains/cats/services/stores/ports/TaskStoreContract.js';

/** Actor identity and source assignment are checked at the aggregate write, not a preliminary GET. */
export async function updateOrdinaryTaskFromCallback(input: {
  task: TaskItem;
  record: InvocationRecord;
  data: Pick<UpdateTaskInput, 'status' | 'why' | 'dispatchGate'>;
  expectedOwnerRevision?: number;
  finalReport?: TaskItem['ordinaryFinalReport'];
  tasks: ITaskStore;
  messages: Pick<IMessageStore, 'getById'>;
  fence: TaskMutationWriteFence;
  handoffs?: OrdinaryTaskHandoffService;
  privateAdmissions?: PrivateAdmissionReader;
}): Promise<OrdinaryTaskMutationResult | { kind: 'refused'; reason: string; task: TaskItem }> {
  const { record, task } = input;
  if (input.data.status === 'done' && record.threadId !== task.threadId && hasOutstandingDeploymentWait(task))
    return { kind: 'refused', reason: 'task_wait_active', task };
  const exactExecution = task.executionRef?.invocationId === record.invocationId;
  const trigger = readInvocationTriggerSource(record);
  const control = trigger?.kind === 'private_control' ? trigger : undefined;
  if (control) {
    await requirePrivateControlSource(control, record, input.messages, input.privateAdmissions);
    if (task.ownerCatId !== record.catId || task.threadId !== record.threadId || task.userId !== record.userId)
      return { kind: 'refused', reason: 'task_control_source_invalid', task };
  }
  const sourceId = trigger?.kind === 'message' ? trigger.messageId : undefined;
  if (trigger?.threadId !== undefined && trigger.threadId !== record.threadId)
    return { kind: 'refused', reason: 'task_source_withdrawn', task };
  const source = sourceId ? await input.messages.getById(sourceId) : null;
  const failureSources = trigger?.kind === 'message' ? (trigger.persistentSourceCoords ?? []) : [];
  for (const coords of failureSources) await requireFailureSourceCoords(coords, record, input.messages);
  if (source && (source.threadId !== record.threadId || source.userId !== record.userId))
    return { kind: 'refused', reason: 'task_source_withdrawn', task };
  const handoff = source?.extra?.taskHandoff;
  if (
    input.data.status === 'done' &&
    ((handoff && handoffUsesOrdinaryTaskResult(handoff)) ||
      source?.extra?.taskReviewReturn ||
      isOrdinaryManagedCommandWake(source)) &&
    !input.finalReport
  )
    return { kind: 'refused', reason: 'task_result_message_required', task };
  if ((sourceId && !source) || source?.extra?.taskHandoffInvalid || (source && isWithdrawnMessageSource(source)))
    return { kind: 'refused' as const, reason: 'task_source_withdrawn', task };
  const sourceRevision = handoff
    ? handoff.expected.ownerRevision + Number(handoff.expected.ownerCatId !== handoff.ownerCatId)
    : (input.expectedOwnerRevision ?? task.ownerRevision ?? 0);
  if (
    handoff &&
    (handoff.taskId !== task.id ||
      task.lastAppliedHandoffMessageRef !== `message:${sourceId}` ||
      handoff.targetCatId !== record.catId ||
      handoff.targetThreadId !== record.threadId)
  )
    return { kind: 'refused' as const, reason: 'task_assignment_changed', task };
  const assignmentId = task.lastAppliedHandoffMessageRef?.slice('message:'.length);
  const assignment = !handoff && assignmentId ? await input.messages.getById(assignmentId) : null;
  const issuer = assignment?.extra?.taskHandoff?.issuer;
  const issuerMetadataOnly = Boolean(
    input.data.status === undefined &&
      input.expectedOwnerRevision === (task.ownerRevision ?? 0) &&
      task.ownerCatId === record.catId &&
      task.threadId === record.threadId &&
      issuer &&
      'invocationId' in issuer &&
      issuer.invocationId === record.invocationId &&
      issuer.threadId === record.threadId &&
      issuer.userId === record.userId &&
      assignment?.extra?.taskHandoff?.taskId === task.id &&
      assignment.extra.taskHandoff.expected.ownerRevision === (task.ownerRevision ?? 0),
  );
  if (
    !handoff &&
    assignmentId &&
    (!assignment ||
      assignment.deletedAt ||
      assignment.recall ||
      assignment._tombstone ||
      (!issuerMetadataOnly && record.createdAt <= assignment.timestamp))
  )
    return { kind: 'refused' as const, reason: 'task_assignment_changed', task };
  if (!handoff && !exactExecution && task.ownerChangedAt !== undefined && record.createdAt <= task.ownerChangedAt)
    return { kind: 'refused' as const, reason: 'task_assignment_changed', task };
  let executionSourceId = sourceId;
  if (control && input.data.status === 'doing') {
    executionSourceId =
      assignment?.threadId === task.threadId
        ? assignment.id
        : control.persistentSourceCoords?.sourceThreadId === task.threadId
          ? control.persistentSourceCoords.sourceMessageId
          : (task.sourceMessageId ?? undefined);
    const homeSource = executionSourceId ? await input.messages.getById(executionSourceId) : null;
    if (
      !homeSource ||
      homeSource.threadId !== task.threadId ||
      homeSource.userId !== record.userId ||
      isWithdrawnMessageSource(homeSource) ||
      homeSource.lifecycle?.kind === 'delivery_failure'
    )
      return { kind: 'refused', reason: 'task_source_withdrawn', task };
  }
  const writeFence: TaskMutationWriteFence = {
    watchKeys: [
      ...(input.fence.watchKeys ?? []),
      ...(control ? privateControlSourceWatchKeys(control) : []),
      ...(control && task.sourceMessageId ? [`msg:${task.sourceMessageId}`] : []),
      ...failureSources.flatMap((coords) => [`msg:${coords.sourceMessageId}`, `msg:${coords.failureMessageId}`]),
      AuthInvocationKeys.record(record.invocationId),
      AuthInvocationKeys.latest(record.threadId, record.catId, authInvocationPurpose(record)),
      ...(sourceId ? [`msg:${sourceId}`] : []),
      ...(assignmentId ? [`msg:${assignmentId}`] : []),
    ],
    assertCurrent: async () => {
      await input.fence.assertCurrent();
      for (const coords of failureSources) await requireFailureSourceCoords(coords, record, input.messages);
      if (control) {
        await requirePrivateControlSource(control, record, input.messages, input.privateAdmissions);
        if (task.sourceMessageId) {
          const accepted = await input.messages.getById(task.sourceMessageId);
          if (
            !accepted ||
            isWithdrawnMessageSource(accepted) ||
            accepted.threadId !== task.threadId ||
            accepted.userId !== record.userId
          )
            throw new InvocationSourceError('task_source_withdrawn');
        }
      }
      if (assignmentId && !handoff) {
        const current = await input.messages.getById(assignmentId);
        if (
          !current ||
          current.deletedAt ||
          current.recall ||
          current._tombstone ||
          current.timestamp !== assignment?.timestamp ||
          (issuerMetadataOnly &&
            JSON.stringify(current.extra?.taskHandoff) !== JSON.stringify(assignment?.extra?.taskHandoff))
        )
          throw new InvocationSourceError('task_assignment_source_changed');
      }
      if (sourceId) {
        const current = await input.messages.getById(sourceId);
        if (
          !current ||
          isWithdrawnMessageSource(current) ||
          current.threadId !== record.threadId ||
          current.userId !== record.userId ||
          JSON.stringify(current.extra?.taskHandoff) !== JSON.stringify(handoff)
        )
          throw new InvocationSourceError('task_source_withdrawn');
      }
    },
  };
  // Check source/assignment before housekeeping: an old callback must not clear a newer binding.
  if (
    task.executionRef &&
    !exactExecution &&
    !issuerMetadataOnly &&
    task.ownerCatId === record.catId &&
    task.threadId === record.threadId &&
    task.userId === record.userId
  ) {
    if (!(await input.handoffs?.releaseStoppedExecution(task, writeFence)))
      return { kind: 'refused', reason: 'task_execution_stop_unproven', task };
    const current = await input.tasks.get(task.id);
    if (!current) return { kind: 'not_found' };
    // Re-run all checks on the current assignment; recovery is attempted at most once.
    return updateOrdinaryTaskFromCallback({ ...input, task: current, handoffs: undefined });
  }
  return input.tasks.mutateOrdinaryTask(
    {
      kind: 'update',
      taskId: task.id,
      expected: { ...ordinaryTaskExpectation(task), ownerRevision: sourceRevision },
      actor: {
        userId: record.userId,
        catId: record.catId,
        threadId: record.threadId,
        invocationId: record.invocationId,
      },
      input: input.data,
      ...(input.finalReport ? { finalReport: input.finalReport } : {}),
      ...(issuerMetadataOnly ? { issuerMetadataOnly } : {}),
      ...(input.data.status === 'doing'
        ? {
            execution: {
              invocationId: record.invocationId,
              parentInvocationId: record.parentInvocationId ?? record.invocationId,
              catId: record.catId,
              threadId: record.threadId,
              sourceMessageId: executionSourceId ?? null,
            },
          }
        : {}),
    },
    writeFence,
  );
}
