/** F321 S2a: owner-facing read projections. Admin/writer endpoints retain their authority. */

import { randomUUID } from 'node:crypto';
import { cueRecallPageResponseSchema } from '@clowder-ai/plugin-memory-contract/cue';
import { eventBrakeSourceResultSchema } from '@clowder-ai/plugin-memory-contract/event';
import { memoryMaintenanceResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type Database from 'better-sqlite3';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { CollectionReadModel } from '../domains/memory/CollectionReadModel.js';
import type { IEvidenceStore, IMarkerQueue } from '../domains/memory/interfaces.js';
import type { LibraryCatalog } from '../domains/memory/LibraryCatalog.js';
import { callMemoryOwner, type MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../utils/request-identity.js';
import { defaultMemoryLibraryTarget } from './memory-library-default.js';
import { memoryLibraryFeed, visibleMemoryCollections } from './memory-library-read.js';
import type { RecallEventReader } from './memory-recall-events.js';
import { type RecallPageSourceReaders, readMemoryRecallPage } from './memory-recall-page.js';
import { type RecallTimelineReader, recallPageCursors, recallPageQuery } from './memory-recall-query.js';
import { type RecallStatsReader, readMemoryRecallStats } from './memory-recall-stats.js';
import { registerMemorySearchRoutes } from './memory-search.js';
import type { MemorySearchSources } from './memory-search-types.js';
import { withRecallMetricsSignal } from './recall-metrics-request.js';

export interface MemoryPageReadOptions {
  readLibrary?: ReturnType<typeof import('./memory/library-read-provider.js').libraryReadProvider>;
  ownerUserId: string;
  catalog?: Pick<LibraryCatalog, 'list'>;
  stores?: ReadonlyMap<string, IEvidenceStore>;
  evidenceDb?: Database.Database;
  markerQueue?: Pick<IMarkerQueue, 'list'>;
  docsRoot?: string;
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  recallProvider?: Pick<MemoryPluginHost, 'attempt'>;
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
  const ownerScope = (request: FastifyRequest, reply: FastifyReply) => ({
    userId: opts.ownerUserId,
    catId: 'user',
    threadId: 'default',
    invocationId: randomUUID(),
    assertCurrent: async () => {
      if (request.raw.aborted || reply.raw.destroyed) throw new Error('Memory request cancelled');
      request.assertSessionCurrent?.();
    },
  });

  registerMemorySearchRoutes(app, {
    ownerUserId: opts.ownerUserId,
    catalog: opts.catalog,
    stores: opts.stores,
    ...opts.searchSources,
  });

  const cursors = recallPageCursors();
  const recallProvider = opts.recallProvider;
  app.get('/api/memory/recall', async (request, reply) => {
    const parsed = recallPageQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid recall query' });
    const cursor = cursors.decode(opts.ownerUserId, parsed.data);
    if (cursor === 'invalid') return reply.code(400).send({ error: 'Invalid recall cursor' });
    try {
      if (recallProvider) {
        const { cursor: _encoded, ...filters } = parsed.data;
        const privateOwnerAccess =
          resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true }) === opts.ownerUserId;
        const result = await withRecallMetricsSignal(request, reply, (signal) =>
          callMemoryOwner(
            recallProvider,
            { operation: 'cue.recall_page', input: { ...filters, ...(cursor ? { cursor } : {}) } },
            cueRecallPageResponseSchema,
            opts.ownerUserId,
            {
              privateOwnerAccess,
              ownerAuthProvenance: privateOwnerAccess ? 'strict' : 'compatibility_fallback',
              browserAuthority: 'session',
              publicReply: true,
              signal,
              assertCurrent: request.assertSessionCurrent,
            },
          ),
        );
        request.assertSessionCurrent?.();
        if ('status' in result) return reply.code(result.status).send({ error: result.error });
        const { next, ...page } = result;
        return { ...page, nextCursor: next ? cursors.encode(next, opts.ownerUserId, parsed.data) : null };
      }
      if (!opts.evidenceDb || !opts.recallSources?.threadStore)
        return reply.code(503).send({ error: 'Recall reader unavailable' });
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
    if (opts.readLibrary) return opts.readLibrary({ operation: 'library.page_overview', input: {} }, request, reply);
    // Reuse the sensitive-read principal. A remote default-user session cannot grant private titles.
    const { catalog, stores } = opts;
    if (!catalog || !stores) return reply.code(503).send({ error: 'Library reader unavailable' });
    const visible = visibleMemoryCollections(catalog.list(), resolveDirectLocalAuthorizationUserId(request));
    const collections = visible.map((manifest) => {
      const base = {
        id: manifest.id,
        name: manifest.displayName,
        kind: manifest.kind,
        visibility: manifest.sensitivity,
        status: manifest.status ?? 'active',
      };
      try {
        const store = stores.get(manifest.id) as (IEvidenceStore & { getDb?: () => Database.Database }) | undefined;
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
    if (opts.readLibrary) return opts.readLibrary({ operation: 'library.feed', input: {} }, request, reply);
    if (!opts.catalog || !opts.markerQueue) return reply.code(503).send({ error: 'Library reader unavailable' });
    const visible = visibleMemoryCollections(opts.catalog.list(), resolveDirectLocalAuthorizationUserId(request));
    return memoryLibraryFeed(await opts.markerQueue.list(), visible);
  });

  app.get<{ Params: { eventId: string } }>('/api/memory/brakes/:eventId/source', async (request, reply) => {
    const outcome = await opts.provider?.attempt(
      { operation: 'event.brake_source', input: request.params },
      ownerScope(request, reply),
    );
    const result = outcome?.status === 'returned' && eventBrakeSourceResultSchema.safeParse(outcome.value);
    return result && result.success ? result.data : reply.code(503).send({ error: 'Source reader unavailable' });
  });

  app.get('/api/memory/maintenance', async (request, reply) => {
    const outcome = await opts.provider?.attempt(
      { operation: 'f163.maintenance', input: {} },
      ownerScope(request, reply),
    );
    const result = outcome?.status === 'returned' && memoryMaintenanceResultSchema.safeParse(outcome.value);
    if (!result || !result.success) return reply.code(503).send({ error: 'Maintenance report unavailable' });
    if ('status' in result.data) return reply.code(result.data.status).send({ error: result.data.error });
    return result.data;
  });
};
