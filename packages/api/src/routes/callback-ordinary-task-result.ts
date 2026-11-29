import { createHash } from 'node:crypto';
import { createCatId, type TaskItem } from '@cat-cafe/shared';
import type { IDispatchProposalStore } from '../domains/approval-hub/stores/ports/IDispatchProposalStore.js';
import { assertTaskHandoffSource, authorizeTaskHandoff } from '../domains/ball-custody/OrdinaryTaskHandoffAuthority.js';
import {
  handoffUsesOrdinaryTaskResult,
  OrdinaryTaskHandoffError,
} from '../domains/ball-custody/OrdinaryTaskHandoffContract.js';
import type { OrdinaryTaskHandoffService } from '../domains/ball-custody/OrdinaryTaskHandoffService.js';
import { readTaskReviewRefusal } from '../domains/ball-custody/ordinary-task-review-refusal.js';
import { readOrdinaryTaskSuccessorSource } from '../domains/ball-custody/ordinary-task-successor-binding.js';
import type { InvocationQueue } from '../domains/cats/services/agents/invocation/InvocationQueue.js';
import type { InvocationRecord } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { readInvocationTriggerSource } from '../domains/cats/services/agents/invocation/invocation-trigger-source.js';
import { readDurableLocalReviewFact } from '../domains/cats/services/local-review-artifact.js';
import { isWithdrawnMessageSource } from '../domains/cats/services/stores/admitted-system-source.js';
import type { IMessageStore, StoredMessage } from '../domains/cats/services/stores/ports/MessageStore.js';
import {
  ordinaryResultExecutionMatches,
  ordinaryTaskSuccessorOriginMatches,
} from '../domains/cats/services/stores/ports/OrdinaryTaskMutation.js';
import { isOrdinaryImplementTask } from '../domains/cats/services/stores/ports/TaskStoreContract.js';
import { MessageKeys } from '../domains/cats/services/stores/redis-keys/message-keys.js';
import { appendA2ASourceWithLedgerAdmission, planA2AFanoutAdmission } from './callback-a2a-trigger.js';
import { preflightNegativeAuthorizationFence } from './callback-negative-authorization-fence.js';

/** Surface the decision on the actual triggering review when the same assignment still owns its predecessor. */
async function readResultReviewRefusal(
  service: OrdinaryTaskHandoffService,
  task: TaskItem,
  record: InvocationRecord,
  handoffId: string,
) {
  if (task.status === 'done' || task.executionRef?.invocationId === record.invocationId) return;
  const cursor = task.ordinaryReviewExecution;
  const trigger = readInvocationTriggerSource(record);
  if (cursor?.handoffMessageId !== handoffId || trigger?.kind !== 'message' || trigger.threadId !== record.threadId)
    return;
  const source = await service.deps.messages.getById(trigger.messageId);
  const refusal = source?.extra?.taskReviewRefusal;
  if (
    source &&
    refusal?.taskId === task.id &&
    refusal.handoffMessageId === handoffId &&
    ordinaryTaskSuccessorOriginMatches(cursor, { kind: 'review', invocationId: refusal.predecessorInvocationId }) &&
    source.threadId === record.threadId &&
    source.userId === record.userId &&
    source.mentions.length === 1 &&
    source.mentions[0] === record.catId &&
    source.replyTo === refusal.requestMessageId &&
    source.extra?.causal?.triggerMessageId === refusal.requestMessageId &&
    !isWithdrawnMessageSource(source) &&
    readDurableLocalReviewFact(source)
  )
    return readTaskReviewRefusal(service, source, record);
}

