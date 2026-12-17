import { randomUUID } from 'node:crypto';
import type { ExpansionFunnelMeta, ExpansionHintTargetRef } from '@cat-cafe/shared';
import type { SearchExperimentInput } from '@clowder-ai/plugin-memory-contract/governance';
import {
  INDEX_PROJECT_DOCUMENTS,
  type MemoryIndexStatusResult,
  memoryEvidenceRebuildResults,
  memoryProjectDocumentsResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import {
  type EvidenceCoverageDispatch,
  type EvidenceSearchDispatch,
  type EvidenceSearchResult,
  evidenceCoverageResultSchema,
  evidenceSearchResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { toolExecutionPolicyDenial } from '../domains/cats/services/agents/invocation/tool-execution-policy.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { IEmbeddingService } from '../domains/services/EmbeddingService.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../utils/request-identity.js';
import {
  type CallbackAuthRegistry,
  extractCallbackCredentials,
  rejectCallbackAuthDuringStartupRecovery,
} from './callback-auth-prehandler.js';
import { buildThreadCrossPostSuggestion, extractThreadIdFromEvidenceResult } from './cross-thread-affordance.js';
import {
  blockedExpansionHealth,
  type EvidenceResult,
  mapKindToSourceType,
  rankToMatchRank,
  relevanceEvidence,
  sanitizeEvidenceDrillDown,
} from './evidence-helpers.js';
import { boundTopkSearchResponse } from './evidence-topk-budget.js';
import type { MessageSearchReader } from './memory/message-search-provider.js';
import {
  type MessageNavigationSource,
  registerMessageNavigationSourceRoute,
} from './message-navigation-source-route.js';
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

function publishedIndexDegradeReason(projection?: EvidenceSearchResult['sourceProjection']): string | undefined {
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
  sourceProjection?: EvidenceSearchResult['sourceProjection'];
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

interface EvidenceRoutesOptions {
  evidenceSearchProvider?: Pick<MemoryPluginHost, 'attempt'>;
  callbackRegistry?: CallbackAuthRegistry;
  publishedOwnerUserId?: string;
  messageSearchService?: MessageSearchReader & Partial<MessageNavigationSource>;
  messageNavigationSource?: MessageNavigationSource;
  readIndexStatus?(options: {
    passageEmbeddingReady: boolean;
    privateCatalogAccess: boolean;
  }): Promise<MemoryIndexStatusResult | undefined>;
  recordSearchExperiment?(input: SearchExperimentInput, signal: AbortSignal): Promise<{ variantId: string }>;
  isProjectIndexAvailable?: () => boolean;
  getEmbeddingService?: () => Pick<IEmbeddingService, 'isReady'> | undefined;
}

function evidenceCaller(
  request: FastifyRequest,
  signal: AbortSignal,
  invocation?: VerifiedEvidenceInvocation,
): PluginCallContext {
  const strictUser = resolveDirectLocalAuthorizationUserId(request);
  const session = resolveSessionUserId(request);
  return {
    userId: invocation?.record.userId ?? strictUser ?? session ?? 'default-user',
    catId: invocation?.record.catId ?? 'user',
    threadId: invocation?.record.threadId ?? 'default',
    invocationId: invocation?.record.invocationId ?? randomUUID(),
    signal,
    ownerAuthProvenance: invocation?.record.ownerAuthProvenance ?? (strictUser ? 'strict' : 'compatibility_fallback'),
    assertCurrent: async () => {
      signal.throwIfAborted();
      if (request.raw.aborted) throw new Error('Evidence request was cancelled');
      if (session) request.assertSessionCurrent?.();
      await invocation?.assertCurrent();
    },
  };
}

type VerifiedEvidenceInvocation = {
  record: import('../domains/cats/services/agents/invocation/InvocationRegistry.js').InvocationRecord;
  assertCurrent(): Promise<void>;
};

export const evidenceRoutes: FastifyPluginAsync<EvidenceRoutesOptions> = async (app, opts) => {
  const legacyNavigation = opts.messageSearchService?.resolveNavigationReference?.bind(opts.messageSearchService);
  registerMessageNavigationSourceRoute(
    app,
    opts.messageNavigationSource ?? (legacyNavigation ? { resolveNavigationReference: legacyNavigation } : undefined),
  );
  registerPublishedEvidenceSource(app, opts.evidenceSearchProvider, opts.publishedOwnerUserId);
  app.get('/api/evidence/search', async (request, reply) => {
    let invocation: VerifiedEvidenceInvocation | undefined;
    if (request.headers['x-invocation-id'] !== undefined || request.headers['x-callback-token'] !== undefined) {
      const credentials = extractCallbackCredentials(request);
      const registry = opts.callbackRegistry;
      if (!credentials || !registry) return reply.status(401).send({ error: 'Invalid invocation credentials' });
      if (rejectCallbackAuthDuringStartupRecovery(registry, reply)) return;
      const verify = () => registry.verify(credentials.invocationId, credentials.callbackToken);
      const verified = await verify();
      if (!verified.ok) return reply.status(401).send({ error: 'Invalid invocation credentials' });
      const denial = toolExecutionPolicyDenial(verified.record.toolExecutionPolicy, 'GET /api/evidence/search');
      if (denial) return reply.status(403).send({ error: 'tool_policy_violation', ...denial });
      const strictUser = resolveDirectLocalAuthorizationUserId(request);
      if (strictUser && strictUser !== verified.record.userId)
        return reply.status(403).send({ error: 'Owner scope mismatch' });
      invocation = {
        record: verified.record,
        async assertCurrent() {
          if (!(await verify()).ok) throw new Error('Evidence invocation is no longer current');
        },
      };
    }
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
        opts.messageSearchService,
        toMessageSearchInput(messageQuery.data),
        {
          userId,
          viewer: { type: 'user' },
          authority: { ownerAuthProvenance: 'strict', assertCurrent: async () => request.assertSessionCurrent?.() },
        },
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

    // F200 HW-1: intent=coverage → CoverageSearchService bypass (separate pipeline)
    if (intent === 'coverage') {
      if (scope && !['docs', 'threads', 'all'].includes(scope)) {
        reply.status(400);
        return { error: `Unsupported coverage scope: ${scope}. Use docs, threads, or all.` };
      }
      const coverageAbort = new AbortController();
      const abortOnDisconnect = () => {
        coverageAbort.abort(new DOMException('Coverage HTTP client disconnected', 'AbortError'));
      };
      request.raw.once('aborted', abortOnDisconnect);
      reply.raw.once('close', abortOnDisconnect);
      try {
        const input: EvidenceCoverageDispatch = {
          operation: 'search.evidence_coverage',
          input: {
            query: q,
            options: {
              scope: (scope ?? 'all') as 'docs' | 'threads' | 'all',
              mode: mode ?? 'hybrid',
              limit: limit ?? 5,
              offset: coverageOffset ?? 0,
            },
          },
        };
        const { signal } = coverageAbort;
        const caller = evidenceCaller(request, signal, invocation);
        const outcome = await opts.evidenceSearchProvider?.attempt(input, caller, signal);
        await caller.assertCurrent();
        const result = outcome?.status === 'returned' && evidenceCoverageResultSchema.safeParse(outcome.value);
        return result && result.success
          ? result.data
          : reply.code(503).send({ error: 'memory_unavailable', reason: 'evidence_provider_unavailable' });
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
    const searchDeadlineMs = 15_000;
    const searchTimeout = setTimeout(
      () => searchAbort.abort(new DOMException('Evidence search deadline exceeded', 'TimeoutError')),
      searchDeadlineMs,
    );
    const abortTopk = () => {
      if (!reply.raw.writableEnded)
        searchAbort.abort(new DOMException('Evidence HTTP client disconnected', 'AbortError'));
    };
    request.raw.once('aborted', abortTopk);
    reply.raw.once('close', abortTopk);
    const effectiveLimit = limit ?? 5;
    // Preserve the all-off HTTP variant when the owning provider is unavailable.
    let variantId = 'c120b452986d';
    try {
      const requestUserId = resolveDirectLocalAuthorizationUserId(request);
      const captureAllowed = requestUserId !== null && requestUserId === opts.publishedOwnerUserId;
      const salienceCtx = {
        activeFeatureIds:
          rawFeatureIds
            ?.split(',')
            .map((value) => value.trim())
            .filter(Boolean) ?? [],
        truthSourceRef: truthSourceRef ?? null,
        recentArtifactRefs:
          rawArtifactRefs
            ?.split(',')
            .map((value) => value.trim())
            .filter(Boolean) ?? [],
      };
      const parsedCollections = rawCollections
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const requestedCollectionIds = new Set(parsedCollections ?? []);
      const searchesProject =
        dimension !== 'global' && (dimension !== 'collection' || requestedCollectionIds.has('project:cat-cafe'));
      const indexAvailable = !searchesProject || opts.isProjectIndexAvailable?.() !== false;
      const explain = rawExplain != null;
      const searchOpts: EvidenceSearchDispatch['input']['options'] = {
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
        explain,
        includeExpansion: rawIncludeExpansion !== 'false' && rawIncludeExpansion !== '0',
        salience: salienceCtx,
      };
      const input: EvidenceSearchDispatch = {
        operation: 'search.evidence',
        input: { query: q, options: searchOpts },
      };
      const { signal } = searchAbort;
      const caller = evidenceCaller(request, signal, invocation);
      const outcome = await opts.evidenceSearchProvider?.attempt(input, caller, signal);
      await caller.assertCurrent();
      const result = outcome?.status === 'returned' && evidenceSearchResultSchema.safeParse(outcome.value);
      if (!result || !result.success) {
        return {
          results: [],
          degraded: true,
          degradeReason: 'memory_unavailable',
          variantId,
          expansionMeta: blockedExpansionHealth('search_error'),
          ...(threadId && {
            filterExecution: {
              requestedThreadId: threadId,
              executedThreadId: threadId,
              outcome: 'degraded_empty' as const,
            },
          }),
        };
      }
      const resolveResult = result.data;
      const governance = resolveResult.governance;
      variantId = governance?.variantId ?? variantId;
      if (threadId && captureAllowed && governance) {
        const cohort = await opts
          .recordSearchExperiment?.({ threadId, flags: governance.flags }, signal)
          ?.catch(() => undefined);
        variantId = cohort?.variantId ?? variantId;
      }
      const retrievedItems = resolveResult.results;
      const searchMeta = resolveResult.meta;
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

      const effectiveBoostSource = governance?.boostSource ?? ['legacy' as const];
      const results: EvidenceResult[] = items.map((item, index) => {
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
          ...(item.status ? { status: item.status as EvidenceResult['status'] } : {}),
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
      const injectionSources = governance?.injectionSources;

      if (captureAllowed && governance && Object.values(governance.flags).some((value) => value !== 'off')) {
        // F192: the MCP session thread header classifies eval traffic for the health metrics.
        const mcpThreadId = (request.headers['x-cat-cafe-thread-id'] as string | undefined)?.trim();
        const recorded = await opts
          .recordSearchExperiment?.(
            {
              threadId: threadId || undefined,
              flags: governance.flags,
              capture: {
                origin: mcpThreadId?.startsWith('thread_eval_') ? 'eval' : 'user',
                search: {
                  query: q,
                  resultCount: results.length,
                  resolverVersion: resolveResult.resolverVersion ?? 'unknown',
                  limit: effectiveLimit,
                  scope,
                  dimension,
                  collections: parsedCollections,
                  topKPerCollection: Object.fromEntries(
                    (resolveResult.collectionGroups ?? []).map((group) => [
                      group.collectionId,
                      { count: group.items.length, anchors: group.items.map(({ anchor }) => anchor) },
                    ]),
                  ),
                },
                rerank: governance.rerank,
              },
            },
            searchAbort.signal,
          )
          ?.catch(() => undefined);
        variantId = recorded?.variantId ?? variantId;
      }

      const responseGroups = resolveResult?.collectionGroups?.map((g) => ({
        collectionId: g.collectionId,
        sensitivity: g.sensitivity,
        status: g.status,
        itemCount: g.items.length,
        durationMs: g.durationMs,
      }));
      const projection = resolveResult.sourceProjection;
      const sourceProjection =
        projection && projectIndexUnavailable ? { ...projection, state: 'pending' as const } : projection;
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
  app.get('/api/evidence/status', async (request, reply) => {
    // Helper: shape unhealthy responses with the Phase K schema extension so
    // the response type is stable across healthy / no_db / query_error paths
    // (砚砚 R3 P2-2). Frontend keeps red fatal banner priority when healthy=false.
    const fatalShape = (reason: 'no_db' | 'query_error') => ({
      backend: 'sqlite' as const,
      healthy: false as const,
      reason,
      functionalStatus: 'degraded' as const,
      configWarnings: [],
    });

    try {
      const embeddingReady = () => opts.getEmbeddingService?.()?.isReady() === true;
      const owner = resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true });
      const status = await opts.readIndexStatus?.({
        passageEmbeddingReady: embeddingReady(),
        privateCatalogAccess: owner !== null && owner === opts.publishedOwnerUserId,
      });
      if (!status) return fatalShape('no_db');
      const {
        generationQuarantined,
        passageVectorsReadable,
        passage_warmup_active,
        configHealth,
        embedding_generation,
        ...counts
      } = status;
      const passageVectorsSupported =
        configHealth?.passageVectorsSupported ?? (passageVectorsReadable && embeddingReady() && !generationQuarantined);

      return {
        backend: 'sqlite',
        healthy: true,
        ...counts,
        passage_vectors_supported: passageVectorsSupported,
        passage_warmup_active: passage_warmup_active ?? false,
        ...(embedding_generation && { embedding_generation }),
        // F188 Phase K (AC-K1/K3): config health surface.
        functionalStatus: configHealth?.functionalStatus ?? 'ok',
        configWarnings: configHealth?.configWarnings ?? [],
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

    const { evidenceSearchProvider } = opts;
    const parsed = reindexSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    if (evidenceSearchProvider) {
      const userId = resolveDirectLocalAuthorizationUserId(request);
      if (!userId || userId !== opts.publishedOwnerUserId)
        return reply.code(403).send({ error: 'Index owner required' });
      const caller = evidenceCaller(request, AbortSignal.timeout(5_000));
      try {
        const result = await callMemoryOwner(
          evidenceSearchProvider,
          { operation: INDEX_PROJECT_DOCUMENTS, input: { kind: 'reindex', paths: parsed.data.paths } },
          memoryProjectDocumentsResult,
          userId,
          { ownerAuthProvenance: 'strict', signal: caller.signal, assertCurrent: caller.assertCurrent },
        );
        if (!result) return reply.code(503).send({ error: 'indexBuilder not available' });
        return {
          ok: true,
          paths: parsed.data.paths,
          invalidated: result.invalidated?.length ? result.invalidated : undefined,
        };
      } catch (error) {
        if (error instanceof MemoryProviderCallError && error.effect === 'not_started')
          return reply.code(503).send({ error: 'indexBuilder not available' });
        request.log.warn({ err: error }, 'Project reindex failed');
        return reply.code(500).send({ error: 'reindex failed' });
      }
    }

    return reply.code(503).send({ error: 'indexBuilder not available' });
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
    if (opts.evidenceSearchProvider) {
      const userId = resolveDirectLocalAuthorizationUserId(request);
      if (!userId || userId !== opts.publishedOwnerUserId)
        return reply.code(403).send({ error: 'Index owner required' });
      const caller = evidenceCaller(request, AbortSignal.timeout(5_000));
      try {
        await callMemoryOwner(
          opts.evidenceSearchProvider,
          { operation: INDEX_PROJECT_DOCUMENTS, input: { kind: 'warmup' } },
          memoryProjectDocumentsResult,
          userId,
          { ownerAuthProvenance: 'strict', signal: caller.signal, assertCurrent: caller.assertCurrent },
        );
        return { ok: true };
      } catch {
        return reply.code(503).send({ error: 'warmup not available' });
      }
    }
    return reply.code(503).send({ error: 'warmup not available' });
  });

  // F188 Phase A: Full rebuild endpoint (AC-A1)
  app.post('/api/evidence/rebuild', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    if (opts.evidenceSearchProvider) {
      const userId = resolveDirectLocalAuthorizationUserId(request);
      if (!userId || userId !== opts.publishedOwnerUserId)
        return reply.code(403).send({ error: 'Index owner required' });
      const caller = evidenceCaller(request, AbortSignal.timeout(5_000));
      try {
        const result = await callMemoryOwner(
          opts.evidenceSearchProvider,
          { operation: 'index.rebuild.start', input: {} },
          memoryEvidenceRebuildResults['index.rebuild.start'],
          userId,
          { ownerAuthProvenance: 'strict', signal: caller.signal, assertCurrent: caller.assertCurrent },
        );
        if ('status' in result) return reply.code(result.status).send({ error: result.error });
        return result;
      } catch {
        return reply.code(503).send({ error: 'rebuild not available' });
      }
    }
    return reply.code(503).send({ error: 'rebuild not available' });
  });

  // F188 Phase A: Rebuild status endpoint (AC-A2)
  app.get<{ Params: { taskId: string } }>('/api/evidence/rebuild/:taskId', async (request, reply) => {
    const ip = request.ip;
    if (ip !== '127.0.0.1' && ip !== '::1' && ip !== '::ffff:127.0.0.1') {
      reply.status(403);
      return { error: 'Forbidden: localhost only' };
    }
    if (opts.evidenceSearchProvider) {
      const userId = resolveDirectLocalAuthorizationUserId(request);
      if (!userId || userId !== opts.publishedOwnerUserId)
        return reply.code(403).send({ error: 'Index owner required' });
      if (!z.string().uuid().safeParse(request.params.taskId).success)
        return reply.code(404).send({ error: 'Task not found' });
      const caller = evidenceCaller(request, AbortSignal.timeout(5_000));
      try {
        const job = await callMemoryOwner(
          opts.evidenceSearchProvider,
          { operation: 'index.rebuild.read', input: request.params },
          memoryEvidenceRebuildResults['index.rebuild.read'],
          userId,
          { ownerAuthProvenance: 'strict', signal: caller.signal, assertCurrent: caller.assertCurrent },
        );
        return job ?? reply.code(404).send({ error: 'Task not found' });
      } catch {
        return reply.code(503).send({ error: 'rebuild not available' });
      }
    }
    return reply.code(503).send({ error: 'rebuild not available' });
  });
};
