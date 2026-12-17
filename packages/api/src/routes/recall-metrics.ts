import { cueRecallThreadEventsResponseSchema } from '@clowder-ai/plugin-memory-contract/cue';
import {
  MEMORY_RECALL_TRAJECTORY_SIGNALS,
  type MemoryRecallAnchorRequest,
  type MemoryRecallAnchorRow,
  type MemoryRecallLifecycleRequest,
  type MemoryRecallTrajectoryRequest,
  memoryRecallCrossCatMetricsResult,
  memoryRecallLedgerResult,
  memoryRecallLifecycleThreeAxisResult,
  memoryRecallLifecycleTracesResult,
  memoryRecallLifecycleVerificationEventsResult,
  memoryRecallMetricsResult,
  memoryRecallTrajectoryListResult,
  memoryRecallTrajectorySignalsResult,
  memoryRecallTrajectoryVerifyPendingResult,
} from '@clowder-ai/plugin-memory-contract/recall';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';
import { callMemoryOwner, type MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  resolveDirectLocalAuthorizationUserId,
  resolveHeaderUserId,
  resolveSessionUserId,
} from '../utils/request-identity.js';
import { withRecallMetricsSignal } from './recall-metrics-request.js';
import {
  nextRecallReplyCursor,
  parseRecallReplyCursor,
  projectRecallReplies,
  type RecallReplyMessageStore,
} from './recall-reply-index.js';

export interface RecallMetricsRoutesOptions {
  metricsProvider?: Pick<MemoryPluginHost, 'attempt'>;
  lifecycleProvider?: { ownerUserId: string; provider: Pick<MemoryPluginHost, 'attempt'> };
  trajectoryProvider?: { ownerUserId: string; provider: Pick<MemoryPluginHost, 'attempt'> };
  recallThreadEvents?: { provider: Pick<MemoryPluginHost, 'attempt'> };
  readAnchors?: (
    input: Extract<MemoryRecallAnchorRequest, { operation: 'recall.anchors' }>['input'],
    userId: string,
  ) => Promise<MemoryRecallAnchorRow[]>;
  refreshAnchors?: (userId: string) => Promise<void>;
  messageStore?: RecallReplyMessageStore;
  /** Optional: pass threadStore to enable thread ownership validation on /api/recall/events. */
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
}

