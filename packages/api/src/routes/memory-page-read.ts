/** F321 S2a: owner-facing read projections. Admin/writer endpoints retain their authority. */
import { cueRecallPageResponseSchema, cueRecallPageStatsResponseSchema } from '@clowder-ai/plugin-memory-contract/cue';
import { eventBrakeSourceResultSchema } from '@clowder-ai/plugin-memory-contract/event';
import { memoryMaintenanceResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type Database from 'better-sqlite3';
import type { FastifyPluginAsync } from 'fastify';
import { CollectionReadModel } from '../domains/memory/CollectionReadModel.js';
import { generateHealthReport } from '../domains/memory/f163-health-report.js';
import { computeLibraryHealth } from '../domains/memory/f188-library-health.js';
import type { IEvidenceStore, IMarkerQueue } from '../domains/memory/interfaces.js';
import type { LibraryCatalog } from '../domains/memory/LibraryCatalog.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../utils/request-identity.js';
import type { createLibraryReadProxy } from './memory/library-read-proxy.js';
import { type BrakeSourceReaders, readBrakeSource } from './memory-brake-source.js';
import { defaultMemoryLibraryTarget } from './memory-library-default.js';
import { memoryLibraryFeed, visibleMemoryCollections } from './memory-library-read.js';
import type { RecallEventReader } from './memory-recall-events.js';
import { type RecallPageSourceReaders, readMemoryRecallPage } from './memory-recall-page.js';
import { type RecallTimelineReader, recallPageCursors, recallPageQuery } from './memory-recall-query.js';
import { type RecallStatsReader, readMemoryRecallStats } from './memory-recall-stats.js';
import { registerMemorySearchRoutes } from './memory-search.js';
import type { MemorySearchSources } from './memory-search-types.js';

export interface MemoryPageReadOptions {
  readLibraryThroughPlugin?: ReturnType<typeof createLibraryReadProxy>;
  recallPageProvider?: Pick<MemoryPluginHost, 'attempt'>;
  maintenanceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  ownerUserId: string;
  catalog: Pick<LibraryCatalog, 'list'>;
  stores: ReadonlyMap<string, IEvidenceStore>;
  evidenceDb: Database.Database;
  markerQueue: Pick<IMarkerQueue, 'list'>;
  repoRoot?: string;
  docsRoot?: string;
  brakeSources?: BrakeSourceReaders;
  brakeProvider?: Pick<MemoryPluginHost, 'attempt'>;
  recallSources?: RecallPageSourceReaders;
  canReadEmbeddedRecall?: () => boolean;
  readRecallStats?: RecallStatsReader;
  readRecallTimeline?: RecallTimelineReader;
  readRecallEvent?: RecallEventReader;
  searchSources?: MemorySearchSources;
}

export const memoryPageReadRoutes: FastifyPluginAsync<MemoryPageReadOptions> = async (app, opts) => {
  app.addHook('preHandler', async (request, reply) => {
    const user = resolveSessionUserId(request);
    if (!user) return reply.code(401).send({ error: 'Session required' });
    if (user !== opts.ownerUserId) return reply.code(403).send({ error: 'Owner required' });
  });

  registerMemorySearchRoutes(app, {
    ownerUserId: opts.ownerUserId,
    catalog: opts.catalog,
    stores: opts.stores,
    ...opts.searchSources,
  });

  const cursors = recallPageCursors();
  app.get('/api/memory/recall', async (request, reply) => {
    const parsed = recallPageQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid recall query' });
    if (!opts.recallSources?.threadStore) return reply.code(503).send({ error: 'Recall reader unavailable' });
    const cursor = cursors.decode(opts.ownerUserId, parsed.data);
    if (cursor === 'invalid') return reply.code(400).send({ error: 'Invalid recall cursor' });
    try {
      if (opts.recallPageProvider) {
        const { cursor: _signedCursor, ...query } = parsed.data;
        const outcome = await opts.recallPageProvider.attempt(
          { operation: 'cue.recall_page', input: { ...query, ...(cursor ? { cursor } : {}) } },
          {
            catId: 'user',
            userId: opts.ownerUserId,
            threadId: parsed.data.threadId ?? 'default',
            invocationId: request.id,
            memoryRecallPage: { threadId: parsed.data.threadId },
            assertCurrent: async () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Recall request closed');
            },
          },
        );
        const result = cueRecallPageResponseSchema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
        if (!result.success) return reply.code(503).send({ error: 'Recall reader unavailable' });
        if ('status' in result.data) return reply.code(result.data.status).send({ error: result.data.error });
        const { next, ...page } = result.data;
        return { ...page, nextCursor: next ? cursors.encode(next, opts.ownerUserId, parsed.data) : null };
      }
      const recall = opts.canReadEmbeddedRecall?.()
        ? { sources: { ...opts.recallSources, readDocumentCandidate: undefined, readInvocationCues: undefined } }
        : { sources: opts.recallSources, timeline: opts.readRecallTimeline, event: opts.readRecallEvent };
      const { next, ...page } = await readMemoryRecallPage(
        opts.evidenceDb,
        opts.ownerUserId,
        recall.sources,
        parsed.data,
        cursor,
        recall.timeline,
        recall.event,
      );
      return { ...page, nextCursor: next ? cursors.encode(next, opts.ownerUserId, parsed.data) : null };
    } catch {
      return reply.code(503).send({ error: 'Recall reader unavailable' });
    }
  });

  app.get('/api/memory/recall/stats', async (request, reply) => {
    const parsed = recallPageQuery.pick({ days: true }).safeParse(request.query);
    if (!parsed.success || parsed.data.days === '0') return reply.code(400).send({ error: 'Invalid recall window' });
    if (!opts.recallSources?.threadStore) return reply.code(503).send({ error: 'Recall reader unavailable' });
    try {
      if (opts.recallPageProvider) {
        const outcome = await opts.recallPageProvider.attempt(
          { operation: 'cue.recall_page_stats', input: { days: parsed.data.days } },
          {
            catId: 'user',
            userId: opts.ownerUserId,
            threadId: 'default',
            invocationId: request.id,
            memoryRecallPage: {},
            assertCurrent: async () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Recall stats request closed');
            },
          },
        );
        const result = cueRecallPageStatsResponseSchema.safeParse(
          outcome.status === 'failed' ? undefined : outcome.value,
        );
        if (!result.success) return reply.code(503).send({ error: 'Recall reader unavailable' });
        if ('status' in result.data) return reply.code(result.data.status).send({ error: result.data.error });
        return result.data;
      }
      return await readMemoryRecallStats(
        opts.evidenceDb,
        opts.ownerUserId,
        opts.recallSources.threadStore,
        Number(parsed.data.days),
        opts.canReadEmbeddedRecall?.() ? undefined : opts.readRecallStats,
      );
    } catch {
      return reply.code(503).send({ error: 'Recall reader unavailable' });
    }
  });

  app.get('/api/memory/catalog', async (request, reply) => {
    if (opts.readLibraryThroughPlugin)
      return opts.readLibraryThroughPlugin({ operation: 'library.page_overview', input: {} }, request, reply);
    // Reuse the sensitive-read principal. A remote default-user session cannot grant private titles.
    const visible = visibleMemoryCollections(opts.catalog.list(), resolveDirectLocalAuthorizationUserId(request));
    const collections = visible.map((manifest) => {
      const base = {
        id: manifest.id,
        name: manifest.displayName,
        kind: manifest.kind,
        visibility: manifest.sensitivity,
        status: manifest.status ?? 'active',
      };
      try {
        const store = opts.stores.get(manifest.id) as
          | (IEvidenceStore & { getDb?: () => Database.Database })
          | undefined;
        const db = store?.getDb?.();
        if (!db) return { ...base, readStatus: 'unavailable', docCount: null, lastDocumentUpdatedAt: null };
        const overview = CollectionReadModel.computeOverview(
          manifest.id,
          manifest.displayName,
          manifest.sensitivity,
          db,
        );
        const updated = db.prepare('SELECT max(updated_at) AS t FROM evidence_docs').get() as { t: string | null };
        return { ...base, readStatus: 'ready', docCount: overview.docCount, lastDocumentUpdatedAt: updated.t };
      } catch {
        return { ...base, readStatus: 'unavailable', docCount: null, lastDocumentUpdatedAt: null };
      }
    });
    return { collections, defaultTargetCollectionId: defaultMemoryLibraryTarget(collections, visible, opts.docsRoot) };
  });

  app.get('/api/memory/library-feed', async (request, reply) => {
    if (opts.readLibraryThroughPlugin)
      return opts.readLibraryThroughPlugin({ operation: 'library.feed', input: {} }, request, reply);
    const visible = visibleMemoryCollections(opts.catalog.list(), resolveDirectLocalAuthorizationUserId(request));
    return memoryLibraryFeed(await opts.markerQueue.list(), visible);
  });

  app.get<{ Params: { eventId: string } }>('/api/memory/brakes/:eventId/source', async (request, reply) => {
    const { eventId } = request.params;
    if (opts.brakeProvider) {
      const outcome = await opts.brakeProvider.attempt(
        { operation: 'event.brake_source', input: { eventId } },
        {
          catId: 'user',
          userId: opts.ownerUserId,
          threadId: 'default',
          invocationId: request.id,
          memoryBrakeSourceEventId: eventId,
          assertCurrent: async () => {
            if (request.raw.aborted || reply.raw.destroyed) throw new Error('Brake source request closed');
          },
        },
      );
      const result = eventBrakeSourceResultSchema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
      return result.success ? result.data : reply.code(503).send({ error: 'Source reader unavailable' });
    }
    if (!opts.brakeSources) return reply.code(503).send({ error: 'Source reader unavailable' });
    return readBrakeSource(eventId, opts.ownerUserId, opts.brakeSources);
  });

  app.get('/api/memory/maintenance', async (request, reply) => {
    if (opts.maintenanceProvider) {
      const outcome = await opts.maintenanceProvider.attempt(
        { operation: 'f163.maintenance', input: {} },
        {
          catId: 'user',
          userId: opts.ownerUserId,
          threadId: 'default',
          invocationId: request.id,
          assertCurrent: async () => {
            if (request.raw.aborted || reply.raw.destroyed) throw new Error('Maintenance request closed');
          },
        },
      );
      const result = memoryMaintenanceResultSchema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
      if (!result.success) return reply.code(503).send({ error: 'Maintenance reader unavailable' });
      if ('status' in result.data) return reply.code(result.data.status).send({ error: result.data.error });
      return result.data;
    }
    const report = generateHealthReport(opts.evidenceDb);
    const health = computeLibraryHealth(opts.evidenceDb, {
      repoRoot: opts.repoRoot,
      docsRoot: opts.docsRoot,
      markers: [],
    });
    const checks = [
      {
        key: 'constitutional',
        label: '核心规则播种',
        count: report.totalDocs > 0 && !report.byAuthority.constitutional ? 1 : 0,
      },
      { key: 'contradictions', label: '待核对的矛盾', count: report.contradictions.unresolved },
      { key: 'overdue', label: '审核已逾期的文档', count: report.staleReview.overdue },
      { key: 'unverified', label: '没有验证记录的文档', count: report.unverified },
      { key: 'stale', label: '源文件已不在的文档', count: health.staleAnchors.count },
      { key: 'orphan', label: '指向不存在文档的关系', count: health.orphanEdges.count },
    ];
    // Count check categories, not documents+edges. Pending candidates have their own section.
    return {
      checks,
      pendingChecks: checks.filter((c) => c.count > 0).length,
      passedChecks: checks.filter((c) => c.count === 0).length,
      generatedAt: report.generatedAt,
    };
  });
};
