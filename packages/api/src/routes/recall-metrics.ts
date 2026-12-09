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
import { LifecycleTraceStore } from '../domains/memory/LifecycleTraceStore.js';
import { OutputVerifiedDetector } from '../domains/memory/output-verified-detector.js';
import { RecallMetricsComputer } from '../domains/memory/RecallMetricsComputer.js';
import { RecallMetricsReader } from '../domains/memory/RecallMetricsReader.js';
import { SqliteSignalSources } from '../domains/memory/SqliteSignalSources.js';
import { type SignalMessageStore, ThreadAwareSignalSources } from '../domains/memory/ThreadAwareSignalSources.js';
import { TrajectoryQueryService } from '../domains/memory/TrajectoryQueryService.js';
import { callMemoryOwner, type MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  resolveDirectLocalAuthorizationUserId,
  resolveHeaderUserId,
  resolveSessionUserId,
} from '../utils/request-identity.js';
import { createCueSourceDisplayReader } from './memory/cue-source-display-provider.js';
import {
  createRecallThreadSourceProjection,
  type RecallThreadEventsProvider,
} from './memory/recall-thread-events-provider.js';
import { createTasteCueDisplayReader } from './memory/taste-cue-display-provider.js';
import { type RecallSourceReaders, readRecallSourceViews } from './recall-candidate-view.js';
import { withRecallMetricsSignal } from './recall-metrics-request.js';
import { createRecallPeopleDisplayReader } from './recall-owner-message-view.js';
import {
  nextRecallReplyCursor,
  parseRecallReplyCursor,
  projectRecallReplies,
  type RecallReplyMessageStore,
} from './recall-reply-index.js';

export interface RecallMetricsRoutesOptions {
  evidenceDb?: Database.Database;
  metricsProvider?: Pick<MemoryPluginHost, 'attempt'>;
  lifecycleProvider?: { ownerUserId: string; provider: Pick<MemoryPluginHost, 'attempt'> };
  trajectoryProvider?: { ownerUserId: string; provider: Pick<MemoryPluginHost, 'attempt'> };
  recallThreadEvents?: RecallThreadEventsProvider;
  readAnchors?: (
    input: Extract<MemoryRecallAnchorRequest, { operation: 'recall.anchors' }>['input'],
    userId: string,
  ) => Promise<MemoryRecallAnchorRow[]>;
  refreshAnchors?: (userId: string) => Promise<void>;
  /** Optional: pass messageStore + taskStore to enable AC-D2.1/D2.2/D2.3 auto-detection. */
  messageStore?: SignalMessageStore & RecallReplyMessageStore;
  personMemoryStore?: RecallSourceReaders['personMemoryStore'];
  personDeliveryReader?: RecallSourceReaders['personDeliveryReader'];
  cueSourceReader?: RecallSourceReaders['cueSourceReader'];
  readDocumentCandidate?: (
    anchor: string,
    userId: string,
  ) => ReturnType<NonNullable<RecallSourceReaders['readDocumentCandidate']>>;
  profileMemoryStore?: RecallSourceReaders['profileMemoryStore'];
  tasteSources?: RecallSourceReaders['tasteSources'];
  tasteSourceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  cueSourceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  eventSources?: RecallSourceReaders['eventSources'];
  /** Optional: pass threadStore to enable thread ownership validation on /api/recall/events. */
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
}

export { clearRecallMetricsCache } from '../domains/memory/RecallMetricsReader.js';

