import type { TaskItem, ThreadProposal } from '@cat-cafe/shared';
import { readDurableLocalReviewFact } from '../cats/services/local-review-artifact.js';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import {
  ordinaryTaskSuccessorOriginMatches,
  sameTaskExecution,
  type TaskMutationActor,
} from '../cats/services/stores/ports/OrdinaryTaskMutation.js';
import { isOrdinaryImplementTask } from '../cats/services/stores/ports/TaskStoreContract.js';
import {
  OrdinaryTaskHandoffError,
  type OrdinaryTaskHandoffRequest,
  type OrdinaryTaskReviewRefusal,
  type OrdinaryTaskReviewReturn,
  taskReviewMessageAnchor,
} from './OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffDeps, OrdinaryTaskHandoffService } from './OrdinaryTaskHandoffService.js';

type ReviewDeps = Pick<OrdinaryTaskHandoffDeps, 'messages' | 'tasks' | 'threads' | 'proposals'>;
export type ReviewParticipant = Pick<TaskMutationActor, 'userId' | 'catId' | 'threadId'>;

function activeMessage(message: StoredMessage): boolean {
  return !message.deletedAt && !message.recall && !message._tombstone && message.deliveryStatus !== 'canceled';
}

function directedMessage(message: StoredMessage, userId: string, threadId: string, from: string, to: string): boolean {
  return (
    activeMessage(message) &&
    message.userId === userId &&
    message.threadId === threadId &&
    message.from?.kind === 'agent' &&
    message.from.catId === from &&
    !message.extra?.crossPost &&
    message.mentions.length === 1 &&
    message.mentions[0] === to
  );
}

function matchesReviewAnchor(acceptedSourceRef: string, proposal: ThreadProposal, handoff: StoredMessage): boolean {
  return (
    acceptedSourceRef === `${handoff.threadId}#${handoff.id}` ||
    (Boolean(proposal.sourceMessageId) &&
      acceptedSourceRef === `${proposal.sourceThreadId}#${proposal.sourceMessageId}`)
  );
}

function matchesAssignment(
  task: TaskItem,
  handoff: StoredMessage,
  assignment: OrdinaryTaskHandoffRequest,
  proposal: ThreadProposal,
): boolean {
  return (
    isOrdinaryImplementTask(task) &&
    'approval' in assignment.issuer &&
    assignment.issuer.approval.proposalId === proposal.proposalId &&
    proposal.subjectTaskId === task.id &&
    assignment.taskId === task.id &&
    assignment.expected.ownerRevision === (task.ownerRevision ?? 0) &&
    assignment.ownerCatId === task.ownerCatId &&
    task.userId === assignment.issuer.userId &&
    task.lastAppliedHandoffMessageRef === `message:${handoff.id}`
  );
}

function isApprovedReviewer(proposal: ThreadProposal, assignment: OrdinaryTaskHandoffRequest, reviewer: string) {
  return assignment.targetCatId !== reviewer && proposal.preferredCats.some((cat) => cat === reviewer);
}

export async function matchesTaskReviewRequestOrigin(
  service: OrdinaryTaskHandoffService,
  task: TaskItem,
  request: StoredMessage,
  originId: string,
): Promise<boolean> {
  const cursor = task.ordinaryReviewExecution;
  if (!cursor || !ordinaryTaskSuccessorOriginMatches(cursor, { kind: 'review', invocationId: originId })) return false;
  if (cursor.execution.invocationId === originId) return true;
  // A managed successor preserves requests the previous writer sent while it still owned the provider.
  const turn = await service.deps.turns.get(originId);
  return Boolean(
    turn &&
      turn.invocationId === originId &&
      turn.userId === task.userId &&
      turn.catId === cursor.execution.catId &&
      turn.threadId === cursor.execution.threadId &&
      turn.providerStartedAt !== undefined &&
      turn.providerStartedAt <= request.timestamp &&
      turn.providerTeardownAt !== undefined &&
      request.timestamp <= turn.providerTeardownAt,
  );
}

/** Only the authenticated reviewer callback can persist this reference. The reference alone never authorizes execution. */
export async function prepareTaskReviewReturn(
  service: OrdinaryTaskHandoffService,
  reviewer: ReviewParticipant,
  authorCatId: string,
  request: StoredMessage,
  acceptedSourceRef: string,
): Promise<
  { taskReviewReturn: OrdinaryTaskReviewReturn } | { taskReviewRefusal: OrdinaryTaskReviewRefusal } | undefined
