import { type ReadRef, readRefFromDrillDown } from '@cat-cafe/shared';
import { invocationFetch } from './invocation-auth.js';
/**
 * Evidence Search Tool
 * MCP 工具: 搜索项目知识 (SQLite FTS5 + semantic rerank)
 *
 * F102 Phase D: 统一检索入口。支持 scope/mode/depth 分层。
 * 文档模式保公开 GET；消息模式走 invocation/agent-key 鉴权与 canonical visibility。
 */

import {
  deploymentDefaults,
  EXPANSION_HEALTH_SOURCE_REVISION,
  type ExpansionFunnelMeta,
  type ExpansionHintTargetRef,
  formatRecallMeta,
  type RecallMatchRank,
  type RecallPreviewItem,
  type SuggestedCrossPostAction,
} from '@cat-cafe/shared';
import { z } from 'zod';
import { bindMcpImplementation, defineMcpTool } from '../tool-governance.js';
import { callbackGet } from './callback-tools.js';
import { formatSuggestedCrossPostActionLines } from './cross-post-suggestion-format.js';
import { composeCoverageIntentNudge } from './evidence-coverage-nudge.js';
import { type CoverageToolData, renderCoverageToolResponse } from './evidence-coverage-response.js';
import type { ToolResult } from './file-tools.js';
import { errorResult, successResult } from './file-tools.js';
import { resolveInvocationCredentials, resolveInvocationEnv } from './invocation-auth.js';
import { type DocsGroupOptions, runFind } from './memory-find.js';
import { GRAPH_RELATION_TYPES } from './memory-find-graph.js';
import type { GroupName } from './memory-find-group.js';
import { messageSearchParams } from './message-search-transport.js';

function resolveApiUrl(): string {
  return resolveInvocationEnv('CAT_CAFE_API_URL') ?? deploymentDefaults.apiBaseUrl;
}

const COVERAGE_OUTER_HTTP_BUDGET_MS = 16_000;

const DOC_SOURCE_TYPES = new Set(['feature', 'decision', 'phase', 'architecture', 'lesson', 'plan', 'research']);
const EVIDENCE_RESULT_MARKER = 'Evidence search results:';
const TOPK_TOOL_RESPONSE_CHAR_BUDGET = 24_000;
let searchCount = 0;

type EvidenceEntityMatch = {
  entityId: string;
  type?: string;
  canonicalName?: string;
  matchedAlias?: string;
  surface?: string;
  source?: string;
  docAnchor?: string;
  passageId?: string;
  why?: string;
  provenance?: Array<{ source?: string; anchor?: string; note?: string; date?: string }>;
};

type EvidenceDrillDown = {
  tool: string;
  params?: Record<string, string>;
  hint?: string;
};

export const searchEvidenceInputSchema = {
  resultUnit: z
    .enum(['document', 'message'])
    .optional()
    .describe(
      'Omit for all groups. Explicit document = docs evidence only; message = distinct canonical messages for an earlier discussion (authenticated callback access).',
    ),
  messageSort: z
    .enum(['time', 'relevance'])
    .optional()
    .describe(
      'Message mode only: relevance (default) returns a relevance-ranked page; explicit time orders the first 32 admitted relevance sources by canonical time. A partial time window reports its actual size. Neither proves the earliest occurrence in all history.',
    ),
  agentKeyCatId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Message mode: persistent-agent identity selector for shared Antigravity MCP. Ignored when full invocation credentials are present.',
    ),
  query: z
    .string()
    .min(1)
    .max(2_000)
    .optional()
    .describe(
      'The clue as you would say it (max 2,000 characters; never truncated). Omit to browse the matter directory.',
    ),
  matterCursor: z
    .string()
    .max(2_000)
    .optional()
    .describe('Only from a returned matters next.arguments; continues that group without re-running the others.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Max results per group, up to 100; each group applies its own maximum and says so (docs and messages 20, matters 30, recent 100).',
    ),
  scope: z
    .enum(['docs', 'memory', 'threads', 'sessions', 'all', 'trajectories'])
    .optional()
    .describe(
      'Source range: docs (features/ADRs/plans/lessons), threads (chat), memory, sessions, all. trajectories browses task trajectories (no query). Omitted = every group.',
    ),
  mode: z
    .enum(['lexical', 'semantic', 'hybrid'])
    .optional()
    .describe('Retrieval mode: lexical (BM25, default), semantic (vector), hybrid (both + rerank)'),
  depth: z.enum(['summary', 'raw']).optional().describe('Result depth: summary (default) or raw detail'),
  dateFrom: z.string().optional().describe('ISO8601 date filter, inclusive lower bound (e.g. 2026-03-15)'),
  dateTo: z.string().optional().describe('ISO8601 date filter, inclusive upper bound (e.g. 2026-03-20)'),
  contextWindow: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('Number of surrounding passages to include per match (like grep -C). Only effective with depth=raw'),
  threadId: z
    .string()
    .optional()
    .describe(
      'Filter results to a specific conversation. Document mode returns its digest; message mode returns distinct readable message hits. Omit in message mode for global readable conversations. For full messages, use get_thread_context.',
    ),
  dimension: z
    .enum(['project', 'global', 'library', 'collection', 'all'])
    .optional()
    .describe(
      'Knowledge dimension: project (default, local docs), library (all registered collections incl. external), collection (specific collections via collections param), all (DEPRECATED legacy alias for project+global — use library or collection for multi-collection search)',
    ),
  collections: z
    .string()
    .optional()
    .describe(
      'Comma-separated collection IDs to search (e.g. "world:lexander,global:methods"). Only effective with dimension=collection',
    ),
  since: z
    .string()
    .optional()
    .describe('Lower time bound: 7d, 24h or an ISO date. Without a query it is the recent browse window (default 7d).'),
  kinds: z
    .array(z.string().min(1).max(40))
    .max(12)
    .optional()
    .describe(
      'Document kinds (feature/decision/architecture/lesson/plan/phase/discussion/research); intersected with scope.',
    ),
  graphDepth: z
    .number()
    .int()
    .min(1)
    .max(3)
    .optional()
    .describe('Graph group only: relation depth for an exact anchor (default 1).'),
  graphRelations: z
    .array(z.enum(GRAPH_RELATION_TYPES))
    .optional()
    .describe('Graph group only: relation types to follow (wikilink/doc_link/feature_ref/related_to). Omit = all.'),
  continueGroup: z
    .enum(['messages', 'graph', 'matters', 'recent'])
    .optional()
    .describe(
      "Reads this one group alone: no docs, no other group, no shared wait budget. Pass a returned next.arguments unchanged, or set it on a first call (same query and that group's parameters) when only this group is needed. Not needed for the usual find.",
    ),
  explain: z
    .boolean()
    .optional()
    .describe('When true, include rankingFactors (bm25Score, consumptionPrior, mmrPenalty) on each result'),
  intent: z
    .enum(['topk', 'coverage'])
    .optional()
    .describe(
      'Search intent: topk (default, ranked list) or coverage (exhaustive multi-scope search with coverage matrix output). Use coverage for "哪些/所有/历史上" style source-map queries.',
    ),
  coverage_offset: z
    .number()
    .int()
    .min(0)
    .max(49)
    .optional()
    .describe(
      'Continuation offset from a truncated coverage response drill pointer. Only effective with intent=coverage.',
    ),
  include_expansion: z
    .boolean()
    .optional()
    .describe(
      'F256 Phase B: Include expansion hints ("Related directions") in topk results. Default true. Set false to suppress.',
    ),
};

