import { isWithdrawnMessageSource } from '../cats/services/stores/admitted-system-source.js';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import { sameTaskExecution, type TaskMutationActor } from '../cats/services/stores/ports/OrdinaryTaskMutation.js';
import { isOrdinaryImplementTask } from '../cats/services/stores/ports/TaskStoreContract.js';
import { matchesTurnExecutionSource } from '../cats/services/stores/ports/TurnExecutionStore.js';
import { MessageKeys } from '../cats/services/stores/redis-keys/message-keys.js';
import { TurnExecutionKeys } from '../cats/services/stores/redis-keys/turn-execution-keys.js';
import { readDurableGateRecord } from '../managed-job/durable-managed-gate-job-store.js';
import { ManagedJobService } from '../managed-job/ManagedJobService.js';
import { readManagedJobRecovery } from '../managed-job/managed-job-recovery-ledger.js';
import type { ManagedJobOrdinaryTaskScope } from '../managed-job/managed-job-types.js';
import { handoffUsesOrdinaryTaskResult, OrdinaryTaskHandoffError } from './OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffService } from './OrdinaryTaskHandoffService.js';
import { isOrdinaryManagedCommandWake } from './task-handoff-source.js';

export async function captureOrdinaryTaskManagedCommandScope(
  service: OrdinaryTaskHandoffService,
  actor: TaskMutationActor,
): Promise<ManagedJobOrdinaryTaskScope | undefined> {
  const { deps } = service;
  const child = await deps.threads.get(actor.threadId);
  if (!child?.createdFromProposalId || child.createdBy !== actor.userId || child.deletedAt) return;
  const proposal = await deps.proposals?.get(child.createdFromProposalId);
  if (!proposal?.subjectTaskId || proposal.status !== 'approved') return;
  const task = await deps.tasks.get(proposal.subjectTaskId);
  const cursor = task?.ordinaryReviewExecution;
  if (!task || !cursor || !sameTaskExecution(task.executionRef, cursor.execution)) return;
  const execution = cursor.execution;
  if (
    task.userId !== actor.userId ||
    execution.invocationId !== actor.invocationId ||
    execution.catId !== actor.catId ||
    execution.threadId !== actor.threadId ||
    !execution.sourceMessageId ||
    task.lastAppliedHandoffMessageRef !== `message:${cursor.handoffMessageId}`
  )
    return;
  const [handoff, turn, source] = await Promise.all([
    deps.messages.getById(cursor.handoffMessageId),
    deps.turns.get(execution.invocationId),
    deps.messages.getById(execution.sourceMessageId),
  ]);
  const assignment = handoff?.extra?.taskHandoff;
  if (
    !handoff ||
    !assignment ||
    !handoffUsesOrdinaryTaskResult(assignment) ||
    ('approval' in assignment.issuer
      ? assignment.issuer.approval.proposalId !== proposal.proposalId
      : !assignment.approvedAnchor?.evidenceRef.startsWith(`proposal:${proposal.proposalId}:`)) ||
    assignment.taskId !== task.id ||
    !source ||
    isWithdrawnMessageSource(source) ||
    !turn ||
    turn.status !== 'running' ||
    turn.providerStartedAt === undefined ||
    turn.providerTeardownAt !== undefined ||
    turn.parentInvocationId !== execution.parentInvocationId ||
    !matchesTurnExecutionSource(turn, { ...actor, messageId: source.id })
  )
    return;
  try {
    const current = await service.assertCurrentSource(handoff.id, assignment);
    if (sameTaskExecution(current.executionRef, execution))
      return {
        taskId: task.id,
        handoffMessageId: handoff.id,
        ownerRevision: current.ownerRevision ?? 0,
        originParentInvocationId: turn.parentInvocationId,
        originSourceMessageId: source.id,
      };
  } catch (error) {
    if (!(error instanceof OrdinaryTaskHandoffError)) throw error;
  }
}

