import { randomUUID } from 'node:crypto';
import { isRecallResultStatus } from '@cat-cafe/shared';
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
import type Database from 'better-sqlite3';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';
import { CrossCatMetricsComputer } from '../domains/memory/CrossCatMetricsComputer.js';
import { freezeF200Flags } from '../domains/memory/f200-types.js';
import { LifecycleTraceStore } from '../domains/memory/LifecycleTraceStore.js';
import { RecallMetricsComputer } from '../domains/memory/RecallMetricsComputer.js';
import { RecallMetricsReader } from '../domains/memory/RecallMetricsReader.js';
import { callMemoryOwner, type MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveHeaderUserId, resolveSessionUserId } from '../utils/request-identity.js';
import { type RecallSourceReaders, readRecallSourceViews } from './recall-candidate-view.js';
import { withRecallMetricsSignal } from './recall-metrics-request.js';
import {
  nextRecallReplyCursor,
  parseRecallReplyCursor,
  projectRecallReplies,
  type RecallReplyMessageStore,
} from './recall-reply-index.js';

export interface RecallMetricsRoutesOptions {
  evidenceDb: Database.Database;
  readAnchors?: (
    input: Extract<MemoryRecallAnchorRequest, { operation: 'recall.anchors' }>['input'],
    userId: string,
  ) => Promise<MemoryRecallAnchorRow[]>;
  refreshAnchors?: (userId: string) => Promise<void>;
  lifecycleProvider?: Pick<MemoryPluginHost, 'attempt'>;
  metricsProvider?: Pick<MemoryPluginHost, 'attempt'>;
  threadEventsProvider?: Pick<MemoryPluginHost, 'attempt'>;
  trajectoryProvider?: Pick<MemoryPluginHost, 'attempt'>;
  /** Optional: pass messageStore + taskStore to enable AC-D2.1/D2.2/D2.3 auto-detection. */
  messageStore?: RecallReplyMessageStore;
  personMemoryStore?: RecallSourceReaders['personMemoryStore'];
  personDeliveryReader?: RecallSourceReaders['personDeliveryReader'];
  cueSourceReader?: RecallSourceReaders['cueSourceReader'];
  readDocumentCandidate?: (
    anchor: string,
    userId: string,
  ) => ReturnType<NonNullable<RecallSourceReaders['readDocumentCandidate']>>;
  profileMemoryStore?: RecallSourceReaders['profileMemoryStore'];
  tasteSources?: RecallSourceReaders['tasteSources'];
  eventSources?: RecallSourceReaders['eventSources'];
  /** Optional: pass threadStore to enable thread ownership validation on /api/recall/events. */
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
}

export { clearRecallMetricsCache } from '../domains/memory/RecallMetricsReader.js';

async function isThreadIndexedForUser(
  threadStore: Pick<IThreadStore, 'list'>,
  threadId: string,
  userId: string,
): Promise<boolean> {
  const userVisibleThreads = await threadStore.list(userId);
  return userVisibleThreads.some((visibleThread) => visibleThread.id === threadId);
}