async function recallDiagnostics<T>(
  opts: RecallMetricsRoutesOptions['lifecycleProvider'],
  request: FastifyRequest,
  reply: FastifyReply,
  command: MemoryRecallLifecycleRequest | MemoryRecallTrajectoryRequest,
  schema: ZodType<T>,
) {
  const sessionUserId = resolveSessionUserId(request);
  const userId = sessionUserId ?? resolveDirectLocalAuthorizationUserId(request);
  if (!userId) return reply.code(401).send({ error: 'Missing X-Cat-Cafe-User header' });
  const surface = command.operation.startsWith('recall.trajectories.') ? 'trajectories' : 'lifecycle';
  if (!opts) return reply.code(503).send({ error: 'Recall ' + surface + ' unavailable' });
  if (userId !== opts.ownerUserId) return reply.code(403).send({ error: 'Owner required' });

  try {
    const value = await withRecallMetricsSignal(request, reply, (signal) =>
      callMemoryOwner(opts.provider, command, schema, userId, {
        ...(sessionUserId ? { browserAuthority: 'session' } : { ownerAuthProvenance: 'strict' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
        assertCurrent: request.assertSessionCurrent,
      }),
    );
    request.assertSessionCurrent?.();
    return value;
  } catch {
    return reply.code(503).send({ error: `Recall ${surface} unavailable` });
  }
}

async function canReadRecallThread(
  threadStore: Pick<IThreadStore, 'list'>,
  thread: { id: string; createdBy: string },
  userId: string,
): Promise<boolean> {
  if (canAccessThread(thread, userId)) return true;
  if (thread.createdBy !== 'system') return false;
  const userVisibleThreads = await threadStore.list(userId);
  return userVisibleThreads.some((visibleThread) => visibleThread.id === thread.id);
}

export const recallMetricsRoutes: FastifyPluginAsync<RecallMetricsRoutesOptions> = async (app, opts) => {
  const { metricsProvider } = opts;

  app.get<{
    Querystring: { days?: string; catId?: string; toolName?: string; refresh?: string };
  }>('/api/recall/metrics', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const catId = request.query.catId || undefined;
    const toolName = request.query.toolName || undefined;
    const forceRefresh = request.query.refresh === '1';
    try {
      if (!metricsProvider) return reply.code(503).send({ error: 'Recall metrics unavailable' });
      return await withRecallMetricsSignal(request, reply, (signal) =>
        callMemoryOwner(
          metricsProvider,
          { operation: 'recall.metrics', input: { days, catId, toolName, refresh: forceRefresh } },
          memoryRecallMetricsResult,
          userId,
          { signal, assertCurrent: () => request.assertSessionCurrent?.() },
        ),
      );
    } catch {
      // Failed/cancelled computations are never cached or retried on the API loop.
      return reply.code(503).send({ error: 'Recall metrics unavailable' });
    }
  });

  app.get<{
    Querystring: { limit?: string; dormancyThreshold?: string; refresh?: string };
  }>('/api/recall/anchors', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const refresh = request.query.refresh === '1';
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '20', 10) || 20), 100);
    const threshold = parseInt(request.query.dormancyThreshold ?? '0', 10);
    if (!opts.readAnchors) return reply.code(503).send({ error: 'Recall anchors unavailable' });
    try {
      return {
        anchors: await opts.readAnchors(
          { limit, refresh, ...(threshold > 0 ? { dormancyThreshold: threshold } : {}) },
          userId,
        ),
      };
    } catch {
      return reply.status(503).send({ error: 'Recall anchors unavailable' });
    }
  });

  app.get('/api/recall/flags', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });
    return { f200: { consumptionRerank: process.env.F200_CONSUMPTION_RERANK ?? 'off' } };
  });

  app.post('/api/recall/anchors/refresh', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    try {
      if (!opts.refreshAnchors) return reply.code(503).send({ error: 'Recall anchors unavailable' });
      await opts.refreshAnchors(userId);
      return { status: 'ok' };
    } catch {
      return reply.status(503).send({ error: 'Recall anchors unavailable' });
    }
  });

  app.get<{
    Querystring: { days?: string };
  }>('/api/recall/metrics/cross-cat', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    if (!metricsProvider) return reply.code(503).send({ error: 'Recall metrics unavailable' });
    try {
      return await withRecallMetricsSignal(request, reply, (signal) =>
        callMemoryOwner(
          metricsProvider,
          { operation: 'recall.metrics.cross_cat', input: { days } },
          memoryRecallCrossCatMetricsResult,
          userId,
          { signal, assertCurrent: () => request.assertSessionCurrent?.() },
        ),
      );
    } catch {
      return reply.code(503).send({ error: 'Recall metrics unavailable' });
    }
  });

  app.get<{
    Querystring: { days?: string; catId?: string; invocationId?: string; verified?: string; limit?: string };
  }>('/api/recall/trajectories', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const catId = request.query.catId || undefined;
    const invocationId = request.query.invocationId || undefined;
    const verified = request.query.verified === 'true' ? true : request.query.verified === 'false' ? false : undefined;
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '20', 10) || 20), 100);

    return recallDiagnostics(
      opts.trajectoryProvider,
      request,
      reply,
      { operation: 'recall.trajectories.list', input: { days, catId, invocationId, verified, limit } },
      memoryRecallTrajectoryListResult,
    );
  });

  app.post<{
    Querystring: { days?: string };
  }>('/api/recall/trajectories/verify-pending', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    return recallDiagnostics(
      opts.trajectoryProvider,
      request,
      reply,
      { operation: 'recall.trajectories.verify_pending', input: { days } },
      memoryRecallTrajectoryVerifyPendingResult,
    );
  });

  const validSignals = new Set<string>(MEMORY_RECALL_TRAJECTORY_SIGNALS);

  app.post<{
    Params: { trajectoryId: string };
    Body: { signals: string[] };
  }>('/api/recall/trajectories/:trajectoryId/signals', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const { trajectoryId } = request.params;
    const { signals } = request.body ?? {};
    if (!Array.isArray(signals) || signals.length === 0) {
      return reply.status(400).send({ error: 'signals must be a non-empty string array' });
    }

    const invalid = signals.filter((s) => !validSignals.has(s));
    if (invalid.length > 0) {
      return reply
        .status(400)
        .send({ error: `Invalid signals: ${invalid.join(', ')}. Valid: ${[...validSignals].join(', ')}` });
    }

    const result = await recallDiagnostics(
      opts.trajectoryProvider,
      request,
      reply,
      {
        operation: 'recall.trajectories.signals',
        input: {
          trajectoryId,
          signals: signals as Extract<
            MemoryRecallTrajectoryRequest,
            { operation: 'recall.trajectories.signals' }
          >['input']['signals'],
        },
      },
      memoryRecallTrajectorySignalsResult,
    );
    if (result.status === 'missing') return reply.status(404).send({ error: `Trajectory ${trajectoryId} not found` });
    return result;
  });

  // F102 bugfix: RecallFeed history — query recall_events by threadId
  // so the UI can show recall history beyond the HISTORY_PAGE_SIZE message window.
  app.get<{
    Querystring: { threadId: string; limit?: string; replyBeforeTs?: string; replyBeforeId?: string };
  }>('/api/recall/events', async (request, reply) => {
    const sessionUserId = resolveSessionUserId(request);
    const userId = sessionUserId ?? resolveDirectLocalAuthorizationUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const threadId = request.query.threadId;
    if (!threadId) return reply.status(400).send({ error: 'threadId is required' });

    // Thread ownership guard: fail-closed — require threadStore
    if (!opts.threadStore) {
      return reply.status(503).send({ error: 'Thread store unavailable' });
    }
    const thread = await opts.threadStore.get(threadId);
    if (!thread || thread.deletedAt) return reply.status(404).send({ error: 'Thread not found' });
    if (!(await canReadRecallThread(opts.threadStore, thread, userId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '100', 10) || 100), 500);

    // Coordinates are read only after the thread access guard. They remain available when memory is disabled.
    const cursor = parseRecallReplyCursor(request.query.replyBeforeTs, request.query.replyBeforeId);
    if (cursor === 'invalid') return reply.status(400).send({ error: 'Invalid reply cursor' });
    if (cursor && !opts.messageStore?.getThreadReplyProjection && !opts.messageStore?.getByThreadBefore)
      return reply.status(503).send({ error: 'Reply reader unavailable' });
    const replyMessages = !opts.messageStore
      ? []
      : opts.messageStore.getThreadReplyProjection
        ? await opts.messageStore.getThreadReplyProjection(threadId, userId, 500, cursor ?? undefined)
        : cursor && opts.messageStore.getByThreadBefore
          ? await opts.messageStore.getByThreadBefore(threadId, cursor.timestamp, 500, cursor.messageId, userId)
          : await opts.messageStore.getByThread(threadId, 500, userId);
    const replies = projectRecallReplies(replyMessages);
    const replyCursor = nextRecallReplyCursor(replyMessages);
    const unavailable = { replies, replyCursor, events: [], cueInvocationIds: [], sourceViews: [] };
    const provider = opts.recallThreadEvents?.provider;
    const result = provider
      ? await withRecallMetricsSignal(request, reply, (signal) =>
          callMemoryOwner(
            provider,
            { operation: 'cue.recall_thread_events', input: { threadId, limit } },
            cueRecallThreadEventsResponseSchema,
            userId,
            {
              threadId,
              privateOwnerAccess: true,
              conversationRead: { userId, threadId },
              publicReply: true,
              ...(sessionUserId ? { browserAuthority: 'session' } : { ownerAuthProvenance: 'strict' }),
              signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
              assertCurrent: request.assertSessionCurrent,
            },
          ),
        ).catch(() => undefined)
      : undefined;
    const current = await opts.threadStore.get(threadId);
    if (!current || current.deletedAt) return reply.status(404).send({ error: 'Thread not found' });
    if (current.createdBy !== thread.createdBy || !(await canReadRecallThread(opts.threadStore, current, userId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    try {
      request.assertSessionCurrent?.();
    } catch {
      return reply.status(401).send({ error: 'Session no longer current' });
    }
    if (!result) return unavailable;
    if ('status' in result) {
      if (result.status === 403) return reply.status(403).send({ error: result.error });
      return unavailable;
    }
    return { replies, replyCursor, ...result };
  });

  // F263 Phase C: three-axis lifecycle snapshot
  app.get<{
    Querystring: { days?: string };
  }>('/api/recall/lifecycle/three-axis', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
    return recallDiagnostics(
      opts.lifecycleProvider,
      request,
      reply,
      { operation: 'recall.lifecycle.three_axis', input: { days } },
      memoryRecallLifecycleThreeAxisResult,
    );
  });

  // F263 Phase C: verification events query
  app.get<{
    Querystring: { target?: string; days?: string; limit?: string };
  }>('/api/recall/lifecycle/verification-events', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
    const target = request.query.target || undefined;
    return recallDiagnostics(
      opts.lifecycleProvider,
      request,
      reply,
      { operation: 'recall.lifecycle.verification_events', input: { days, limit, targetAnchor: target } },
      memoryRecallLifecycleVerificationEventsResult,
    );
  });

  // F263 Phase C: lifecycle traces query (for drill-down)
  app.get<{
    Querystring: { kind?: string; category?: string; sourceFamily?: string; days?: string; limit?: string };
  }>('/api/recall/lifecycle/traces', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
    const { kind, sourceFamily } = request.query;
    const category = request.query.category || undefined;
    return recallDiagnostics(
      opts.lifecycleProvider,
      request,
      reply,
      {
        operation: 'recall.lifecycle.traces',
        input: { days, limit, kind, category, sourceFamily },
      },
      memoryRecallLifecycleTracesResult,
    );
  });

  // F263 B.5 Task 4: consumption ledger — stateless aggregate over recall_events
  // Thread-scoped: only aggregates events from threads the caller can access.
  app.get<{
    Querystring: { days?: string };
  }>('/api/recall/ledger', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
    return recallDiagnostics(
      opts.lifecycleProvider,
      request,
      reply,
      { operation: 'recall.ledger', input: { days } },
      memoryRecallLedgerResult,
    );
  });
};