/** The scheduler owns delivery of an authentic wake even if the associated Task can no longer resume. */
export async function readManagedTaskNotification(
  { deps }: OrdinaryTaskHandoffService,
  source: StoredMessage,
  receiver?: Pick<TaskMutationActor, 'userId' | 'catId' | 'threadId'>,
) {
  const meta = source.source?.meta;
  const jobId = meta?.jobId;
  if (
    !isOrdinaryManagedCommandWake(source) ||
    isWithdrawnMessageSource(source) ||
    source.sourceParseFailure ||
    source.extra?.taskHandoff ||
    source.extra?.taskHandoffInvalid ||
    source.extra?.taskReviewReturn ||
    meta?.phase !== 'wake' ||
    meta.managedJobReceipt !== 'terminal' ||
    typeof jobId !== 'string' ||
    !/^managed-job-[a-f0-9]{40}$/u.test(jobId)
  )
    throw new OrdinaryTaskHandoffError('task_managed_command_source_invalid');
  const job = new ManagedJobService().resolve(jobId);
  const scope = job?.definition?.ordinaryTaskScope;
  const origin = job?.definition?.originInvocationId;
  if (
    !job ||
    !scope ||
    !origin ||
    job.originTaskId !== meta.taskId ||
    job.originTaskId === scope.taskId ||
    job.wakeTarget.catId !== meta.catId ||
    job.wakeTarget.threadId !== meta.threadId ||
    job.wakeTarget.threadId !== source.threadId ||
    job.wakeTarget.userId !== source.userId
  )
    throw new OrdinaryTaskHandoffError('task_managed_command_authority_mismatch');
  const record = readDurableGateRecord(job);
  const intent = readManagedJobRecovery(job)?.recovery.wakeIntent;
  if (record?.state !== 'terminal' || (intent?.status !== 'pending' && intent?.status !== 'delivered'))
    throw new OrdinaryTaskHandoffError('task_managed_command_completion_unverified');
  // Queue may receive the committed source before the scheduler records the delivery acknowledgement.
  const canonical = await deps.messages.getByIdempotencyKey(source.userId, source.threadId, intent.key);
  if (canonical?.id !== source.id || (intent.status === 'delivered' && intent.messageId !== source.id))
    throw new OrdinaryTaskHandoffError('task_managed_command_source_invalid');
  if (
    receiver &&
    (receiver.userId !== job.wakeTarget.userId ||
      receiver.catId !== job.wakeTarget.catId ||
      receiver.threadId !== job.wakeTarget.threadId)
  )
    throw new OrdinaryTaskHandoffError('task_execution_target_mismatch');
  return { job, record, scope, origin };
}

export async function readOrdinaryTaskManagedCommandWake(
  service: OrdinaryTaskHandoffService,
  source: StoredMessage,
  wake?: Awaited<ReturnType<typeof readManagedTaskNotification>>,
) {
  const { deps } = service;
  const { job, record, scope, origin } = wake ?? (await readManagedTaskNotification(service, source));
  if (
    !record.admissionMessageId ||
    !record.attemptToken ||
    !record.cleanupProven ||
    !record.result ||
    !record.terminalStatus ||
    record.terminalStatus === 'lost' ||
    record.terminalStatus === 'cancelled'
  )
    throw new OrdinaryTaskHandoffError('task_managed_command_completion_unverified');
  const [task, handoff, originSource, originTurn] = await Promise.all([
    deps.tasks.get(scope.taskId),
    deps.messages.getById(scope.handoffMessageId),
    deps.messages.getById(scope.originSourceMessageId),
    deps.turns.get(origin),
  ]);
  if (
    !originSource ||
    isWithdrawnMessageSource(originSource) ||
    originSource.threadId !== source.threadId ||
    originSource.userId !== source.userId ||
    !originTurn ||
    originTurn.parentInvocationId !== scope.originParentInvocationId ||
    !matchesTurnExecutionSource(originTurn, { ...job.wakeTarget, messageId: originSource.id }) ||
    originTurn.providerStartedAt === undefined ||
    originTurn.providerStartedAt > record.createdAt ||
    (originTurn.providerTeardownAt !== undefined && originTurn.providerTeardownAt < record.createdAt)
  )
    throw new OrdinaryTaskHandoffError('task_managed_command_origin_unverified');
  const assignment = handoff?.extra?.taskHandoff;
  if (
    !task ||
    !isOrdinaryImplementTask(task) ||
    !handoff ||
    !assignment ||
    !handoffUsesOrdinaryTaskResult(assignment) ||
    task.lastAppliedHandoffMessageRef !== `message:${handoff.id}` ||
    assignment.taskId !== task.id ||
    task.ownerCatId !== assignment.ownerCatId ||
    (task.ownerRevision ?? 0) !== scope.ownerRevision ||
    assignment.expected.ownerRevision !== scope.ownerRevision ||
    task.userId !== source.userId ||
    assignment.issuer.userId !== source.userId ||
    assignment.targetThreadId !== source.threadId ||
    assignment.targetCatId !== job.wakeTarget.catId
  )
    throw new OrdinaryTaskHandoffError('task_managed_command_authority_mismatch');
  return {
    task,
    handoff,
    assignment,
    originInvocationId: origin,
    watchKeys: [MessageKeys.detail(source.id), MessageKeys.detail(originSource.id), TurnExecutionKeys.record(origin)],
  };
}