export interface EvidenceToolCallExtra {
  signal?: AbortSignal;
}

type SearchEvidenceInput = {
  query?: string | undefined;
  matterCursor?: string | undefined;
  continueGroup?: GroupName | undefined;
  since?: string | undefined;
  kinds?: string[] | undefined;
  graphDepth?: number | undefined;
  graphRelations?: string[] | undefined;
} & Omit<DocsSearchInput, 'query'>;

/** F332 find unification: docs, messages, graph, matters and recent groups behind the one find entry (memory-find.ts). */
export async function handleSearchEvidence(
  input: SearchEvidenceInput,
  extra?: EvidenceToolCallExtra,
): Promise<ToolResult> {
  const defined = <T extends Record<string, unknown>>(value: T) =>
    Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
  return runFind(
    defined({
      query: input.query,
      limit: input.limit,
      scope: input.scope,
      resultUnit: input.resultUnit,
      dimension: input.dimension,
      threadId: input.threadId,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      since: input.since,
      kinds: input.kinds,
      coverage_offset: input.coverage_offset,
      matterCursor: input.matterCursor,
      continueGroup: input.continueGroup,
      mode: input.mode,
      messageSort: input.messageSort,
      agentKeyCatId: input.agentKeyCatId,
      graphDepth: input.graphDepth,
      graphRelations: input.graphRelations,
    }),
    (query, options) =>
      searchDocuments(
        {
          ...input,
          query,
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
          ...(options.dateFrom ? { dateFrom: options.dateFrom } : {}),
        },
        extra,
        options,
      ),
    extra?.signal,
  );
}

type DocsSearchInput = {
  query: string;
  resultUnit?: 'document' | 'message';
  messageSort?: 'time' | 'relevance';
  agentKeyCatId?: string;
  limit?: number | undefined;
  scope?: string | undefined;
  mode?: string | undefined;
  depth?: string | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  contextWindow?: number | undefined;
  threadId?: string | undefined;
  dimension?: string | undefined;
  collections?: string | undefined;
  explain?: boolean | undefined;
  intent?: 'topk' | 'coverage' | undefined;
  coverage_offset?: number | undefined;
  include_expansion?: boolean | undefined;
};

