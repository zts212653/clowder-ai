import { createCatId, getLifecycleAppendOutcome } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { queueEntryOwnerId } from '../domains/cats/services/agents/invocation/InvocationQueue.js';
import { queueEntryId } from '../domains/cats/services/agents/invocation/queue-ledger/QueueLedger.js';
import {
  isOwnerRecoverableRoutingTarget,
  isOwnerRepeatableAppendTarget,
} from '../domains/cats/services/agents/invocation/queue-routing-recovery-policy.js';
import { repeatUncertainAppend } from '../domains/cats/services/agents/invocation/repeat-uncertain-append.js';
import { emitQueueUpdated } from '../utils/queue-enrichment.js';
import { resolveStrictUserId } from '../utils/request-identity.js';
import type { QueueRoutesOptions } from './queue.js';

const expectedAppend = z
  .object({
    expectedResponseMessageId: z.string().min(1).max(256),
    expectedInvocationId: z.string().min(1).max(256).optional(),
  })
  .strict();

type Params = { threadId: string; sourceMessageId: string; targetCatId: string };
type Authorize = (request: FastifyRequest, reply: FastifyReply, threadId: string) => Promise<{ userId: string } | null>;

/** Only current Queue/History truth authorizes an owner attempt on the original source and target. */
export function registerQueueRoutingRecovery(
  app: FastifyInstance,
  deps: QueueRoutesOptions,
  authorize: Authorize,
): void {
  const resolve = async (request: FastifyRequest<{ Params: Params }>, reply: FastifyReply) => {
    const { threadId, sourceMessageId, targetCatId } = request.params;
    const owner = await authorize(request, reply, threadId);
    if (!owner) return null;
    const source = await deps.messageStore?.getById(sourceMessageId);
    if (
      !source ||
      source.threadId !== threadId ||
      source.userId !== owner.userId ||
      source.deletedAt ||
      source.recall ||
      source._tombstone ||
      source.deliveryStatus === 'canceled'
    ) {
      reply.code(404).send({ error: '原消息不存在或不可重试', code: 'ROUTING_RECOVERY_NOT_FOUND' });
      return null;
    }
    const entryId = queueEntryId(source.id);
    const entry = await deps.invocationQueue.getDurableEntry(threadId, entryId);
    const dispatch = source.lifecycle?.dispatchRefs?.find((ref) => ref.targetId === targetCatId);
    const response = dispatch?.statusMessageId ? await deps.messageStore?.getById(dispatch.statusMessageId) : undefined;
    const pending =
      entry && queueEntryOwnerId(entry) === owner.userId && isOwnerRecoverableRoutingTarget(entry, source, targetCatId);
    const failure = source.lifecycle?.appendFailures?.find(
      (item) => item.targetId === targetCatId && item.responseMessageId === dispatch?.statusMessageId,
    );
    const appendOutcome = getLifecycleAppendOutcome(dispatch, source.lifecycle);
    const status = appendOutcome
      ? appendOutcome === 'not_accepted'
        ? 'not_received'
        : appendOutcome === 'incomplete'
          ? 'incomplete'
          : 'unconfirmed'
      : pending
        ? entry.status === 'claimed'
          ? 'running'
          : entry.delivery.routingHeldTargetIds?.includes(targetCatId)
            ? 'failed'
            : 'running'
        : response?.lifecycle?.kind === 'response'
          ? response.lifecycle.status === 'completed'
            ? 'succeeded'
            : response.lifecycle.status === 'processing'
              ? 'running'
              : 'unavailable'
          : 'unavailable';
    return { userId: owner.userId, threadId, entryId, targetCatId, source, status, dispatch, response, failure };
  };

  const isAppendTargetStillStopping = (current: NonNullable<Awaited<ReturnType<typeof resolve>>>): boolean => {
    if (deps.invocationTracker.hasPendingTeardown?.(current.threadId, current.targetCatId)) return true;
    if (current.failure?.acceptance !== 'incomplete') return false;
    const responseLifecycle = current.response?.lifecycle?.kind === 'response' ? current.response.lifecycle : undefined;
    if (responseLifecycle?.status === 'processing') return true;
    if (
      responseLifecycle?.status !== 'completed' &&
      deps.invocationTracker.hasUnsettledActiveRun?.(current.threadId, {
        targetId: current.targetCatId,
        invocationId: current.failure.invocationId,
        responseMessageId: current.failure.responseMessageId,
      })
    )
      return true;
    const stream = (current.response?.extra as { stream?: { invocationId?: unknown } } | undefined)?.stream;
    const parentExecutionId = typeof stream?.invocationId === 'string' ? stream.invocationId : undefined;
    return Boolean(
      parentExecutionId &&
        deps.queueProcessor.hasProcessingSlotReservation?.(current.threadId, current.targetCatId, parentExecutionId),
    );
  };

  app.get<{ Params: Params }>(
    '/api/threads/:threadId/messages/:sourceMessageId/routing-targets/:targetCatId',
    async (request, reply) => {
      const current = await resolve(request, reply);
      if (current) {
        const stopping = isAppendTargetStillStopping(current);
        return {
          status: current.status,
          canRepeat: !stopping && isOwnerRepeatableAppendTarget(current.source, current.targetCatId, current.response),
          ...(stopping ? { stopping: true } : {}),
        };
      }
    },
  );
  app.post<{ Params: Params }>(
    '/api/threads/:threadId/messages/:sourceMessageId/routing-targets/:targetCatId/reconcile',
    async (request, reply) => {
      const userId = resolveStrictUserId(request);
      if (!userId) return reply.code(401).send({ error: '请登录后核对投递', code: 'AUTH_REQUIRED' });
      const current = await resolve(request, reply);
      if (!current) return;
      const expected = expectedAppend.safeParse(request.body);
      if (!expected.success) return reply.code(400).send({ error: '缺少原投递身份，请刷新状态' });
      if (
        !current.dispatch ||
        current.dispatch.statusMessageId !== expected.data.expectedResponseMessageId ||
        (expected.data.expectedInvocationId &&
          (current.response?.lifecycle?.kind !== 'response' ||
            current.response.lifecycle.invocationId !== expected.data.expectedInvocationId))
      )
        return reply.code(409).send({ error: '原投递状态已变化，请刷新状态', code: 'APPEND_RECONCILE_STALE' });
      await deps.queueProcessor.reconcileAppendDelivery(current.threadId, current.source.id, current.targetCatId);
      return { status: 'checked' };
    },
  );
  app.post<{ Params: Params }>(
    '/api/threads/:threadId/messages/:sourceMessageId/routing-targets/:targetCatId/repeat',
    async (request, reply) => {
      const userId = resolveStrictUserId(request);
      if (!userId) return reply.code(401).send({ error: '请登录后再发一次', code: 'AUTH_REQUIRED' });
      const current = await resolve(request, reply);
      if (!current) return;
      if (userId !== current.userId) return reply.code(401).send({ error: '请登录后再发一次', code: 'AUTH_REQUIRED' });
      if (!deps.messageStore || deps.isCatAvailable?.(createCatId(current.targetCatId)) === false)
        return reply.code(409).send({ error: '这只猫目前无法接收，请稍后再试', code: 'APPEND_REPEAT_UNAVAILABLE' });
      const expected = expectedAppend.safeParse(request.body);
      if (!expected.success) return reply.code(400).send({ error: '缺少原投递身份，请刷新状态' });
      if (
        current.dispatch?.statusMessageId !== expected.data.expectedResponseMessageId ||
        (expected.data.expectedInvocationId && current.failure?.invocationId !== expected.data.expectedInvocationId)
      )
        return reply.code(409).send({ error: '原投递状态已变化，请刷新状态', code: 'APPEND_REPEAT_STALE' });
      if (isAppendTargetStillStopping(current))
        return reply
          .code(409)
          .send({ error: '上一轮仍在停止中，请等停止完成后再发一次', code: 'APPEND_REPEAT_STOPPING' });
      const result = await repeatUncertainAppend(
        deps.invocationQueue,
        deps.messageStore,
        current.source,
        current.targetCatId,
      );
      if (!result)
        return reply.code(409).send({ error: '正在核对或消息状态已变化，请刷新状态', code: 'APPEND_REPEAT_STALE' });
      await emitQueueUpdated(
        deps.socketManager,
        userId,
        current.threadId,
        deps.invocationQueue.list(current.threadId, userId),
        'append_repeated',
      );
      void deps.queueProcessor
        .requestDrain(current.threadId)
        .catch((error) => request.log.error({ error }, 'Append repeat drain failed'));
      return reply.code(202).send({ status: 'repeated', messageId: result.message.id, entryId: result.entryId });
    },
  );
  app.post<{ Params: Params }>(
    '/api/threads/:threadId/messages/:sourceMessageId/routing-targets/:targetCatId/retry',
    async (request, reply) => {
      if (!resolveStrictUserId(request)) {
        reply.code(401);
        return { error: '请登录后重试', code: 'AUTH_REQUIRED' };
      }
      const current = await resolve(request, reply);
      if (!current) return;
      if (resolveStrictUserId(request) !== current.userId) {
        reply.code(401);
        return { error: '请登录后重试', code: 'AUTH_REQUIRED' };
      }
      if (current.status !== 'failed' || deps.isCatAvailable?.(createCatId(current.targetCatId)) === false) {
        reply.code(409);
        return { error: '该目标已在执行、已完成或当前不可重试，请刷新状态', code: 'ROUTING_RECOVERY_STALE' };
      }
      const result = await deps.queueProcessor.retryRoutingTarget(
        current.threadId,
        current.userId,
        current.entryId,
        current.targetCatId,
      );
      if (!result.started) {
        reply.code(409);
        return { error: '本次未执行；成员仍被暂停、正在忙碌或消息状态已变化', code: 'ROUTING_RECOVERY_NOT_STARTED' };
      }
      reply.code(202);
      return { status: 'retrying' };
    },
  );
}