> {
  const { deps } = service;
  if (
    authorCatId === reviewer.catId ||
    (request.origin !== 'callback' && request.origin !== 'stream') ||
    !directedMessage(request, reviewer.userId, reviewer.threadId, authorCatId, reviewer.catId)
  )
    return;
  const predecessorInvocationId = request.extra?.stream?.turnInvocationId;
  if (!predecessorInvocationId) return;
  const child = await deps.threads.get(reviewer.threadId);
  if (!child?.createdFromProposalId || child.deletedAt || child.createdBy !== reviewer.userId) return;
  const proposal = await deps.proposals?.get(child.createdFromProposalId);
  if (!proposal?.subjectTaskId || !proposal.taskContractContinuation?.approval) return;
  const task = await deps.tasks.get(proposal.subjectTaskId);
  const cursor = task?.ordinaryReviewExecution;
  if (
    !task ||
    task.userId !== reviewer.userId ||
    task.status === 'done' ||
    !cursor ||
    !(await matchesTaskReviewRequestOrigin(service, task, request, predecessorInvocationId))
  )
    return;
  const handoff = await deps.messages.getById(cursor.handoffMessageId);
  const assignment = handoff?.extra?.taskHandoff;
  if (
    !handoff ||
    !activeMessage(handoff) ||
    !assignment ||
    assignment.targetThreadId !== reviewer.threadId ||
    assignment.targetCatId !== authorCatId ||
    !matchesAssignment(task, handoff, assignment, proposal)
  )
    return;
  const reference = {
    taskId: task.id,
    handoffMessageId: handoff.id,
    requestMessageId: request.id,
    predecessorInvocationId,
  };
  const approvedReviewer = isApprovedReviewer(proposal, assignment, reviewer.catId);
  if (!matchesReviewAnchor(acceptedSourceRef, proposal, handoff)) {
    // The correction discloses a private coordinate. Only disclose it for a durable review of this exact current assignment.
    if (!approvedReviewer || request.origin !== 'callback' || !proposal.sourceMessageId) return;
    try {
      const current = await service.assertCurrentSource(handoff.id, assignment);
      if (
        !matchesAssignment(current, handoff, assignment, proposal) ||
        cursor.execution.catId !== authorCatId ||
        cursor.execution.threadId !== reviewer.threadId ||
        current.ordinaryReviewExecution?.handoffMessageId !== handoff.id ||
        !sameTaskExecution(current.ordinaryReviewExecution.execution, cursor.execution) ||
        (current.executionRef && !sameTaskExecution(current.executionRef, cursor.execution))
      )
        return;
    } catch (error) {
      if (error instanceof OrdinaryTaskHandoffError) return;
      throw error;
    }
    const origin = await deps.messages.getById(proposal.sourceMessageId);
    if (
      !origin ||
      !activeMessage(origin) ||
      origin.threadId !== proposal.sourceThreadId ||
      origin.userId !== reviewer.userId
    )
      return;
    return {
      taskReviewRefusal: {
        ...reference,
        reason: 'task_review_accepted_source_mismatch',
        expectedAcceptedSource: taskReviewMessageAnchor(origin.threadId, origin.id),
      },
    };
  }
  if (!approvedReviewer) return { taskReviewRefusal: { ...reference, reason: 'task_review_reviewer_not_approved' } };
  if (request.origin !== 'callback')
    return { taskReviewRefusal: { ...reference, reason: 'task_review_request_not_durable' } };
  return { taskReviewReturn: reference };
}

/** Re-read the complete authority chain immediately before binding and before committing a result. */
export async function readTaskReviewReturn(deps: ReviewDeps, source: StoredMessage) {
  const proof = source.extra?.taskReviewReturn;
  const fact = readDurableLocalReviewFact(source);
  if (
    !proof ||
    !fact ||
    fact.verdict === 'commented' ||
    source.replyTo !== proof.requestMessageId ||
    source.extra?.causal?.triggerMessageId !== proof.requestMessageId
  )
    throw new OrdinaryTaskHandoffError('task_review_source_invalid');
  const [task, handoff, request] = await Promise.all([
    deps.tasks.get(proof.taskId),
    deps.messages.getById(proof.handoffMessageId),
    deps.messages.getById(proof.requestMessageId),
  ]);
  const assignment = handoff?.extra?.taskHandoff;
  if (!task || !handoff || !assignment || !request || !('approval' in assignment.issuer))
    throw new OrdinaryTaskHandoffError('task_review_authority_mismatch');
  const proposal = await deps.proposals?.get(assignment.issuer.approval.proposalId);
  const { targetCatId: author, targetThreadId: child, issuer } = assignment;
  if (
    !proposal ||
    !matchesAssignment(task, handoff, assignment, proposal) ||
    !isApprovedReviewer(proposal, assignment, fact.reviewerCatId) ||
    !matchesReviewAnchor(fact.acceptedSourceRef, proposal, handoff) ||
    source.origin !== 'callback' ||
    request.origin !== 'callback' ||
    !directedMessage(source, issuer.userId, child, fact.reviewerCatId, author) ||
    !directedMessage(request, issuer.userId, child, author, fact.reviewerCatId) ||
    request.extra?.stream?.turnInvocationId !== proof.predecessorInvocationId
  )
    throw new OrdinaryTaskHandoffError('task_review_authority_mismatch');
  return { task, handoff, assignment, request, proof };
}