export async function prepareOrdinaryTaskResult(
  service: OrdinaryTaskHandoffService,
  task: TaskItem,
  record: InvocationRecord,
  messageId: string,
) {
  const handoffId = task.lastAppliedHandoffMessageRef?.slice('message:'.length);
  const handoff = handoffId ? await service.deps.messages.getById(handoffId) : null;
  const result = await service.deps.messages.getById(messageId);
  const request = handoff?.extra?.taskHandoff;
  if (
    !isOrdinaryImplementTask(task) ||
    !handoff ||
    !request ||
    !handoffUsesOrdinaryTaskResult(request) ||
    !result ||
    request.taskId !== task.id ||
    task.threadId === record.threadId ||
    request.targetThreadId !== record.threadId ||
    request.targetCatId !== record.catId ||
    task.userId !== record.userId ||
    task.ownerCatId !== request.ownerCatId ||
    (task.ownerRevision ?? 0) !== request.expected.ownerRevision ||
    result.threadId !== record.threadId ||
    result.userId !== record.userId ||
    result.from?.kind !== 'agent' ||
    result.from.catId !== record.catId ||
    result.deletedAt ||
    result.recall ||
    result._tombstone ||
    !result.content.trim()
  )
    throw new OrdinaryTaskHandoffError('task_result_authority_mismatch');
  const persisted = task.ordinaryFinalReport;
  if (
    task.status === 'done'
      ? persisted?.messageId !== result.id || persisted.handoffMessageId !== handoff.id
      : task.executionRef?.invocationId !== record.invocationId ||
        !ordinaryResultExecutionMatches(task, handoff.id) ||
        result.extra?.stream?.turnInvocationId !== record.invocationId
  ) {
    throw new OrdinaryTaskHandoffError(
      'task_result_assignment_changed',
      await readResultReviewRefusal(service, task, record, handoff.id),
    );
  }
  assertTaskHandoffSource(handoff, request);
  await authorizeTaskHandoff(service.deps, task, request, handoff);
  const cursor = task.ordinaryReviewExecution;
  const successorId = cursor?.handoffMessageId === handoff.id ? cursor.execution.sourceMessageId : undefined;
  let successorWatchKeys: string[] = [];
  if (successorId && successorId !== handoff.id) {
    const source = await service.deps.messages.getById(successorId);
    if (!source || source.extra?.taskHandoffInvalid) throw new OrdinaryTaskHandoffError('task_review_source_invalid');
    const accepted = await readOrdinaryTaskSuccessorSource(service, source);
    if (accepted.task.id !== task.id || accepted.handoff.id !== handoff.id)
      throw new OrdinaryTaskHandoffError('task_review_authority_mismatch');
    successorWatchKeys = accepted.watchKeys;
  }
  const fence = task.status === 'done' ? undefined : await service.authorityFence(handoff.id, task, request);
  return {
    messageId: result.id,
    handoffMessageId: handoff.id,
    result,
    fence: fence && { ...fence, watchKeys: [...fence.watchKeys, ...successorWatchKeys] },
  };
}

export interface OrdinaryTaskResultDeliveryDeps {
  messages: IMessageStore;
  queue: InvocationQueue;
  dispatchProposals?: IDispatchProposalStore;
  log: Parameters<typeof preflightNegativeAuthorizationFence>[0]['log'];
}

/** The original Task records the final source before the existing A2A transport can publish it. */
export async function deliverOrdinaryTaskResult(
  deps: OrdinaryTaskResultDeliveryDeps,
  task: TaskItem,
  record: InvocationRecord,
  result: StoredMessage,
) {
  const report = task.ordinaryFinalReport;
  if (task.status !== 'done' || !report || report.messageId !== result.id || !task.ownerCatId)
    throw new OrdinaryTaskHandoffError('task_result_not_committed');
  const clientMessageId = `ordinary-task-final:${createHash('sha256')
    .update(JSON.stringify([task.id, report.handoffMessageId]))
    .digest('hex')}`;
  const ports = { messageStore: deps.messages, invocationQueue: deps.queue };
  const targetCats = [task.ownerCatId];
  const from = { kind: 'agent' as const, catId: createCatId(record.catId) };
  const previous = await deps.messages.getByIdempotencyKey(record.userId, task.threadId, clientMessageId);
  if (previous) {
    if (
      previous.extra?.crossPost?.sourceMessageId !== result.id ||
      previous.deletedAt ||
      previous.recall ||
      previous._tombstone
    )
      throw new OrdinaryTaskHandoffError('task_result_delivery_conflict');
    return { clientMessageId, messageId: previous.id, replayed: true };
  }
  const denied = await preflightNegativeAuthorizationFence({
    content: '',
    isCrossThread: true,
    senderCatId: from.catId,
    sourceThreadId: record.threadId,
    sourceInvocationId: record.invocationId,
    sourceInvocationCreatedAt: record.createdAt,
    targetThreadId: task.threadId,
    ownerUserId: record.userId,
    explicitTargetCats: targetCats,
    suppressRouting: false,
    dispatchProposalStore: deps.dispatchProposals,
    log: deps.log,
  });
  if (denied) throw new OrdinaryTaskHandoffError('task_result_dispatch_blocked');
  const plan = planA2AFanoutAdmission(ports, {
    userId: record.userId,
    ownerAuthProvenance: record.ownerAuthProvenance,
    content: result.content,
    targetCats,
    threadId: task.threadId,
    createdAt: result.timestamp,
    callerCatId: from.catId,
    isCrossThread: true,
  });
  if (plan.acceptedTargetCats.length !== 1) throw new OrdinaryTaskHandoffError('task_result_dispatch_deferred');
  const delivered = await appendA2ASourceWithLedgerAdmission(
    ports,
    {
      from,
      userId: record.userId,
      threadId: task.threadId,
      content: result.content,
      ...(result.contentBlocks ? { contentBlocks: result.contentBlocks } : {}),
      origin: 'callback',
      mentions: targetCats,
      timestamp: Date.now(),
      idempotencyKey: clientMessageId,
      extra: {
        ...(result.extra?.rich ? { rich: result.extra.rich } : {}),
        crossPost: { sourceThreadId: record.threadId, sourceMessageId: result.id },
      },
    },
    { plan, ownerAuthProvenance: record.ownerAuthProvenance },
  );
  return { clientMessageId, messageId: delivered.message.id, replayed: delivered.preAdmittedReplayed ?? false };
}
