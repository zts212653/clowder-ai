import type { ExpansionFunnelMeta, ExpansionHintTargetRef } from '@cat-cafe/shared';
import type { MemoryIndexStatusResult } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  type CatalogCollectionSnapshot,
  type ConfigWarning,
  computeFunctionalStatus,
  evaluateConfigWarnings,
  type FunctionalStatus,
} from '../domains/memory/evidence-status-signals.js';
import {
  blockedExpansionHealth,
  failedExpansionHealth,
  successfulExpansionHealth,
} from '../domains/memory/expansion-health.js';
import { F163ExperimentLogger } from '../domains/memory/f163-experiment-logger.js';
import {
  applySalienceRerank,
  computeVariantId,
  freezeFlags,
  getOrAssignCohort,
  rankToMatchRank,
  type SalienceTaskContext,
} from '../domains/memory/f163-types.js';
import type {
  EvidenceItem,
  IEmbeddingService,
  IEvidenceStore,
  IIndexBuilder,
  IKnowledgeResolver,
  SearchExecutionMeta,
  SearchOptions,
} from '../domains/memory/interfaces.js';
import { KnowledgeResolver } from '../domains/memory/KnowledgeResolver.js';
import type { LibraryCatalog } from '../domains/memory/LibraryCatalog.js';
import type { MessageSearchService } from '../domains/memory/MessageSearchService.js';
import type { PublishedDocumentIndex, PublishedIndexStatus } from '../domains/memory/PublishedDocumentIndex.js';
import type { RebuildJobTracker } from '../domains/memory/RebuildJobTracker.js';
import { relevanceEvidence } from '../domains/memory/relevance-evidence.js';
import {
  type VectorGenerationTables,
  validateVectorGenerationTables,
  vectorGenerationTables,
} from '../domains/memory/vector-generation-tables.js';
import {
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';
import { buildThreadCrossPostSuggestion, extractThreadIdFromEvidenceResult } from './cross-thread-affordance.js';
import {
  type BoostSource,
  type EvidenceResult,
  mapKindToSourceType,
  sanitizeEvidenceDrillDown,
} from './evidence-helpers.js';
import { boundTopkSearchResponse } from './evidence-topk-budget.js';
import { registerMessageNavigationSourceRoute } from './message-navigation-source-route.js';
import { executeMessageSearch, messageSearchQuerySchema, toMessageSearchInput } from './message-search-handler.js';
import { registerPublishedEvidenceSource } from './published-evidence-source.js';

/** Accepted query parameters — Phase D: scope/mode/depth added */
const searchSchema = z.object({
  q: z.string().min(1).max(2_000),
  resultUnit: z.enum(['document', 'message']).optional(),
  messageSort: z.enum(['time', 'relevance']).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
  scope: z.enum(['docs', 'memory', 'threads', 'sessions', 'all']).optional(),
  mode: z.enum(['lexical', 'semantic', 'hybrid']).optional(),
  depth: z.enum(['summary', 'raw']).optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  contextWindow: z.coerce.number().int().min(1).max(5).optional(),
  threadId: z.string().optional(),
  dimension: z.enum(['project', 'global', 'library', 'collection', 'all']).optional(),
  collections: z.string().optional(),
  explain: z.enum(['true', '1']).optional(),
  activeFeatureIds: z.string().optional(),
  truthSourceRef: z.string().optional(),
  recentArtifactRefs: z.string().optional(),
  currentThreadId: z.string().optional(),
  /** F200 HW-1: search intent — topk (default) or coverage (exhaustive multi-scope) */
  intent: z.enum(['topk', 'coverage']).optional(),
  /** F263: explicit continuation offset for a budget-truncated coverage response. */
  coverage_offset: z.coerce.number().int().min(0).max(49).optional(),
  /** F256 Phase B: opt-out of expansion hints in topk results (default: true) */
  include_expansion: z.enum(['true', 'false', '1', '0']).optional(),
});

function publishedIndexDegradeReason(projection?: PublishedIndexStatus): string | undefined {
  return projection && projection.state !== 'up_to_date' ? `published_index_${projection.state}` : undefined;
}

export type {
  EvidenceFreshness,
  EvidenceMatchRank,
  EvidenceReimportTrigger,
  EvidenceSourceType,
} from './evidence-helpers.js';

import type { EvidenceFreshness, EvidenceReimportTrigger } from './evidence-helpers.js';

export interface EvidenceSearchResponse {
  results: EvidenceResult[];
  sourceProjection?: PublishedIndexStatus;
  degraded: boolean;
  degradeReason?: string;
  /** Actual retrieval mode after resolver/store degradation handling. */
  effectiveMode?: 'lexical' | 'semantic' | 'hybrid';
  freshness?: EvidenceFreshness;
  reimportTrigger?: EvidenceReimportTrigger;
  /** F163: deterministic variant ID from frozen flag snapshot */
  variantId: string;
  /** F163: anchors of always_on docs injected into system prompt (not search results) */
  injectionSources?: string[];
  collectionGroups?: Array<{
    collectionId: string;
    sensitivity: string;
    status: string;
    itemCount: number;
    durationMs: number;
  }>;
  deprecationWarnings?: string[];
  /** F263 R11: proof that an exact thread filter was enforced at the response boundary. */
  filterExecution?: {
    requestedThreadId: string;
    executedThreadId: string;
    outcome: 'matched' | 'authoritative_empty' | 'degraded_empty';
  };
  /** F256 Phase B: expansion hints — related directions surfaced from topk results */
  expansionHints?: Array<{
    anchor: string;
    title: string;
    kind: string;
    sourcePath?: string;
    targetRef: ExpansionHintTargetRef;
    provenance: { source: string; via: string; edgeStrength: string };
  }>;
  /** F256 Wave 1b: versioned expansion health funnel for the natural top-k cohort. */
  expansionMeta?: ExpansionFunnelMeta;
  response?: {
    budgetChars: number;
    serializedChars: number;
    truncated: boolean;
    omittedEntityMatches: number;
    omittedPassages: number;
    omittedExpansionHints: number;
    detailContinuation: 'unavailable';
  };
}

export interface EvidenceRoutesOptions {
  publishedDocuments?: PublishedDocumentIndex;
  publishedOwnerUserId?: string;
  sourceProvider?: Pick<MemoryPluginHost, 'attempt'>;
  messageSearchService?: MessageSearchService;
  messageSearchReader?: import('./message-search-handler.js').MessageSearchReader;
  docsRoot?: string;
  /** F256 Phase C: repo root for L0 convention graph adapter (reads compiler file) */
  repoRoot?: string;
  evidenceStore: IEvidenceStore;
  readIndexStatus?: () => Promise<MemoryIndexStatusResult | undefined>;
  isProjectIndexAvailable?: () => boolean;
  hasPluginProjectIndex?: () => boolean;
  embeddingService?: Pick<IEmbeddingService, 'isReady'>;
  getEmbeddingService?: () => Pick<IEmbeddingService, 'isReady'> | undefined;
  getEmbeddingGenerationStatus?: () => { desired: string; effective?: string; building: boolean };
  indexBuilder?: IIndexBuilder;
  knowledgeResolver?: IKnowledgeResolver;
  rebuildJobTracker?: RebuildJobTracker;
  /**
   * F188 Phase K (AC-K2): library catalog snapshot for `docs_root_suspicious`
   * detection. Optional — when absent, the docs-root detector is skipped
   * (worktree / no-catalog scenarios remain functional).
   */
  catalog?: Pick<LibraryCatalog, 'list' | 'getRoutable'>;
}

// Embedders with a local-only store can still register this route without a plugin runtime.
export function readEmbeddedIndexStatus(evidenceStore: IEvidenceStore): MemoryIndexStatusResult | undefined {
  const db = (evidenceStore as { getDb?: () => unknown }).getDb?.() as
    | { prepare: (sql: string) => { get: () => Record<string, unknown> } }
    | undefined;
  if (!db) return undefined;

  const bound = evidenceStore as { getVectorGenerationTables?: () => VectorGenerationTables };
  const tables = validateVectorGenerationTables(bound.getVectorGenerationTables?.() ?? vectorGenerationTables());
  let generationQuarantined = false;
  try {
    generationQuarantined =
      db.prepare(`SELECT value FROM ${tables.metadata} WHERE key='vector_invalidation_quarantined'`).get()?.value ===
      '1';
  } catch {
    /* A pre-vector database has no quarantine fact. */
  }
  const docCount = (db.prepare('SELECT count(*) AS c FROM evidence_docs').get() as { c: number }).c;
  const threadCount = (
    db.prepare("SELECT count(*) AS c FROM evidence_docs WHERE kind = 'thread'").get() as { c: number }
  ).c;
  const edgeCount = (db.prepare('SELECT count(*) AS c FROM edges').get() as { c: number }).c;
  // Document freshness is not an indexing clock. Current IndexBuilder does not write a rebuild stamp.
  const lastDocumentUpdated = (
    db.prepare('SELECT max(updated_at) AS t FROM evidence_docs').get() as {
      t: string | null;
    }
  ).t;
  // Preserve the legacy field for existing consumers, including manually stamped databases.
  let lastUpdated: string | null = null;
  try {
    const stampRow = db.prepare(`SELECT value FROM ${tables.metadata} WHERE key = 'last_rebuild_at'`).get() as
      | { value: string }
      | undefined;
    lastUpdated = stampRow?.value ?? null;
  } catch {
    /* embedding_meta may not exist in very old schemas */
  }
  if (!lastUpdated) {
    lastUpdated = lastDocumentUpdated;
  }

  // Passages count (may not exist in older schemas)
  let passageCount = 0;
  try {
    passageCount = (db.prepare('SELECT count(*) AS c FROM evidence_passages').get() as { c: number }).c;
  } catch {
    /* table may not exist */
  }

  const passageVectors = readPersistedVectorCount(
    db,
    `SELECT count(*) AS c FROM ${tables.passages}`,
    `SELECT count(*) AS c FROM ${tables.passages}_rowids`,
  );

  // Embedding model from embedding_meta (VectorStore.initMeta writes embedding_model_id)
  let embeddingModel: string | null = null;
  try {
    const row = db.prepare(`SELECT value FROM ${tables.metadata} WHERE key = 'embedding_model_id'`).get() as
      | { value: string }
      | undefined;
    embeddingModel = row?.value ?? null;
  } catch {
    /* table may not exist */
  }

  const vectorsCount = readPersistedVectorCount(
    db,
    `SELECT count(*) AS c FROM ${tables.documents}`,
    `SELECT count(*) AS c FROM ${tables.documents}_rowids`,
  ).count;
  return {
    docs_count: docCount,
    threads_count: threadCount,
    passages_count: passageCount,
    edges_count: edgeCount,
    vectors_count: vectorsCount,
    passage_vectors_count: passageVectors.count,
    passageVectorsReadable: passageVectors.virtualTableReadable,
    generationQuarantined,
    last_rebuild_at: lastUpdated,
    last_document_updated_at: lastDocumentUpdated,
    embedding_model: embeddingModel,
  };
}

interface VectorCountDb {
  prepare: (sql: string) => { get: () => Record<string, unknown> };
}

function readPersistedVectorCount(
  db: VectorCountDb,
  virtualTableSql: string,
  backingRowidsSql: string,
): { count: number; virtualTableReadable: boolean } {
  try {
    const row = db.prepare(virtualTableSql).get() as { c: number };
    return { count: row.c, virtualTableReadable: true };
  } catch {
    // sqlite-vec virtual tables cannot be queried until the extension is
    // loaded, but their shadow rowid tables remain ordinary SQLite tables.
    // Count those persisted rows so status never turns "unavailable" into
    // the much scarier and incorrect "the vector index is empty".
    try {
      const row = db.prepare(backingRowidsSql).get() as { c: number };
      return { count: row.c, virtualTableReadable: false };
    } catch {
      return { count: 0, virtualTableReadable: false };
    }
  }
}

export const evidenceRoutes: FastifyPluginAsync<EvidenceRoutesOptions> = async (app, opts) => {
  registerMessageNavigationSourceRoute(app, opts.messageSearchService, opts.sourceProvider);
  registerPublishedEvidenceSource(app, opts.publishedDocuments, opts.publishedOwnerUserId, opts.sourceProvider);
  app.get('/api/evidence/search', async (request, reply) => {
    const parseResult = searchSchema.safeParse(request.query);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid query parameters', details: parseResult.error.issues };
    }

    if (parseResult.data.resultUnit === 'message') {
      const messageQuery = messageSearchQuerySchema.safeParse(request.query);
      if (!messageQuery.success)
        return reply
          .status(400)
          .send({ error: 'Invalid message search parameters', details: messageQuery.error.issues });
      const userId = resolveDirectLocalAuthorizationUserId(request);
      if (!userId) return reply.status(401).send({ error: 'Message search identity required' });
      return executeMessageSearch(
        opts.messageSearchReader ?? opts.messageSearchService,
        toMessageSearchInput(messageQuery.data),
        { userId, viewer: { type: 'user' } },
        reply,
      );
    }

    const {
      q,
      limit,
      scope,
      mode,
      depth,
      dateFrom,
      dateTo,
      contextWindow,
      threadId,
      dimension,
      collections: rawCollections,
      explain: rawExplain,
      activeFeatureIds: rawFeatureIds,
      truthSourceRef,
      recentArtifactRefs: rawArtifactRefs,
      currentThreadId,
      intent,
      coverage_offset: coverageOffset,
      include_expansion: rawIncludeExpansion,
    } = parseResult.data;

    // F256 Phase C: Lazy-init L0 convention graph adapter (shared by coverage + topk).
    // Created once per request if needed; reads the L0 compiler file from repo root.
    let _l0Adapter: import('../domains/memory/L0ConventionGraphAdapter.js').L0ConventionGraphAdapter | undefined;
    async function getL0Adapter() {
      if (_l0Adapter !== undefined) return _l0Adapter;
      try {
        const { L0ConventionGraphAdapter } = await import('../domains/memory/L0ConventionGraphAdapter.js');
        _l0Adapter = new L0ConventionGraphAdapter(opts.repoRoot ?? process.cwd());
        return _l0Adapter;
      } catch {
        return null;
      }
    }

    // F200 HW-1: intent=coverage → CoverageSearchService bypass (separate pipeline)
    if (intent === 'coverage') {
      if (scope && !['docs', 'threads', 'all'].includes(scope)) {
        reply.status(400);
        return { error: `Unsupported coverage scope: ${scope}. Use docs, threads, or all.` };
      }
      if (opts.evidenceStore.initialDocumentIndexPending && scope !== 'threads') {
        return reply.code(503).send({ error: 'memory_unavailable', reason: 'document_index_initializing' });
      }
      const indexAvailable = scope === 'threads' || opts.isProjectIndexAvailable?.() !== false;
      const coverageAbort = new AbortController();
      const abortOnDisconnect = () => {
        coverageAbort.abort(new DOMException('Coverage HTTP client disconnected', 'AbortError'));
      };
      request.raw.once('aborted', abortOnDisconnect);
      reply.raw.once('close', abortOnDisconnect);
      try {
        const { CoverageSearchService } = await import('../domains/memory/CoverageSearchService.js');
        const l0Adapter = await getL0Adapter();
        const coverageService = new CoverageSearchService(opts.evidenceStore, l0Adapter, {
          signal: coverageAbort.signal,
          getDocumentProjectionDegradeReason: () =>
            !indexAvailable || opts.isProjectIndexAvailable?.() === false
              ? 'project_index_unavailable'
              : publishedIndexDegradeReason(opts.publishedDocuments?.getStatus(opts.hasPluginProjectIndex?.())),
          onCoverageStageEvent: (event) => {
            request.log.info(
              { serviceArea: 'evidence-coverage', coverageStage: event },
              'Coverage search stage completed',
            );
          },
          onCoverageEvent: (event) => {
            request.log.info(
              {
                serviceArea: 'evidence-coverage',
                coverageId: event.coverageId,
                totalHits: event.totalHits,
                directHits: event.directHits,
                indirectHits: event.indirectHits,
                conventionGraphUsed: event.conventionGraphUsed,
              },
              'Coverage search completed',
            );
          },
        });
        const coverageResult = await coverageService.search(q, {
          scope: scope as 'docs' | 'threads' | 'all' | undefined,
          mode,
          limit,
          offset: coverageOffset,
        });
        return coverageResult;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        reply.status(500);
        return { error: 'Coverage search failed', details: message };
      } finally {
        request.raw.removeListener('aborted', abortOnDisconnect);
        reply.raw.removeListener('close', abortOnDisconnect);
      }
    }

    const searchAbort = new AbortController();
    const searchDeadlineAt = Date.now() + 15_000;
    const searchTimeout = setTimeout(
      () => searchAbort.abort(new DOMException('Evidence search deadline exceeded', 'TimeoutError')),
      15_000,
    );
    const abortTopk = () => {
      if (!reply.raw.writableEnded)
        searchAbort.abort(new DOMException('Evidence HTTP client disconnected', 'AbortError'));
    };
    request.raw.once('aborted', abortTopk);
    reply.raw.once('close', abortTopk);
    const effectiveLimit = limit ?? 5;
    // F163: freeze flags once per request, compute variant ID
    const f163Flags = freezeFlags();
    const rawVariantId = computeVariantId(f163Flags);
    const anyF163Active = Object.values(f163Flags).some((v) => v !== 'off');
    // P1-4: cohort sticky routing — same thread keeps same variant across flag changes
    const db = (opts.evidenceStore as { getDb?: () => import('better-sqlite3').Database }).getDb?.();
    const variantId = db && threadId ? getOrAssignCohort(db, threadId, rawVariantId) : rawVariantId;
    const boostSource: BoostSource[] = anyF163Active
      ? f163Flags.authorityBoost !== 'off'
        ? ['authority_boost']
        : ['legacy']
      : ['legacy'];
    try {
      const parsedCollections = rawCollections
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const requestUserId = resolveDirectLocalAuthorizationUserId(request);
      const requestedCollectionIds = new Set(parsedCollections ?? []);
      const searchesProject =
        dimension !== 'global' && (dimension !== 'collection' || requestedCollectionIds.has('project:cat-cafe'));
      const indexAvailable = !searchesProject || opts.isProjectIndexAvailable?.() !== false;
      const authorizedCollections = opts.catalog
        ?.list()
        .filter(
          (manifest) =>
            requestedCollectionIds.has(manifest.id) &&
            (manifest.sensitivity === 'private' || manifest.sensitivity === 'restricted') &&
            manifest.ownerUserId != null &&
            manifest.ownerUserId === requestUserId,
        )
        .map((manifest) => manifest.id);
      const explain = rawExplain != null;
      const searchOpts: SearchOptions = {
        limit: effectiveLimit,
        scope,
        mode,
        depth,
        dateFrom,
        dateTo,
        contextWindow,
        threadId,
        dimension,
        collections: parsedCollections,
        authorizedCollections: authorizedCollections ?? [],
        explain,
        includePullOnly: true,
        includeExpansion: rawIncludeExpansion !== 'false' && rawIncludeExpansion !== '0',
        signal: searchAbort.signal,
        deadlineAt: searchDeadlineAt,
      };
      let searchMeta: SearchExecutionMeta = { degraded: false };
      const resolver =
        opts.knowledgeResolver ?? new KnowledgeResolver({ projectStore: opts.evidenceStore, repoRoot: opts.repoRoot });
      const resolveResult = await resolver.resolve(q, searchOpts);
      const retrievedItems = resolveResult.results;
      searchMeta = resolveResult.meta ?? missingResolverMeta(searchOpts);
      const projectIndexUnavailable =
        searchesProject && (!indexAvailable || opts.isProjectIndexAvailable?.() === false);
      // F263 R11: threadId is a hard result boundary, not a best-effort hint to
      // whichever resolver/provider happens to execute the query. Enforce the
      // invariant again at the common response boundary so an unfiltered
      // provider can only produce an authoritative empty result, never a
      // cross-thread leak.
      const expectedThreadAnchor = threadId ? `thread-${threadId}` : undefined;
      const items = expectedThreadAnchor
        ? retrievedItems.filter((item) => item.anchor === expectedThreadAnchor)
        : retrievedItems;
      const resolvedSources = resolveResult?.sources;
      // Tag per-result source when dimension is explicit (single-source)
      const singleSource = resolvedSources && resolvedSources.length === 1 ? resolvedSources[0] : undefined;

      const expansionAllowed = !threadId && searchOpts.includeExpansion;
      const expansionHints = expansionAllowed ? resolveResult.expansionHints : undefined;
      const expansionMeta = threadId
        ? blockedExpansionHealth('exact_thread_filter')
        : !searchOpts.includeExpansion
          ? blockedExpansionHealth('opt_out')
          : (resolveResult.expansionMeta ?? blockedExpansionHealth('store_unsupported'));

      // Phase F: assemble task context for salience gating (no-op when absent)
      const salienceCtx: SalienceTaskContext = {
        activeFeatureIds: rawFeatureIds
          ? rawFeatureIds
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
        truthSourceRef: truthSourceRef ?? null,
        recentArtifactRefs: rawArtifactRefs
          ? rawArtifactRefs
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      };

      // Phase F: compute salience rerank for both shadow and on (shadow = log only)
      const salienceResult = f163Flags.retrievalRerank !== 'off' ? applySalienceRerank(items, salienceCtx) : null;

      // P1-1 fix: only apply reranked order to user-visible results when fully enabled
      const reranked =
        salienceResult && f163Flags.retrievalRerank === 'on' ? salienceResult : { items, scores: items.map(() => 1.0) };

      const effectiveBoostSource: BoostSource[] =
        f163Flags.retrievalRerank === 'on' ? [...boostSource, 'retrieval_rerank'] : boostSource;

      const results: EvidenceResult[] = reranked.items.map((item, index) => {
        const drillDown = sanitizeEvidenceDrillDown(item.drillDown);
        const suggestedAction = buildThreadCrossPostSuggestion(
          extractThreadIdFromEvidenceResult({
            passages: item.passages,
            drillDown,
            anchor: item.kind === 'thread' ? item.anchor : undefined,
          }),
          currentThreadId,
          'search_evidence',
          'Search result came from another thread; dispatch relevant findings back to that thread.',
        );
        return {
          title: item.title,
          anchor: item.anchor,
          snippet: item.summary ?? '',
          matchRank: rankToMatchRank(index),
          rank: index + 1,
          relevance: relevanceEvidence(item, q),
          ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
          ...(item.retrievalScore != null ? { retrievalScore: item.retrievalScore } : {}),
          sourceType: mapKindToSourceType(item.kind),
          boostSource: effectiveBoostSource,
          ...(item.status ? { status: item.status } : {}),
          ...(item.authority ? { authority: item.authority } : {}),
          ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
          ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
          ...(singleSource ? { source: singleSource } : {}),
          ...(item.passages ? { passages: item.passages } : {}),
          ...(item.matchReason ? { matchReason: item.matchReason } : {}),
          ...(item.entityMatches ? { entityMatches: item.entityMatches } : {}),
          ...(drillDown ? { drillDown } : {}),
          ...(item.readRef ? { readRef: item.readRef } : {}),
          ...(explain && item.rankingFactors ? { rankingFactors: item.rankingFactors } : {}),
          ...(suggestedAction ? { suggestedAction } : {}),
        };
      });
      // F163 AC-A3: report always_on injection sources in response envelope
      let injectionSources: string[] | undefined;
      if (f163Flags.alwaysOnInjection !== 'off') {
        const evStore = opts.evidenceStore as { queryAlwaysOn?: () => Array<{ anchor: string }> };
        if (typeof evStore.queryAlwaysOn === 'function') {
          injectionSources = evStore.queryAlwaysOn().map((d) => d.anchor);
        }
      }

      // P1-5: log search to f163_logs for experiment evidence chain
      if (anyF163Active && db) {
        try {
          // F192: server-side origin detection — eval domain threads (thread_eval_*)
          // are diagnostic/cron searches that must not contaminate f188 health metrics.
          // Trust boundary: reads from x-cat-cafe-thread-id header (set by MCP server
          // from process.env['CAT_CAFE_THREAD_ID'], not from public query params).
          // The query param currentThreadId is for UX hints only (cross-thread suggestions).
          const trustedThreadId = (request.headers['x-cat-cafe-thread-id'] as string | undefined)?.trim();
          const searchOrigin = trustedThreadId?.startsWith('thread_eval_') ? 'eval' : 'user';
          const logger = new F163ExperimentLogger(db);
          logger.logSearch(
            variantId,
            f163Flags,
            {
              query: q,
              resultCount: results.length,
              resolverVersion: resolveResult.resolverVersion ?? 'unknown',
              limit: effectiveLimit,
              scope,
              dimension,
              collections: parsedCollections,
              topKPerCollection: Object.fromEntries(
                (resolveResult?.collectionGroups ?? []).map((g) => [
                  g.collectionId,
                  { count: g.items.length, anchors: g.items.map((i) => i.anchor) },
                ]),
              ),
            },
            { origin: searchOrigin },
          );
          // Phase F: salience rerank shadow diff (AC-F6) — logs in both shadow and on
          if (salienceResult) {
            logger.logSalienceRerank(variantId, f163Flags, {
              query: q,
              resultCount: results.length,
              salienceRerank: {
                taskContext: salienceCtx,
                before: items.map((i) => i.anchor),
                after: salienceResult.items.map((i) => i.anchor),
                scores: salienceResult.scores,
              },
            });
          }
        } catch {
          /* fail-open: logging failure does not block search */
        }
      }

      const responseGroups = resolveResult?.collectionGroups?.map((g) => ({
        collectionId: g.collectionId,
        sensitivity: g.sensitivity,
        status: g.status,
        itemCount: g.items.length,
        durationMs: g.durationMs,
      }));
      const sourceProjection = opts.publishedDocuments?.getStatus(opts.hasPluginProjectIndex?.());
      if (sourceProjection && projectIndexUnavailable) sourceProjection.state = 'pending';
      const sourceDegradeReason =
        searchesProject && !threadId && scope !== 'threads' && scope !== 'sessions'
          ? publishedIndexDegradeReason(sourceProjection)
          : undefined;
      const degraded = searchMeta.degraded || projectIndexUnavailable || sourceDegradeReason !== undefined;
      const degradeReason = projectIndexUnavailable
        ? 'project_index_unavailable'
        : (searchMeta.degradeReason ?? sourceDegradeReason);
      const filterOutcome: NonNullable<EvidenceSearchResponse['filterExecution']>['outcome'] =
        results.length > 0 ? 'matched' : degraded ? 'degraded_empty' : 'authoritative_empty';
      const filterExecution = threadId
        ? {
            requestedThreadId: threadId,
            executedThreadId: threadId,
            outcome: filterOutcome,
          }
        : undefined;

      return boundTopkSearchResponse({
        results,
        ...(sourceProjection ? { sourceProjection } : {}),
        degraded,
        variantId,
        ...(degradeReason ? { degradeReason } : {}),
        ...(searchMeta.effectiveMode ? { effectiveMode: searchMeta.effectiveMode } : {}),
        ...(injectionSources && injectionSources.length > 0 ? { injectionSources } : {}),
        ...(responseGroups && responseGroups.length > 0 ? { collectionGroups: responseGroups } : {}),
        ...(resolveResult?.deprecationWarnings ? { deprecationWarnings: resolveResult.deprecationWarnings } : {}),
        ...(expansionHints && expansionHints.length > 0 ? { expansionHints } : {}),
        ...(expansionMeta ? { expansionMeta } : {}),
        ...(filterExecution ? { filterExecution } : {}),
      } satisfies EvidenceSearchResponse);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack : undefined;
      const errCause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
      request.log.error(
        {
          serviceArea: 'evidence-search',
          query: q,
          scope,
          mode,
          depth,
          dimension,
          threadId,
          errMsg,
          errStack,
          errCause,
        },
        'evidence search failed — returning degraded response',
      );
      return {
        results: [],
        degraded: true,
        degradeReason: 'evidence_store_error',
        variantId,
        expansionMeta: blockedExpansionHealth('search_error'),
        ...(threadId
          ? {
              filterExecution: {
                requestedThreadId: threadId,
                executedThreadId: threadId,
                outcome: 'degraded_empty' as const,
              },
            }
          : {}),
      } satisfies Partial<EvidenceSearchResponse>;
    } finally {
      clearTimeout(searchTimeout);
      request.raw.removeListener('aborted', abortTopk);
      reply.raw.removeListener('close', abortTopk);
    }
  });

  // F102 D-2/D-8: Memory status (AC-D8)
  // F188 Phase K (AC-K1/K3): adds `functionalStatus` + `configWarnings[]` to
  // surface configuration health without touching the existing `healthy` field
  // semantic (KD-14 — external healthcheck backward compat).
  app.get('/api/evidence/status', async (_request, reply) => {
    // Helper: shape unhealthy responses with the Phase K schema extension so
    // the response type is stable across healthy / no_db / query_error paths
    // (砚砚 R3 P2-2). Frontend keeps red fatal banner priority when healthy=false.
    const fatalShape = (reason: 'no_db' | 'query_error') => ({
      backend: 'sqlite' as const,
      healthy: false as const,
      reason,
      functionalStatus: 'degraded' as FunctionalStatus,
      configWarnings: [] as ConfigWarning[],
    });

    try {
      const status = opts.readIndexStatus ? await opts.readIndexStatus() : readEmbeddedIndexStatus(opts.evidenceStore);
      if (!status) return fatalShape('no_db');
      const { generationQuarantined, passageVectorsReadable, ...counts } = status;
      const passageEmbeddingReady = (opts.getEmbeddingService?.() ?? opts.embeddingService)?.isReady() === true;
      const passageVectorsSupported = passageVectorsReadable && passageEmbeddingReady && !generationQuarantined;

      // F188 Phase K (AC-K2): build signals → evaluate config warnings →
      // derive functionalStatus. Pure compute, no extra DB / fs cost beyond
      // the docs-root inspection inside detectDocsRootSuspicious.
      const catalogCollections: CatalogCollectionSnapshot[] = opts.catalog
        ? opts.catalog.list().map((m) => ({
            id: m.id,
            root: m.root,
            kind: m.kind,
            status: m.status,
          }))
        : [];
      const configWarnings = evaluateConfigWarnings({
        dbCounts: counts,
        embeddingMeta: { embedding_model: counts.embedding_model },
        embeddingService: { passage_vectors_supported: passageVectorsSupported },
        catalogSnapshot: { collections: catalogCollections },
      });
      const functionalStatus = computeFunctionalStatus(configWarnings);

      return {
        backend: 'sqlite',
        healthy: true,
        ...counts,
        passage_vectors_supported: passageVectorsSupported,
        passage_warmup_active: opts.indexBuilder?.isPassageWarmupActive() ?? false,
        ...(opts.getEmbeddingGenerationStatus ? { embedding_generation: opts.getEmbeddingGenerationStatus() } : {}),
        // F188 Phase K (AC-K1/K3): config health surface.
        functionalStatus,
        configWarnings,
      };
    } catch (error) {
      if (error instanceof MemoryProviderCallError) {
        return reply.code(503).send({ ...fatalShape('no_db'), error: 'memory_unavailable' });
      }
      return fatalShape('query_error');
    }
  });

  // F102 D-11/D-12: Incremental reindex endpoint (AC-D11, AC-D12)
  // Internal-only: called by feat-lifecycle or local processes that modify docs
  const reindexSchema = z.object({
    paths: z.array(z.string().min(1)).min(1).max(50),
  });

  app.post('/api/evidence/reindex', async (request, reply) => {
    // P1 fix: localhost-only guard — this mutates index state
    const remoteIp = request.ip;
    if (remoteIp !== '127.0.0.1' && remoteIp !== '::1' && remoteIp !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'reindex only allowed from localhost' };
    }

    if (!opts.indexBuilder) {
      reply.status(503);
      return { error: 'indexBuilder not available' };
    }
    const parsed = reindexSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    try {
      // P1 fix: collect anchors BEFORE incrementalUpdate (deletion would remove them)
      const preAnchors: string[] = [];
      const db = (opts.evidenceStore as { getDb?: () => unknown }).getDb?.() as
        | { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> } }
        | undefined;
      if (db) {
        for (const filePath of parsed.data.paths) {
          const rows = db
            .prepare('SELECT anchor FROM evidence_docs WHERE source_path = ?')
            .all(filePath.replace(/^docs\//, '')) as Array<{ anchor: string }>;
          for (const { anchor } of rows) {
            preAnchors.push(anchor);
          }
        }
      }

      await opts.indexBuilder.incrementalUpdate(parsed.data.paths);

      // D-19: Memory invalidation — find dependents of pre-change anchors via edges
      const invalidated: string[] = [];
      if (db && preAnchors.length > 0) {
        for (const anchor of preAnchors) {
          const deps = db
            .prepare('SELECT from_anchor FROM edges WHERE to_anchor = ? AND relation IN (?, ?)')
            .all(anchor, 'related', 'evolved_from') as Array<{ from_anchor: string }>;
          for (const dep of deps) {
            if (!invalidated.includes(dep.from_anchor)) {
              invalidated.push(dep.from_anchor);
            }
          }
        }
      }

      return {
        ok: true,
        paths: parsed.data.paths,
        invalidated: invalidated.length > 0 ? invalidated : undefined,
      };
    } catch (err) {
      reply.status(500);
      return { error: 'reindex failed', message: String(err) };
    }
  });

  // Passage embedding warmup trigger — re-starts background embedding for passages
  // that don't have vectors yet. Safe to call repeatedly (skips already-embedded).
  app.post('/api/evidence/warmup', async (request, reply) => {
    // Use the same direct-IP guard as /reindex and /rebuild — isDirectLoopbackRequest
    // was overly strict here (rejects when any proxy-forwarding header is present,
    // even though the request genuinely originates from localhost).
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    if (!opts.indexBuilder) {
      reply.status(503);
      return { error: 'warmup not available' };
    }
    opts.indexBuilder.startPassageEmbeddingWarmup();
    return { ok: true };
  });

  // F188 Phase A: Full rebuild endpoint (AC-A1)
  app.post('/api/evidence/rebuild', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    if (!opts.indexBuilder || !opts.rebuildJobTracker) {
      reply.status(503);
      return { error: 'rebuild not available' };
    }

    let taskId: string;
    try {
      taskId = opts.rebuildJobTracker.create();
    } catch (e) {
      reply.status(409);
      return { error: (e as Error).message };
    }

    const tracker = opts.rebuildJobTracker;
    const builder = opts.indexBuilder;
    setImmediate(() => {
      builder
        .rebuild({
          force: true,
          onProgress: (phase, percent) => tracker.updateProgress(taskId, phase, percent),
        })
        .then(
          (result) => tracker.complete(taskId, result),
          (err) => tracker.fail(taskId, String(err)),
        );
    });

    return { taskId };
  });

  // F188 Phase A: Rebuild status endpoint (AC-A2)
  app.get<{ Params: { taskId: string } }>('/api/evidence/rebuild/:taskId', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    if (!opts.rebuildJobTracker) {
      reply.status(503);
      return { error: 'rebuild not available' };
    }
    const job = opts.rebuildJobTracker.get(request.params.taskId);
    if (!job) {
      reply.status(404);
      return { error: 'Task not found' };
    }
    return job;
  });
};

function missingResolverMeta(options: SearchOptions): SearchExecutionMeta {
  if (options.depth === 'raw' && (options.mode ?? 'lexical') !== 'lexical') {
    return { degraded: true, degradeReason: 'raw_lexical_only', effectiveMode: 'lexical' };
  }
  return { degraded: false };
}