async function searchDocuments(
  input: DocsSearchInput,
  extra: EvidenceToolCallExtra | undefined,
  options: DocsGroupOptions,
): Promise<ToolResult> {
  if (input.resultUnit === 'message') {
    const params = messageSearchParams(input);
    return callbackGet('/api/callbacks/search-evidence', params, { agentKeyCatId: input.agentKeyCatId });
  }
  const { dimension = 'project' } = input;
  const params = new URLSearchParams({ q: input.query });
  if (input.limit != null) params.set('limit', String(input.limit));
  if (input.scope) params.set('scope', input.scope);
  if (input.mode) params.set('mode', input.mode);
  if (input.depth) params.set('depth', input.depth);
  if (input.dateFrom) params.set('dateFrom', input.dateFrom);
  if (input.dateTo) params.set('dateTo', input.dateTo);
  if (input.contextWindow != null) params.set('contextWindow', String(input.contextWindow));
  if (input.threadId) params.set('threadId', input.threadId);
  const currentThreadId = resolveInvocationEnv('CAT_CAFE_THREAD_ID')?.trim();
  if (currentThreadId) params.set('currentThreadId', currentThreadId);
  params.set('dimension', dimension);
  if (input.collections) params.set('collections', input.collections);
  if (input.explain) params.set('explain', 'true');
  if (input.intent) params.set('intent', input.intent);
  if (input.coverage_offset != null) params.set('coverage_offset', String(input.coverage_offset));
  if (input.include_expansion === false) params.set('include_expansion', 'false');

  const url = `${resolveApiUrl()}/api/evidence/search?${params.toString()}`;
  const queryLabel = JSON.stringify(input.query);
  const outerDeadlineSignal =
    input.intent === 'coverage' ? AbortSignal.timeout(COVERAGE_OUTER_HTTP_BUDGET_MS) : undefined;
  const requestSignal =
    outerDeadlineSignal && extra?.signal
      ? AbortSignal.any([outerDeadlineSignal, extra.signal])
      : (outerDeadlineSignal ?? extra?.signal);

  try {
    const userId = resolveInvocationEnv('CAT_CAFE_USER_ID')?.trim();
    const internalHeaders: Record<string, string> = {};
    if (userId) internalHeaders['x-cat-cafe-user'] = userId;
    if (currentThreadId) internalHeaders['x-cat-cafe-thread-id'] = currentThreadId;
    const { invocationId, callbackToken } = resolveInvocationCredentials();
    if (invocationId && callbackToken) {
      internalHeaders['x-invocation-id'] = invocationId;
      internalHeaders['x-callback-token'] = callbackToken;
    }
    const response = await invocationFetch(url, {
      headers: Object.keys(internalHeaders).length > 0 ? internalHeaders : undefined,
      signal: requestSignal,
    });

    if (!response.ok) {
      const text = await response.text();
      console.error(
        `[cat-cafe-search-evidence] HTTP error ${response.status} for ${url}\n  query=${queryLabel}\n  body=${text.slice(0, 500)}`,
      );
      if (input.intent === 'coverage' && response.status === 408) {
        return recallErrorResult(
          `Coverage search failed for ${queryLabel}: outer HTTP 408; the upstream request was cancelled or aborted.`,
          'Retry with a narrower scope (docs or threads) or a narrower query; inspect coverage stage telemetry if it repeats.',
        );
      }
      return recallErrorResult(
        `Evidence search failed for ${queryLabel} (${response.status}): ${text}`,
        'Evidence search failed before results were returned. Check the API error and retry after fixing the service.',
        input.intent === 'coverage' ? undefined : transportErrorExpansionHealth(),
      );
    }

    // F200 HW-1: intent=coverage returns CoverageSearchResult (different shape from topk)
    if (input.intent === 'coverage') {
      const coverage = (await response.json()) as CoverageToolData;
      return renderCoverageToolResponse(coverage, input, queryLabel, await options.charBudget());
    }

    const data = (await response.json()) as {
      results: Array<{
        title: string;
        anchor: string;
        snippet: string;
        matchRank: 'high' | 'mid' | 'low';
        rank?: number;
        relevance?: RecallPreviewItem['relevance'];
        retrievalScore?: number;
        sourceType: string;
        status?: string;
        authority?: string;
        updatedAt?: string;
        boostSource?: string[];
        matchReason?: string;
        entityMatches?: EvidenceEntityMatch[];
        entityMatchesOmitted?: number;
        entityMatchesDrillUnavailable?: string;
        passagesOmitted?: number;
        drillDown?: EvidenceDrillDown;
        readRef?: ReadRef;
        sourcePath?: string;
        rankingFactors?: { bm25Score?: number; consumptionPrior?: number; mmrPenalty?: number };
        suggestedAction?: SuggestedCrossPostAction;
        passages?: Array<{
          docAnchor?: string;
          passageId: string;
          content: string;
          speaker?: string;
          createdAt?: string;
          threadId?: string;
          messageId?: string;
          context?: Array<{
            docAnchor?: string;
            passageId: string;
            content: string;
            speaker?: string;
            createdAt?: string;
            threadId?: string;
            messageId?: string;
          }>;
        }>;
      }>;
      degraded: boolean;
      degradeReason?: string;
      effectiveMode?: 'lexical' | 'semantic' | 'hybrid';
      variantId?: string;
      sourceProjection?: {
        state: string;
        publicationRef?: string;
        indexedVersion?: string;
        observedVersion?: string;
        pendingPaths?: number;
        lastSuccessAt?: string;
      };
      filterExecution?: {
        requestedThreadId: string;
        executedThreadId: string;
        outcome: 'matched' | 'authoritative_empty' | 'degraded_empty';
      };
      /** F256 Phase B: expansion hints from TopkExpansionService */
      expansionHints?: Array<{
        anchor: string;
        title: string;
        kind: string;
        sourcePath?: string;
        targetRef: ExpansionHintTargetRef;
        provenance?: { source: string; via: string; edgeStrength: string };
      }>;
      /** F256 Wave 1b: expansion health funnel metadata */
      expansionMeta?: ExpansionFunnelMeta;
      response?: {
        truncated: boolean;
        omittedEntityMatches: number;
        omittedPassages: number;
        omittedExpansionHints: number;
      };
    };

    const sourceBanner = data.sourceProjection
      ? `Source projection (${data.sourceProjection.publicationRef ?? 'unknown ref'}, observed at ${data.sourceProjection.lastSuccessAt ?? 'unknown'}): ${data.sourceProjection.state} · indexed:${data.sourceProjection.indexedVersion ?? 'unknown'} · observed:${data.sourceProjection.observedVersion ?? 'unknown'}${data.sourceProjection.pendingPaths != null ? ' · pending:' + data.sourceProjection.pendingPaths : ''}${data.sourceProjection.state !== 'up_to_date' ? '. Results may omit published changes; no result does not prove no source exists.' : ''}`
      : undefined;
    const degradedBanner = formatDegradedBanner(data.degraded, data.degradeReason, data.effectiveMode);

    // Keep search-depth telemetry for measurement; the retired query-count nudge is not model-facing.
    searchCount++;
    const docHitsForTelemetry = data.results.filter(
      (r) => hasRelevanceEvidence(r) && DOC_SOURCE_TYPES.has(r.sourceType),
    );
    console.error(
      `[cat-cafe-search-depth] ${JSON.stringify({
        metric: 'search_depth',
        searchCount,
        resultCount: data.results.length,
        docHitCount: docHitsForTelemetry.length,
        scope: input.scope ?? 'all',
        mode: input.mode ?? 'lexical',
      })}`,
    );

    if (data.results.length === 0) {
      const noResultMsg = `${EVIDENCE_RESULT_MARKER} No results found for: ${input.query}`;
      const filterExecutionLine = formatThreadFilterExecution(data.filterExecution);
      const nudge = composeMemoryNavigationNudge(data); // F188 AC-F3 + KD-7
      const coverageNudge = composeCoverageIntentNudge(input.query);
      const parts = [
        sourceBanner,
        degradedBanner,
        noResultMsg,
        filterExecutionLine,
        nudge,
        coverageNudge,
        formatRecallMeta({
          resultStatus: 'no_results',
          resultCount: 0,
          degraded: data.degraded,
          ...(data.degradeReason ? { degradeReason: data.degradeReason } : {}),
          ...(data.expansionMeta ? { expansionFunnel: data.expansionMeta } : {}),
          readNextHint:
            'No docs results. Rephrase or broaden, pass an exact anchor, or omit query to browse recent items.',
        }),
      ].filter(Boolean);
      return successResult(parts.join('\n\n'));
    }

    const lines: string[] = [];
    if (sourceBanner) lines.push(sourceBanner);
    if (degradedBanner) {
      lines.push(degradedBanner);
      lines.push('');
    }

    lines.push(
      `${EVIDENCE_RESULT_MARKER} Found ${data.results.length} result(s) for ${queryLabel}${
        data.variantId ? ` [variant=${data.variantId}]` : ''
      }:`,
    );
    lines.push('');
    const filterExecutionLine = formatThreadFilterExecution(data.filterExecution);
    if (filterExecutionLine) {
      lines.push(filterExecutionLine);
      lines.push('');
    }

    for (const r of data.results) {
      lines.push(
        `[rank:${r.rank ?? r.matchRank} · relevance:${r.relevance?.state ?? 'unknown'} · authority:${r.authority ?? 'unknown'} · updated:${r.updatedAt ?? 'unknown'}] ${r.title}`,
      );
      lines.push(`  anchor: ${r.anchor}`);
      lines.push(`  type: ${r.sourceType}`);
      if (r.status) lines.push(`  status: ${r.status}`);
      // F200 HW-4 根因②b: stable machine line so deriveSearchEvidence can
      // pair a path-based shell/Read consumption back to this candidate.
      if (r.sourcePath) lines.push(`  sourcePath: ${r.sourcePath}`);
      if (r.authority) {
        lines.push(`  authority: ${r.authority}`);
      }
      if (r.retrievalScore != null) {
        lines.push(`  retrievalScore: ${r.retrievalScore}`);
      }
      if (r.boostSource && r.boostSource.length > 0 && !r.boostSource.every((s) => s === 'legacy')) {
        lines.push(`  boost: ${r.boostSource.join(', ')}`);
      }
      if (r.matchReason) {
        lines.push(`  match: ${r.matchReason}`);
      }
      if (r.entityMatches && r.entityMatches.length > 0) {
        for (const entityMatch of r.entityMatches) {
          lines.push(...formatEntityMatchLines(entityMatch));
        }
      }
      if (r.entityMatchesOmitted) {
        lines.push(
          `  entityMatches omitted: ${r.entityMatchesOmitted}; derived appendix is not pageable; open the source anchor for original evidence.`,
        );
      }
      if (r.readRef) lines.push(`  readRef: ${JSON.stringify(r.readRef)}`);
      else if (r.drillDown) {
        lines.push(...formatDrillDownLines(r.drillDown));
      }
      if (r.suggestedAction) {
        lines.push(...formatSuggestedCrossPostActionLines(r.suggestedAction, { indent: '  ', detailIndent: '    ' }));
      }
      if (r.rankingFactors) {
        const factors = Object.entries(r.rankingFactors)
          .filter(([, v]) => v != null)
          .map(([k, v]) => `${k}=${typeof v === 'number' ? v.toFixed(3) : v}`)
          .join(', ');
        if (factors) lines.push(`  ranking: ${factors}`);
      }
      const snippet = r.snippet.length > 200 ? `${r.snippet.slice(0, 200)}...` : r.snippet;
      lines.push(`  > ${snippet.replace(/\n/g, ' ')}`);
      // AC-I9: show passage-level detail when depth=raw
      if (r.passages && r.passages.length > 0) {
        lines.push('  passages:');
        for (const p of r.passages) {
          const speaker = p.speaker ?? '?';
          const ts = p.createdAt ? ` (${p.createdAt})` : '';
          const text = p.content.length > 150 ? `${p.content.slice(0, 150)}...` : p.content;
          lines.push(`    [${p.passageId}] ${speaker}${ts}: ${text.replace(/\n/g, ' ')}`);
          if (p.context && p.context.length > 0) {
            for (const c of p.context) {
              const cs = c.speaker ?? '?';
              const ct = c.createdAt ? ` (${c.createdAt})` : '';
              const cx = c.content.length > 120 ? `${c.content.slice(0, 120)}...` : c.content;
              lines.push(`      ~ ${cs}${ct}: ${cx.replace(/\n/g, ' ')}`);
            }
          }
        }
      }
      lines.push('');
    }

    const docHits = data.results.filter((r) => hasRelevanceEvidence(r) && DOC_SOURCE_TYPES.has(r.sourceType));

    // F188 Phase F AC-F3 + KD-7: deterministic nudge on low-hit (no high/mid doc anchors)
    const nudgeText = composeMemoryNavigationNudge(data);

    // Hook F-1: Read reminder for high/mid match-rank doc anchors (F177 Phase F). It repeats anchors already
    // listed above, so a find response beside other groups may drop it before any result detail.
    const reminderStart = lines.length;
    if (docHits.length > 0) {
      lines.push(`📌 有文本匹配依据的候选 ${docHits.length} 个（仍需读源核对）：`);
      for (const d of docHits) {
        lines.push(`   - ${d.anchor}`);
      }
      lines.push('   建议：直接 Read，不要止步摘要。摘要是索引，不是答案。');
      lines.push('');
    }
    const reminderEnd = lines.length;

    // F256 Phase B: expansion hints — "Related directions" block
    if (data.expansionHints && data.expansionHints.length > 0) {
      lines.push('📎 Related directions:');
      for (const hint of data.expansionHints) {
        const source = hint.provenance?.source ?? '';
        const via = hint.provenance?.via ?? '';
        // AC-B2: provenance visible — show source type + via trace (砚砚 review P2)
        const strength = hint.provenance?.edgeStrength;
        const prov =
          source && via
            ? ` [${source}: ${via}]${strength ? ` [edgeStrength:${strength}]` : ''}`
            : via
              ? ` (${via})`
              : '';
        lines.push(`   - ${hint.anchor}: ${hint.title}${prov}`);
      }
      lines.push('');
    }
    if (nudgeText) {
      lines.push(nudgeText);
      lines.push('');
    }

    const coverageNudge = composeCoverageIntentNudge(input.query);
    if (coverageNudge) {
      lines.push(coverageNudge);
      lines.push('');
    }

    lines.push(
      formatRecallMeta({
        resultStatus: 'counted',
        resultCount: data.results.length,
        degraded: data.degraded,
        ...(data.degradeReason ? { degradeReason: data.degradeReason } : {}),
        previewItems: data.results.slice(0, 3).map(toRecallPreviewItem),
        readNextHint:
          docHits.length > 0
            ? `Read text-supported candidates and verify applicability: ${docHits.map((d) => d.anchor).join(', ')}`
            : 'Relevance is unknown; read candidate sources, pass an exact anchor, or narrow the query.',
        // F256 Wave 1b: expansion health funnel for telemetry correlation
        ...(data.expansionMeta ? { expansionFunnel: data.expansionMeta } : {}),
      }),
    );

    const rendered = lines.join('\n');
    const charBudget = Math.min(TOPK_TOOL_RESPONSE_CHAR_BUDGET, await options.charBudget());
    if (rendered.length <= charBudget) return successResult(rendered);
    // Beside other find groups: the page the docs-only budget returns keeps every result and its detail; only the
    // duplicate anchor reminder gives way before the bounded projection is considered.
    if (rendered.length <= TOPK_TOOL_RESPONSE_CHAR_BUDGET && reminderEnd > reminderStart) {
      const lean = [...lines.slice(0, reminderStart), ...lines.slice(reminderEnd)].join('\n');
      if (lean.length <= charBudget) return successResult(lean);
    }
    return successResult(
      [
        sourceBanner,
        renderCompactTopkResponse(data.results, queryLabel, data.degraded, (sourceBanner?.length ?? 0) + 1, charBudget),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
    console.error(
      `[cat-cafe-search-evidence] fetch threw for ${url}\n  query=${queryLabel}\n  err=${message}\n  cause=${JSON.stringify(cause)}\n  stack=${stack?.split('\n').slice(0, 5).join('\n')}`,
    );
    if (input.intent === 'coverage' && requestSignal?.aborted) {
      return recallErrorResult(
        `Coverage search request was cancelled or aborted before results were returned for ${queryLabel}: ${message}`,
        'Retry with a narrower scope (docs or threads) or inspect coverage stage telemetry for the stalled stage.',
      );
    }
    return recallErrorResult(
      `Evidence search request failed for ${queryLabel}: ${message}`,
      'Evidence search request failed before results were returned. Check API connectivity and retry.',
      input.intent === 'coverage' ? undefined : transportErrorExpansionHealth(),
    );
  }
}

function recallErrorResult(message: string, readNextHint: string, expansionFunnel?: ExpansionFunnelMeta): ToolResult {
  return errorResult(
    [
      message,
      formatRecallMeta({
        resultStatus: 'error',
        resultCount: null,
        readNextHint,
        ...(expansionFunnel ? { expansionFunnel } : {}),
      }),
    ].join('\n'),
  );
}

function transportErrorExpansionHealth(): ExpansionFunnelMeta {
  return {
    schemaVersion: 1,
    cohort: 'natural_topk',
    sourceRevision: EXPANSION_HEALTH_SOURCE_REVISION,
    eligible: false,
    gateReason: 'transport_error',
    followupWindow: { maxToolDistance: 20, maxWallClockMs: 300_000 },
    attempted: false,
    keyword: { probed: 0, added: 0, deduped: 0 },
    sourceThread: { probed: 0, added: 0, deduped: 0 },
    conventionEdge: { attempted: false, added: 0, deduped: 0, staleSkipped: 0 },
    presented: 0,
    hints: [],
  };
}

function toRecallPreviewItem(result: {
  title: string;
  anchor: string;
  snippet: string;
  matchRank: RecallMatchRank;
  rank?: number;
  relevance?: RecallPreviewItem['relevance'];
  authority?: string;
  updatedAt?: string;
}): RecallPreviewItem {
  return {
    title: result.title,
    anchor: result.anchor,
    matchRank: result.matchRank,
    ...(result.rank != null ? { rank: result.rank } : {}),
    ...(result.relevance ? { relevance: result.relevance } : {}),
    ...(result.authority ? { authority: result.authority } : {}),
    ...(result.updatedAt ? { updatedAt: result.updatedAt } : {}),
    snippet: result.snippet.length > 160 ? `${result.snippet.slice(0, 160)}...` : result.snippet,
  };
}

/**
 * F188 Phase F AC-F3 (KD-7): deterministic nudge to alternate memory entries.
 * Triggered on:
 *   - no_results (results length 0)
 *   - low match-rank hits (no high/mid doc anchors among results)
 *
 * Replaces PostToolUse hook (KD-7 v1 strategy). FM-5 measures effectiveness:
 * if猫 ignores nudge AND falls back to Bash grep, nudge has failed.
 */
function hasRelevanceEvidence(result: { relevance?: { state: string } }): boolean {
  return ['exact_anchor', 'exact_title', 'phrase'].includes(result.relevance?.state ?? 'unknown');
}

function composeMemoryNavigationNudge(data: {
  results: Array<{ matchRank: string; sourceType: string; relevance?: { state: string } }>;
}): string | null {
  if (data.results.length === 0) {
    return [
      '🧭 Memory navigation — no docs match for this clue:',
      '  • rephrase or broaden; an exact anchor (F186 / ADR-019) also returns its graph relations',
      '  • omit query to browse recent items; many angles → memory-search-best-practices skill',
    ].join('\n');
  }
  const hasHighOrMidDocHit = data.results.some((r) => hasRelevanceEvidence(r) && DOC_SOURCE_TYPES.has(r.sourceType));
  if (!hasHighOrMidDocHit) {
    return [
      '🧭 Memory navigation — relevance unknown for these docs:',
      '  • read a candidate source before relying on it; an exact anchor shows its graph relations',
      '  • omit query to browse recent items; many angles → memory-search-best-practices skill',
    ].join('\n');
  }
  return null;
}

function formatDegradedBanner(
  degraded: boolean,
  degradeReason?: string,
  effectiveMode?: 'lexical' | 'semantic' | 'hybrid',
): string | null {
  if (!degraded) return null;
  // Kept for legacy/web contract compatibility; F209 Phase A no longer emits this reason in production.
  if (degradeReason === 'raw_lexical_only') {
    const modeNote = effectiveMode ? ` (effectiveMode=${effectiveMode})` : '';
    return `[DEGRADED] depth=raw currently uses lexical retrieval only${modeNote}`;
  }
  if (degradeReason === 'passage_embedding_unavailable') {
    const modeNote = effectiveMode ? ` (effectiveMode=${effectiveMode})` : '';
    return `[DEGRADED] raw passage embeddings unavailable; fell back to lexical retrieval${modeNote}`;
  }
  if (degradeReason === 'passage_vector_search_error') {
    const modeNote = effectiveMode ? ` (effectiveMode=${effectiveMode})` : '';
    return `[DEGRADED] raw passage vector search failed; fell back to lexical retrieval${modeNote}`;
  }
  return '[DEGRADED] Evidence store error — results may be incomplete';
}

function formatThreadFilterExecution(
  execution:
    | {
        requestedThreadId: string;
        executedThreadId: string;
        outcome: 'matched' | 'authoritative_empty' | 'degraded_empty';
      }
    | undefined,
): string | null {
  if (!execution) return null;
  const outcome =
    execution.outcome === 'authoritative_empty'
      ? 'authoritative empty'
      : execution.outcome === 'degraded_empty'
        ? 'degraded empty'
        : 'matched';
  return `🔒 Thread filter executed: ${execution.executedThreadId} (${outcome})`;
}

function formatEntityMatchLines(match: EvidenceEntityMatch): string[] {
  const details = [
    match.type ? `type=${match.type}` : null,
    match.canonicalName ? `canonicalName=${match.canonicalName}` : null,
    match.matchedAlias ? `matchedAlias=${match.matchedAlias}` : null,
    match.surface ? `surface=${match.surface}` : null,
    match.source ? `source=${match.source}` : null,
    match.docAnchor ? `docAnchor=${match.docAnchor}` : null,
    match.passageId ? `passageId=${match.passageId}` : null,
  ].filter(Boolean);
  const lines = [`  entity: ${match.entityId}${details.length > 0 ? ` (${details.join(', ')})` : ''}`];

  if (match.why) {
    lines.push(`    why: ${match.why}`);
  }

  const provenance = (match.provenance ?? [])
    .map((p) => [p.source, p.anchor, p.note, p.date].filter(Boolean).join(' / '))
    .filter(Boolean);
  if (provenance.length > 0) {
    lines.push(`    provenance: ${provenance.join('; ')}`);
  }

  return lines;
}

function boundTopkField(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

function renderCompactTopkResponse(
  results: Array<{
    title: string;
    anchor: string;
    snippet: string;
    matchRank: string;
    rank?: number;
    relevance?: RecallPreviewItem['relevance'];
    sourceType: string;
    authority?: string;
    updatedAt?: string;
    sourcePath?: string;
    drillDown?: EvidenceDrillDown;
    readRef?: ReadRef;
    entityMatches?: EvidenceEntityMatch[];
    entityMatchesOmitted?: number;
    passages?: Array<unknown>;
    passagesOmitted?: number;
  }>,
  queryLabel: string,
  degraded: boolean,
  reservedChars = 0,
  charBudget = TOPK_TOOL_RESPONSE_CHAR_BUDGET,
): string {
  const lines = [
    `${EVIDENCE_RESULT_MARKER} Found ${results.length} result(s) for ${boundTopkField(queryLabel, 220)} [bounded topk]:`,
    `⚠️ Search detail exceeded the ${charBudget.toLocaleString('en-US')}-character envelope; ranked source references remain visible.`,
    '',
  ];
  for (const result of results) {
    lines.push(
      `[rank:${result.rank ?? result.matchRank} · relevance:${result.relevance?.state ?? 'unknown'} · authority:${boundTopkField(result.authority ?? 'unknown', 80)} · updated:${boundTopkField(result.updatedAt ?? 'unknown', 80)}] ${boundTopkField(result.title, 140)}`,
      `  anchor: ${boundTopkField(result.anchor, 300)}`,
      `  type: ${boundTopkField(result.sourceType, 60)}`,
    );
    if (result.sourcePath) lines.push(`  sourcePath: ${boundTopkField(result.sourcePath, 300)}`);
    if (result.anchor.length > 300 || (result.sourcePath?.length ?? 0) > 300) {
      lines.push('  sourceReferenceTruncated: true; exact reference unavailable in this compact projection.');
    }
    if (result.readRef) lines.push(`  readRef: ${JSON.stringify(result.readRef)}`);
    else if (result.drillDown) {
      const drill = JSON.stringify(result.drillDown);
      lines.push(
        drill.length <= 500
          ? `  drillDown: ${drill}`
          : '  drillUnavailable: exact drill hint exceeded this bounded projection; open the source anchor.',
      );
    }
    const omittedEntities = (result.entityMatches?.length ?? 0) + (result.entityMatchesOmitted ?? 0);
    if (omittedEntities > 0) {
      lines.push(
        `  entityMatches omitted: ${omittedEntities}; derived appendix is not pageable; open the source anchor for original evidence.`,
      );
    }
    const omittedPassages = (result.passages?.length ?? 0) + (result.passagesOmitted ?? 0);
    if (omittedPassages > 0) lines.push(`  passages omitted: ${omittedPassages}; open the source anchor.`);
    lines.push(`  > ${boundTopkField(result.snippet.replace(/\n/g, ' '), 170)}`, '');
  }
  lines.push(
    formatRecallMeta({
      resultStatus: 'counted',
      resultCount: results.length,
      degraded,
      truncated: true,
      readNextHint: 'Open the listed source anchors. Derived entity-match appendix has no direct continuation.',
    }),
  );
  const text = lines.join('\n');
  if (text.length + reservedChars > charBudget) {
    throw new Error('Topk source reference projection exceeds the declared response budget');
  }
  return text;
}

function formatDrillDownLines(drillDown: EvidenceDrillDown): string[] {
  const ref = readRefFromDrillDown(drillDown);
  if (ref) return [`  readRef: ${JSON.stringify(ref)}`];
  const params = Object.entries(drillDown.params ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
  const lines = [`  drillDown: ${drillDown.tool}${params ? ` (${params})` : ''}`];
  if (drillDown.hint) {
    lines.push(`    hint: ${drillDown.hint}`);
  }
  return lines;
}

export const evidenceTools = [
  // The original read remains first and retains its read-only governance certificate.
  defineMcpTool({
    name: 'cat_cafe_search_evidence',
    description:
      'Find project knowledge, earlier messages, graph relations, matter pages or recent items from one clue. ' +
      'Use when: you have a sentence, term or exact anchor (F186, ADR-019) to look up ("以前聊过 / 找回旧消息 / 有没有相关经验"), want recent activity (omit query), or need a bounded coverage/source map. ' +
      'NOT for: opening a known source (pass its readRef to cat_cafe_read_memory), raw messages of a known thread (get_thread_context), or diaries/events/person cards (their own entries). ' +
      "Output: groups run in parallel on the same input, each with its own status (ok/no_results/not_covered/deferred/failed/timeout), range and continuation. With a query: docs = document and thread-digest evidence (mode lexical by default); messages = distinct canonical messages (hybrid by default) with their match evidence; graph = an exact anchor's subgraph (graphDepth 1-3, graphRelations) or candidate anchors with match reasons; matters = the whole query matched literally in matter titles/descriptions (up to 200 characters, never cut). Without a query: recent = the recent index by time (since, default 7d; scope with kinds; scope=trajectories) plus the matter directory. scope, dimension, threadId, dateFrom/dateTo/since and kinds narrow every group; a group that cannot keep one reports not_covered instead of widening. Explicit resultUnit=document|message keeps that one original search. Pass next.arguments (matterCursor or continueGroup) unchanged: they reopen one group alone; continueGroup on a first call reads one already-known group alone. Read-only: no read receipt, card or preparation event. " +
      'MESSAGE CONTRACT: resultUnit=message returns distinct canonical messages through authenticated callback access, with matched query terms or semantic-retrieval evidence, not supported verdicts. messageSort=relevance (default) returns a relevance-ranked page and stops at the admitted page plus one witness; explicit messageSort=time orders the first 32 admitted relevance sources by canonical time. Incomplete time windows report actual coverage. Caller-supplied user/source IDs are ignored. ' +
      'To answer with clickable original sources, read them in full, select exact quotations and reasons, then attach them through the ordinary reply (create_rich_block kind:"sources", or post_message searchAnswer). ' +
      'GOTCHA: rank/matchRank are position only, never relevance or trust; relevance states observed exact-anchor/title/phrase evidence or unknown; semantic similarity is not confirmation; recent items are ordered by time, not relevance. No result or a stale sourceProjection does not prove absence. One query is not exhaustive: for "哪些/所有/历史上" source maps use intent=coverage with docs + threads searched separately, following the memory-search-best-practices skill. ' +
      'CONTRACTS: query max 2,000 characters; overlong input fails validation instead of being truncated. threadId is enforced at the response boundary and empty results state whether the filter was authoritative or degraded. Coverage executes the caller scope exactly; coverage limit has max 20; latency is bounded (the 15s API deadline returns an explicit partial result); serialized output has a declared budget with explicit truncation and a coverage_offset continuation pointer. All groups together stay within 24k characters without dropping the docs page; omitted derived entity explanations report their count while source anchors remain readable. ' +
      'Docs cover features, ADRs, architecture maps, plans and lessons; scope=threads gives discussion process. Session drill-down: list_session_chain / read_session_digest / read_session_events / read_invocation_detail.',
    operation: {
      kind: 'single',
      action: 'read',
      inputSchema: searchEvidenceInputSchema,
      closedSelectors: [
        { field: 'mode', role: 'read-strategy', evidenceRef: 'architecture-cell:mcp-surface-governance' },
      ],
      boundary: {
        risk: { level: 'read', openWorld: true },
        authorizationPaths: [
          {
            principal: 'local-operator',
            credentialSource: 'local-process',
            scope: { kind: 'local-runtime' },
            enforcementRef: 'file:packages/api/src/routes/evidence.ts',
          },
          {
            principal: 'invocation-cat',
            credentialSource: 'callback-principal',
            scope: { kind: 'owner-private' },
            enforcementRef: 'file:packages/api/src/routes/callback-memory-routes.ts',
          },
          {
            principal: 'agent-key-cat',
            credentialSource: 'agent-key',
            scope: { kind: 'owner-private' },
            enforcementRef: 'file:packages/api/src/routes/callback-memory-routes.ts',
          },
        ],
      },
    },
    implementation: bindMcpImplementation(
      'module:./tools/evidence-tools.js#handleSearchEvidence',
      handleSearchEvidence,
    ),
    policy: {
      resourceFamily: 'evidence-navigation',
      activeState: 'canonical',
      schemaDelivery: { policy: 'always-visible', evidenceRef: 'file:packages/mcp-server/src/tools/evidence-tools.ts' },
      runtimeProfiles: [
        'full',
        'readonly',
        'desktop:fable-phase0',
        'desktop:cloud-pro-phase0',
        'desktop:live-companion',
      ],
      owner: { domainCell: 'architecture-cell:mcp-surface-governance', surface: 'mcp-surface-governance' },
      standaloneReason: {
        disposition: 'consolidation-candidate',
        kind: 'same-resource-lifecycle',
        evidenceRef: 'file:packages/mcp-server/src/tools/evidence-tools.ts',
      },
      cognitiveEntryPoints: [{ kind: 'tool-description', ref: 'file:packages/mcp-server/src/tools/evidence-tools.ts' }],
      verification: [
        { kind: 'test', ref: 'test:packages/mcp-server/test/message-search-tools.test.js' },
        { kind: 'test', ref: 'test:packages/api/test/message-search-routes.test.js' },
        { kind: 'guard', ref: 'test:packages/mcp-server/test/tool-governance-read-selectors.test.js' },
      ],
    },
  }),
] as const;