export const recallMetricsRoutes: FastifyPluginAsync<RecallMetricsRoutesOptions> = async (app, opts) => {
  const computer = new RecallMetricsComputer(opts.evidenceDb);
  const metricsReader = new RecallMetricsReader(opts.evidenceDb.name);
  const crossCatComputer = new CrossCatMetricsComputer(opts.evidenceDb);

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
      return await withRecallMetricsSignal(request, reply, (signal) =>
        opts.metricsProvider
          ? callMemoryOwner(
              opts.metricsProvider,
              { operation: 'recall.metrics', input: { days, catId, toolName, refresh: forceRefresh } },
              memoryRecallMetricsResult,
              userId,
              { signal },
            )
          : metricsReader.read({ days, catId, toolName }, signal, forceRefresh),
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
    if (opts.readAnchors) {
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
    }
    if (refresh) computer.refreshAnchorMetrics();

    if (threshold > 0) {
      return { anchors: computer.getDormantAnchors(threshold, limit) };
    }
    return { anchors: computer.getPopularAnchors(limit) };
  });

  app.get('/api/recall/flags', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });
    return { f200: freezeF200Flags() };
  });

  app.post('/api/recall/anchors/refresh', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    try {
      if (opts.refreshAnchors) await opts.refreshAnchors(userId);
      else computer.refreshAnchorMetrics();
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
    const provider = opts.metricsProvider;
    if (!provider) return crossCatComputer.compute(days);
    try {
      return await withRecallMetricsSignal(request, reply, (signal) =>
        callMemoryOwner(
          provider,
          { operation: 'recall.metrics.cross_cat', input: { days } },
          memoryRecallCrossCatMetricsResult,
          userId,
          { signal },
        ),
      );
    } catch {
      return reply.code(503).send({ error: 'Recall metrics unavailable' });
    }
  });

  async function attemptTrajectory<T>(
    operation: MemoryRecallTrajectoryRequest,
    schema: ZodType<T>,
    userId: string,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const provider = opts.trajectoryProvider;
    if (!provider) {
      reply.status(503).send({ error: 'Recall trajectory unavailable' });
      return;
    }
    if (!opts.threadStore) {
      reply.status(503).send({ error: 'Thread store unavailable' });
      return;
    }
    const outcome = await withRecallMetricsSignal(request, reply, (signal) =>
      provider.attempt(
        operation,
        {
          catId: 'user',
          userId,
          threadId: 'default',
          invocationId: request.id,
          memoryRecallTrajectory: operation,
          assertCurrent: async () => signal.throwIfAborted(),
        },
        signal,
      ),
    );
    const result = schema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
    if (result.success) return result.data;
    reply.status(503).send({ error: 'Recall trajectory unavailable' });
  }

  app.get<{
    Querystring: { days?: string; catId?: string; invocationId?: string; verified?: string; limit?: string };
  }>('/api/recall/trajectories', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const catId = request.query.catId || undefined;
    const invocationId = request.query.invocationId || undefined;
    const verified = request.query.verified === 'true' ? true : request.query.verified === 'false' ? false : undefined;
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '20', 10) || 20), 100);

    return attemptTrajectory(
      {
        operation: 'recall.trajectories.list',
        input: {
          days,
          limit,
          ...(catId ? { catId } : {}),
          ...(invocationId ? { invocationId } : {}),
          ...(verified === undefined ? {} : { verified }),
        },
      },
      memoryRecallTrajectoryListResult,
      userId,
      request,
      reply,
    );
  });

  app.post<{
    Querystring: { days?: string };
  }>('/api/recall/trajectories/verify-pending', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    return attemptTrajectory(
      { operation: 'recall.trajectories.verify_pending', input: { days } },
      memoryRecallTrajectoryVerifyPendingResult,
      userId,
      request,
      reply,
    );
  });

  type TrajectorySignal = (typeof MEMORY_RECALL_TRAJECTORY_SIGNALS)[number];
  const validTrajectorySignals = new Set<string>(MEMORY_RECALL_TRAJECTORY_SIGNALS);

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

    if (!signals.every((signal): signal is TrajectorySignal => validTrajectorySignals.has(signal))) {
      const invalid = signals.filter((signal) => !validTrajectorySignals.has(signal));
      return reply.status(400).send({
        error: `Invalid signals: ${invalid.join(', ')}. Valid: ${MEMORY_RECALL_TRAJECTORY_SIGNALS.join(', ')}`,
      });
    }

    const result = await attemptTrajectory(
      {
        operation: 'recall.trajectories.signals',
        input: { trajectoryId, signals: [signals[0]!, ...signals.slice(1)] },
      },
      memoryRecallTrajectorySignalsResult,
      userId,
      request,
      reply,
    );
    if (result?.status !== 'missing') return result;
    return reply.status(404).send({ error: 'Trajectory ' + trajectoryId + ' not found' });
  });

  // F102 bugfix: RecallFeed history — query recall_events by threadId
  // so the UI can show recall history beyond the HISTORY_PAGE_SIZE message window.
  app.get<{
    Querystring: { threadId: string; limit?: string; replyBeforeTs?: string; replyBeforeId?: string };
  }>('/api/recall/events', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const threadId = request.query.threadId;
    if (!threadId) return reply.status(400).send({ error: 'threadId is required' });

    // Thread ownership guard: fail-closed — require threadStore
    if (!opts.threadStore) {
      return reply.status(503).send({ error: 'Thread store unavailable' });
    }
    const thread = await opts.threadStore.get(threadId);
    if (!thread || thread.deletedAt) return reply.status(404).send({ error: 'Thread not found' });
    const canReadRecallEvents =
      canAccessThread(thread, userId) ||
      (thread.createdBy === 'system' && (await isThreadIndexedForUser(opts.threadStore, thread.id, userId)));
    if (!canReadRecallEvents) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '100', 10) || 100), 500);

    // Bound the read; no message bodies or tool payloads cross this projection.
    // Coordinates are read only after the existing thread access guard above.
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
    const includeMatter = resolveSessionUserId(request) !== null;
    const threadEventsProvider = opts.threadEventsProvider;
    if (threadEventsProvider) {
      const result = await withRecallMetricsSignal(request, reply, (signal) =>
        threadEventsProvider.attempt(
          { operation: 'cue.recall_thread_events', input: { threadId, limit } },
          {
            catId: 'user',
            userId,
            threadId,
            invocationId: randomUUID(),
            memoryRecallThreadEvents: { threadId, includeMatter },
            assertCurrent: async () => signal.throwIfAborted(),
          },
          signal,
        ),
      );
      if (result.status === 'failed') {
        return reply.code(503).send({ error: 'Recall reader unavailable' });
      }
      const parsed = cueRecallThreadEventsResponseSchema.safeParse(result.value);
      if (!parsed.success) return reply.code(503).send({ error: 'Recall reader unavailable' });
      if ('status' in parsed.data) return reply.code(parsed.data.status).send({ error: parsed.data.error });
      return { ...parsed.data, replies, replyCursor: nextRecallReplyCursor(replyMessages) };
    }
    const rows = opts.evidenceDb
      .prepare(
        `SELECT recall_id, cat_id, invocation_id, source_event_id, tool_name, query, mode, scope,
              candidates_json, consumed_json, result_count, result_status, timestamp,
              source, push_surface, presented, inspected, outcome
       FROM recall_events
       WHERE thread_id = ?
       ORDER BY timestamp DESC
       LIMIT ?`,
      )
      .all(threadId, limit) as Array<{
      recall_id: string;
      cat_id: string;
      invocation_id: string;
      source_event_id: string | null;
      tool_name: string;
      query: string;
      mode: string | null;
      scope: string | null;
      candidates_json: string;
      consumed_json: string;
      result_count: number | null;
      result_status: string | null;
      timestamp: number;
      source: string;
      push_surface: string | null;
      presented: number;
      inspected: number;
      outcome: string | null;
    }>;
    const cueInvocationIds = (
      opts.evidenceDb
        .prepare(
          `SELECT invocation_id FROM memory_cue_events WHERE owner_user_id = ? AND thread_id = ?
       AND (? = 1 OR resolver_family != 'matter')
       GROUP BY invocation_id ORDER BY MAX(occurred_at) DESC LIMIT 100`,
        )
        .all(userId, threadId, includeMatter ? 1 : 0) as Array<{ invocation_id: string }>
    ).map((row) => row.invocation_id);
    const { readDocumentCandidate } = opts;
    const sourceViews = await readRecallSourceViews(
      opts.evidenceDb,
      userId,
      threadId,
      rows,
      cueInvocationIds,
      {
        ...opts,
        readDocumentCandidate: readDocumentCandidate ? (anchor) => readDocumentCandidate(anchor, userId) : undefined,
      },
      includeMatter,
    );
    const views = new Map(sourceViews.filter((view) => !view.cueId).map((view) => [view.anchor, view]));
    return {
      replies,
      replyCursor: nextRecallReplyCursor(replyMessages),
      cueInvocationIds,
      sourceViews,
      events: rows.map((r) => {
        const candidates = JSON.parse(r.candidates_json || '[]') as Array<{ anchor: string; docKind?: string }>;
        const consumed = JSON.parse(r.consumed_json || '[]') as Array<{ anchor: string }>;
        const consumedAnchors = new Set(consumed.map((c) => c.anchor));
        const resultStatus = isRecallResultStatus(r.result_status)
          ? r.result_status
          : r.result_count != null
            ? r.result_count === 0
              ? 'no_results'
              : 'counted'
            : 'legacy_unknown';
        const resultCount = resultStatus === 'legacy_unknown' ? undefined : (r.result_count ?? undefined);
        return {
          id: r.recall_id,
          catId: r.cat_id,
          invocationId: r.invocation_id,
          sourceEventId: r.source_event_id ?? undefined,
          consumedCount: consumedAnchors.size,
          toolName: r.tool_name,
          query: r.query,
          mode: r.mode ?? undefined,
          scope: r.scope ?? undefined,
          timestamp: r.timestamp,
          source: r.source,
          ...(r.push_surface ? { pushSurface: r.push_surface } : {}),
          presented: r.presented === 1,
          inspected: r.inspected === 1,
          outcome: r.outcome ?? (r.inspected === 1 ? 'used' : 'ignored'),
          ...(resultCount != null ? { resultCount } : {}),
          resultStatus,
          results: candidates.map((c) => ({
            title: views.get(c.anchor)?.title ?? '',
            ...(views.get(c.anchor)?.titleStatus ? { titleStatus: views.get(c.anchor)?.titleStatus } : {}),
            href: views.get(c.anchor)?.href ?? null,
            anchor: c.anchor,
            sourceType: views.get(c.anchor)?.kind ?? c.docKind,
            consumed: consumedAnchors.has(c.anchor),
          })),
        };
      }),
    };
  });

  // ── F263 Phase C lifecycle endpoints ─────────────────────────────
  // All three endpoints enforce the same thread-scoped access model as
  // /api/recall/ledger: fail-closed without threadStore, scoped to
  // the caller's accessible threads only.

  /** Resolve the calling user's accessible thread IDs. Fail-closed. */
  async function resolveUserThreadIds(
    userId: string,
    reply: { status: (code: number) => { send: (body: unknown) => unknown } },
  ): Promise<string[] | null> {
    if (!opts.threadStore) {
      reply.status(503).send({ error: 'Thread store unavailable' });
      return null;
    }
    const userThreads = await opts.threadStore.list(userId);
    return userThreads.map((t) => t.id);
  }

  async function readScopedLifecycle<T>(
    provider: Pick<MemoryPluginHost, 'attempt'>,
    operation: MemoryRecallLifecycleRequest,
    schema: ZodType<T>,
    userId: string,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    if (!opts.threadStore) return reply.status(503).send({ error: 'Thread store unavailable' });
    const outcome = await withRecallMetricsSignal(request, reply, (signal) =>
      provider.attempt(
        operation,
        {
          catId: 'user',
          userId,
          threadId: 'default',
          invocationId: request.id,
          memoryRecallLifecycle: operation,
          assertCurrent: async () => signal.throwIfAborted(),
        },
        signal,
      ),
    );
    const result = schema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
    return result.success ? result.data : reply.status(503).send({ error: 'Recall reader unavailable' });
  }

  // F263 Phase C: three-axis lifecycle snapshot
  app.get<{
    Querystring: { days?: string };
  }>('/api/recall/lifecycle/three-axis', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    if (opts.lifecycleProvider) {
      const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
      return readScopedLifecycle(
        opts.lifecycleProvider,
        { operation: 'recall.lifecycle.three_axis', input: { days } },
        memoryRecallLifecycleThreeAxisResult,
        userId,
        request,
        reply,
      );
    }
    const threadIds = await resolveUserThreadIds(userId, reply);
    if (threadIds === null) return; // 503 already sent

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);

    if (threadIds.length === 0) {
      const now = Date.now();
      return {
        harmfulConsumption: { value: 0, maturity: 'no-data', reason: '无可访问的 thread。' },
        unmetDemandLowerBound: { value: 0, maturity: 'no-data', reason: '无可访问的 thread。' },
        attentionCost: { value: 0, maturity: 'no-data', reason: '无可访问的 thread。' },
        days,
        from: now - days * 86400000,
        to: now,
      };
    }

    try {
      const traceStore = new LifecycleTraceStore(opts.evidenceDb);
      return traceStore.computeThreeAxis(days, threadIds);
    } catch {
      // V33 migration may not be applied yet — return no-data
      return {
        harmfulConsumption: { value: 0, maturity: 'no-data', reason: 'lifecycle_traces 表尚未初始化。' },
        unmetDemandLowerBound: { value: 0, maturity: 'no-data', reason: 'lifecycle_traces 表尚未初始化。' },
        attentionCost: { value: 0, maturity: 'no-data', reason: 'lifecycle_traces 表尚未初始化。' },
        days,
        from: Date.now() - days * 86400000,
        to: Date.now(),
      };
    }
  });

  // F263 Phase C: verification events query
  app.get<{
    Querystring: { target?: string; days?: string; limit?: string };
  }>('/api/recall/lifecycle/verification-events', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    if (opts.lifecycleProvider) {
      const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
      const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
      const targetAnchor = request.query.target;
      return readScopedLifecycle(
        opts.lifecycleProvider,
        {
          operation: 'recall.lifecycle.verification_events',
          input: { days, limit, ...(targetAnchor ? { targetAnchor } : {}) },
        },
        memoryRecallLifecycleVerificationEventsResult,
        userId,
        request,
        reply,
      );
    }
    const threadIds = await resolveUserThreadIds(userId, reply);
    if (threadIds === null) return;

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const now = Date.now();
    const from = now - days * 86400000;
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
    const target = request.query.target || undefined;

    if (threadIds.length === 0) return { events: [], days, from, to: now };

    try {
      const traceStore = new LifecycleTraceStore(opts.evidenceDb);
      const events = traceStore.getVerificationEvents({
        targetAnchor: target,
        threadIds,
        from,
        to: now,
        limit,
      });
      return { events, days, from, to: now };
    } catch {
      return { events: [], days, from, to: now };
    }
  });

  // F263 Phase C: lifecycle traces query (for drill-down)
  app.get<{
    Querystring: { kind?: string; category?: string; sourceFamily?: string; days?: string; limit?: string };
  }>('/api/recall/lifecycle/traces', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    if (opts.lifecycleProvider) {
      const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
      const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
      const { kind, category, sourceFamily } = request.query;
      return readScopedLifecycle(
        opts.lifecycleProvider,
        {
          operation: 'recall.lifecycle.traces',
          input: {
            days,
            limit,
            ...(kind === undefined ? {} : { kind }),
            ...(category ? { category } : {}),
            ...(sourceFamily === undefined ? {} : { sourceFamily }),
          },
        },
        memoryRecallLifecycleTracesResult,
        userId,
        request,
        reply,
      );
    }
    const threadIds = await resolveUserThreadIds(userId, reply);
    if (threadIds === null) return;

    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const now = Date.now();
    const from = now - days * 86400000;
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);

    if (threadIds.length === 0) return { traces: [], days, from, to: now };

    try {
      const traceStore = new LifecycleTraceStore(opts.evidenceDb);
      const traces = traceStore.query({
        kind: request.query.kind as
          | 'harmful_consumption'
          | 'unmet_demand'
          | 'verification'
          | 'attention_cost'
          | undefined,
        category: request.query.category || undefined,
        sourceFamily: request.query.sourceFamily as
          | 'search_evidence'
          | 'graph_resolve'
          | 'list_recent'
          | 'session_bootstrap'
          | 'cold_context'
          | undefined,
        threadIds,
        from,
        to: now,
        limit,
      });
      return { traces, days, from, to: now };
    } catch {
      return { traces: [], days, from, to: now };
    }
  });

  // F263 B.5 Task 4: consumption ledger — stateless aggregate over recall_events
  // Thread-scoped: only aggregates events from threads the caller can access.
  app.get<{
    Querystring: { days?: string };
  }>('/api/recall/ledger', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    if (opts.lifecycleProvider) {
      const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
      return readScopedLifecycle(
        opts.lifecycleProvider,
        { operation: 'recall.ledger', input: { days } },
        memoryRecallLedgerResult,
        userId,
        request,
        reply,
      );
    }
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
    const now = Date.now();
    const from = now - days * 24 * 60 * 60 * 1000;

    // Fail closed: require threadStore to scope by user's accessible threads
    if (!opts.threadStore) {
      return reply.status(503).send({ error: 'Thread store unavailable' });
    }
    const userThreads = await opts.threadStore.list(userId);
    const threadIds = userThreads.map((t) => t.id);
    if (threadIds.length === 0) {
      return { days, from, to: now, rows: [] };
    }

    const placeholders = threadIds.map(() => '?').join(', ');
    const rows = opts.evidenceDb
      .prepare(
        `SELECT
           source,
           COALESCE(push_surface, tool_name) AS surface,
           COUNT(*) AS presented,
           SUM(inspected) AS inspected,
           SUM(CASE WHEN outcome = 'used' THEN 1 ELSE 0 END) AS used
         FROM recall_events
         WHERE timestamp >= ? AND thread_id IN (${placeholders})
         GROUP BY source, COALESCE(push_surface, tool_name)
         ORDER BY source DESC, presented DESC`,
      )
      .all(from, ...threadIds) as Array<{
      source: string;
      surface: string;
      presented: number;
      inspected: number;
      used: number;
    }>;

    return {
      days,
      from,
      to: now,
      rows: rows.map((r) => ({
        source: r.source as 'push' | 'pull',
        surface: r.surface,
        presented: r.presented,
        inspected: r.inspected,
        used: r.used,
      })),
    };
  });
};