async function recallDiagnostics<T>(
  opts: NonNullable<RecallMetricsRoutesOptions['lifecycleProvider']>,
  request: FastifyRequest,
  reply: FastifyReply,
  command: MemoryRecallLifecycleRequest | MemoryRecallTrajectoryRequest,
  schema: ZodType<T>,
) {
  const sessionUserId = resolveSessionUserId(request);
  const userId = sessionUserId ?? resolveDirectLocalAuthorizationUserId(request);
  if (!userId) return reply.code(401).send({ error: 'Missing X-Cat-Cafe-User header' });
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
    const surface = command.operation.startsWith('recall.trajectories.') ? 'trajectories' : 'lifecycle';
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
  const { evidenceDb, metricsProvider } = opts;
  const computer = evidenceDb && new RecallMetricsComputer(evidenceDb);
  const metricsReader = !metricsProvider && evidenceDb ? new RecallMetricsReader(evidenceDb.name) : undefined;
  const trajectoryService = !opts.trajectoryProvider && evidenceDb ? new TrajectoryQueryService(evidenceDb) : undefined;
  const crossCatComputer = !metricsProvider && evidenceDb ? new CrossCatMetricsComputer(evidenceDb) : undefined;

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
      if (metricsReader) {
        return await withRecallMetricsSignal(request, reply, (signal) =>
          metricsReader.read({ days, catId, toolName }, signal, forceRefresh),
        );
      }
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
    if (!computer) return reply.code(503).send({ error: 'Recall anchors unavailable' });
    if (refresh) computer.refreshAnchorMetrics();

    if (threshold > 0) {
      return { anchors: computer.getDormantAnchors(threshold, limit) };
    }
    return { anchors: computer.getPopularAnchors(limit) };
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
      if (opts.refreshAnchors) await opts.refreshAnchors(userId);
      else if (computer) computer.refreshAnchorMetrics();
      else return reply.code(503).send({ error: 'Recall anchors unavailable' });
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
    if (crossCatComputer) return crossCatComputer.compute(days);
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

    if (opts.trajectoryProvider) {
      return recallDiagnostics(
        opts.trajectoryProvider,
        request,
        reply,
        { operation: 'recall.trajectories.list', input: { days, catId, invocationId, verified, limit } },
        memoryRecallTrajectoryListResult,
      );
    }
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });
    if (!trajectoryService) return reply.code(503).send({ error: 'Recall trajectories unavailable' });
    return { trajectories: trajectoryService.listRecent({ days, catId, invocationId, verified, limit }) };
  });

  app.post<{
    Querystring: { days?: string };
  }>('/api/recall/trajectories/verify-pending', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    if (opts.trajectoryProvider) {
      return recallDiagnostics(
        opts.trajectoryProvider,
        request,
        reply,
        { operation: 'recall.trajectories.verify_pending', input: { days } },
        memoryRecallTrajectoryVerifyPendingResult,
      );
    }
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    if (!trajectoryService || !evidenceDb) return reply.code(503).send({ error: 'Recall trajectories unavailable' });
    const unverified = trajectoryService.listRecent({ verified: false, days, limit: 100, oldestFirst: true });
    // AC-D2: Use ThreadAwareSignalSources when messageStore + taskStore are available;
    // fall back to SqliteSignalSources (v1 behavior) otherwise.
    const sources = opts.messageStore
      ? new ThreadAwareSignalSources(evidenceDb, opts.messageStore)
      : new SqliteSignalSources(evidenceDb);
    const detector = new OutputVerifiedDetector(sources);

    let verifiedCount = 0;
    for (const t of unverified) {
      const result = await detector.detect(t.invocationId, t.threadId);
      if (result.verified) {
        trajectoryService.markVerified(t.trajectoryId, result.signals);
        verifiedCount++;
      }
    }

    return { checked: unverified.length, verified: verifiedCount };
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

    if (opts.trajectoryProvider) {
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
    }

    if (!trajectoryService) return reply.code(503).send({ error: 'Recall trajectories unavailable' });
    const existing = trajectoryService.getById(trajectoryId);
    if (!existing) {
      return reply.status(404).send({ error: `Trajectory ${trajectoryId} not found` });
    }

    trajectoryService.markVerified(trajectoryId, signals);
    return { status: 'ok', trajectoryId, signals };
  });

  // F102 bugfix: RecallFeed history — query recall_events by threadId
  // so the UI can show recall history beyond the HISTORY_PAGE_SIZE message window.
  app.get<{
    Querystring: { threadId: string; limit?: string; replyBeforeTs?: string; replyBeforeId?: string };
  }>('/api/recall/events', async (request, reply) => {
    const sessionUserId = resolveSessionUserId(request);
    const userId = evidenceDb
      ? resolveHeaderUserId(request)
      : (sessionUserId ?? resolveDirectLocalAuthorizationUserId(request));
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
    if (!evidenceDb) {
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
    }

    const rows = evidenceDb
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

    const includeMatter = sessionUserId !== null;
    const cueInvocationIds = (
      evidenceDb
        .prepare(
          `SELECT invocation_id FROM memory_cue_events WHERE owner_user_id = ? AND thread_id = ?
       AND (? = 1 OR resolver_family != 'matter')
       GROUP BY invocation_id ORDER BY MAX(occurred_at) DESC LIMIT 100`,
        )
        .all(userId, threadId, includeMatter ? 1 : 0) as Array<{ invocation_id: string }>
    ).map((row) => row.invocation_id);
    const { readDocumentCandidate, recallThreadEvents, tasteSourceProvider, cueSourceProvider } = opts;
    const privateSourceProjection = recallThreadEvents
      ? createRecallThreadSourceProjection(recallThreadEvents, request, reply, opts.threadStore, {
          userId,
          threadId,
          threadOwner: thread.createdBy,
          limit,
        })
      : undefined;
    const browserAuthority = resolveSessionUserId(request) === userId ? 'session' : undefined;
    const ownerAuthProvenance = resolveDirectLocalAuthorizationUserId(request) === userId ? 'strict' : undefined;
    const sourceViews = await withRecallMetricsSignal(request, reply, (signal) =>
      readRecallSourceViews(
        evidenceDb,
        userId,
        threadId,
        rows,
        cueInvocationIds,
        {
          ...opts,
          readPersonDisplay:
            recallThreadEvents && (browserAuthority || ownerAuthProvenance)
              ? createRecallPeopleDisplayReader(recallThreadEvents.provider, {
                  userId,
                  browserAuthority,
                  ownerAuthProvenance,
                  signal,
                  assertCurrent: request.assertSessionCurrent,
                })
              : undefined,
          readCueDisplay: cueSourceProvider
            ? createCueSourceDisplayReader(cueSourceProvider, {
                userId,
                browserAuthority,
                ownerAuthProvenance,
                signal,
                assertCurrent: request.assertSessionCurrent,
              })
            : undefined,
          readTasteDisplay: tasteSourceProvider
            ? createTasteCueDisplayReader(tasteSourceProvider, {
                userId,
                browserAuthority,
                ownerAuthProvenance,
                signal,
                assertCurrent: request.assertSessionCurrent,
              })
            : undefined,
          readDocumentCandidate: readDocumentCandidate ? (anchor) => readDocumentCandidate(anchor, userId) : undefined,
        },
        includeMatter,
        privateSourceProjection,
      ),
    );
    const views = new Map(sourceViews.filter((view) => !view.cueId).map((view) => [view.anchor, view]));
    return {
      replies,
      replyCursor,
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

  // F263 Phase C: three-axis lifecycle snapshot
  app.get<{
    Querystring: { days?: string };
  }>('/api/recall/lifecycle/three-axis', async (request, reply) => {
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
    if (opts.lifecycleProvider) {
      return recallDiagnostics(
        opts.lifecycleProvider,
        request,
        reply,
        { operation: 'recall.lifecycle.three_axis', input: { days } },
        memoryRecallLifecycleThreeAxisResult,
      );
    }
    if (!evidenceDb) return reply.code(503).send({ error: 'Recall lifecycle unavailable' });
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const threadIds = await resolveUserThreadIds(userId, reply);
    if (threadIds === null) return; // 503 already sent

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
      const traceStore = new LifecycleTraceStore(evidenceDb);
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
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
    const target = request.query.target || undefined;
    if (opts.lifecycleProvider) {
      return recallDiagnostics(
        opts.lifecycleProvider,
        request,
        reply,
        { operation: 'recall.lifecycle.verification_events', input: { days, limit, targetAnchor: target } },
        memoryRecallLifecycleVerificationEventsResult,
      );
    }
    if (!evidenceDb) return reply.code(503).send({ error: 'Recall lifecycle unavailable' });
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const threadIds = await resolveUserThreadIds(userId, reply);
    if (threadIds === null) return;

    const now = Date.now();
    const from = now - days * 86400000;

    if (threadIds.length === 0) return { events: [], days, from, to: now };

    try {
      const traceStore = new LifecycleTraceStore(evidenceDb);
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
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '30', 10) || 30), 90);
    const limit = Math.min(Math.max(1, parseInt(request.query.limit ?? '50', 10) || 50), 500);
    const { kind, sourceFamily } = request.query;
    const category = request.query.category || undefined;
    if (opts.lifecycleProvider) {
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
    }
    if (!evidenceDb) return reply.code(503).send({ error: 'Recall lifecycle unavailable' });
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

    const threadIds = await resolveUserThreadIds(userId, reply);
    if (threadIds === null) return;

    const now = Date.now();
    const from = now - days * 86400000;

    if (threadIds.length === 0) return { traces: [], days, from, to: now };

    try {
      const traceStore = new LifecycleTraceStore(evidenceDb);
      const traces = traceStore.query({
        kind: kind as 'harmful_consumption' | 'unmet_demand' | 'verification' | 'attention_cost' | undefined,
        category,
        sourceFamily: sourceFamily as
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
    const days = Math.min(Math.max(1, parseInt(request.query.days ?? '7', 10) || 7), 90);
    if (opts.lifecycleProvider) {
      return recallDiagnostics(
        opts.lifecycleProvider,
        request,
        reply,
        { operation: 'recall.ledger', input: { days } },
        memoryRecallLedgerResult,
      );
    }
    if (!evidenceDb) return reply.code(503).send({ error: 'Recall lifecycle unavailable' });
    const userId = resolveHeaderUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });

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
    const rows = evidenceDb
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
