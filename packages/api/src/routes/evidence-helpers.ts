import { isAbsolute } from 'node:path';
import {
  EXPANSION_HEALTH_SOURCE_REVISION,
  type ExpansionFunnelMeta,
  type ExpansionHealthGateReason,
  type SuggestedCrossPostAction,
} from '@cat-cafe/shared';
import type { EvidenceEntityMatch, EvidenceSearchItem } from '@clowder-ai/plugin-memory-contract/search';

export type EvidenceDrillDown = NonNullable<EvidenceSearchItem['drillDown']>;

export interface EvidenceFreshness {
  status: 'fresh' | 'stale' | 'unknown';
  checkedAt: string;
  headCommit?: string;
  watermarkCommit?: string;
  reason?: 'commit_match' | 'commit_mismatch' | 'watermark_missing' | 'head_unavailable';
}

export interface EvidenceReimportTrigger {
  status: 'triggered' | 'cooldown' | 'skipped' | 'disabled' | 'failed';
  reason?: string;
  nextAllowedAt?: string;
}

export type EvidenceSourceType =
  | 'decision'
  | 'phase'
  | 'feature'
  | 'architecture'
  | 'lesson'
  | 'research'
  | 'diary'
  | 'knowledge'
  | 'discussion'
  | 'commit';
export type EvidenceMatchRank = 'high' | 'mid' | 'low';
export type EvidenceStatus =
  | 'active'
  | 'done'
  | 'archived'
  | 'review'
  | 'invalidated'
  | 'superseded'
  | 'drifted'
  | 'stale'
  | 'historical'
  | 'retired'
  | 'draft'
  | 'pending'
  | 'published';

export interface EvidenceResult {
  readRef?: import('@cat-cafe/shared').ReadRef;
  title: string;
  anchor: string;
  snippet: string;
  matchRank: EvidenceMatchRank;
  rank?: number;
  sourceHash?: string;
  relevance?: ReturnType<typeof relevanceEvidence>;
  /** F263 AC-A2: retrieval score from the store, never used as direct-hit identity. */
  retrievalScore?: number;
  sourceType: EvidenceSourceType;
  /** F102 Batch 3: knowledge dimension origin — project or global */
  source?: 'project' | 'global';
  status?: EvidenceStatus;
  /** F163 Phase E: document authority — orthogonal to match rank. */
  authority?: string;
  /** Source freshness. Legacy/degraded results may omit it and render as unknown. */
  updatedAt?: string;
  /** F163: boost source attribution — what F163 mechanisms affected this result's ranking */
  boostSource: BoostSource[];
  /** AC-I9: passage-level detail when depth=raw */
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
  /** DF-3: explainability — which field matched (always present) */
  matchReason?: string;
  /** F209 Phase B: entity alias / mention explanation for retrieval-anchor hits */
  entityMatches?: EvidenceEntityMatch[];
  /** Derived explanations omitted to fit the topk envelope; no direct appendix pager exists. */
  entityMatchesOmitted?: number;
  entityMatchesDrillUnavailable?: 'derived-appendix-not-pageable';
  passagesOmitted?: number;
  sourceReferenceTruncated?: boolean;
  /** F209 Phase C: typed bounded reader hint for opening the exact source window */
  drillDown?: EvidenceDrillDown;
  /** F200 HW-4 根因②b (砚砚 P1-2): source file path for path-based
   * consumption match (shell-read / Read). Sourced from evidenceStore
   * search item (interfaces.ts sourcePath); structured chain, not text-parse. */
  sourcePath?: string;
  /** DF-3: explainability — scoring breakdown (only with explain=true) */
  rankingFactors?: { bm25Score?: number; consumptionPrior?: number; mmrPenalty?: number };
  /** F193 Phase E: read-side affordance for cross-thread dispatch. */
  suggestedAction?: SuggestedCrossPostAction;
}

/** F163: Boost source attribution (search-path reranking, not injection) */
export type BoostSource = 'authority_boost' | 'retrieval_rerank' | 'compression_summary' | 'legacy';

/** Map an EvidenceKind (from index) to a display source type */
export function mapKindToSourceType(kind: string): EvidenceSourceType {
  switch (kind) {
    case 'decision':
      return 'decision';
    case 'plan':
      return 'phase';
    case 'feature':
      return 'feature';
    case 'architecture':
      return 'architecture';
    case 'lesson':
      return 'lesson';
    case 'research':
      return 'research';
    case 'diary':
      return 'diary';
    case 'pack-knowledge':
      return 'knowledge';
    case 'session':
    case 'thread':
    case 'discussion':
      return 'discussion';
    default:
      return 'commit';
  }
}

export function sanitizeEvidenceDrillDown(drillDown?: EvidenceDrillDown): EvidenceDrillDown | undefined {
  if (!drillDown) return undefined;
  if (drillDown.tool === 'cat_cafe_read_file_slice') {
    const filePath = drillDown.params.path;
    if (!filePath || isAbsolute(filePath)) return undefined;
  }
  return drillDown;
}

export function rankToMatchRank(rank: number): EvidenceMatchRank {
  if (rank <= 1) return 'high';
  if (rank <= 4) return 'mid';
  return 'low';
}

function normalizeRecallText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function relevanceEvidence(
  item: Pick<EvidenceSearchItem, 'anchor' | 'title' | 'summary' | 'keywords' | 'passages'>,
  query: string,
): { state: 'exact_anchor' | 'exact_title' | 'phrase' | 'unknown' } {
  const q = normalizeRecallText(query);
  if (!q) return { state: 'unknown' };
  const anchor = normalizeRecallText(item.anchor);
  const queryTokens = q.split(/[^\p{L}\p{N}:._/-]+/u);
  if (anchor === q || queryTokens.includes(anchor)) return { state: 'exact_anchor' };
  if (normalizeRecallText(item.title) === q) return { state: 'exact_title' };
  const fields = [
    item.title,
    item.summary ?? '',
    ...(item.keywords ?? []),
    ...(item.passages ?? []).map((p) => p.content),
  ];
  return {
    state: q.length >= 2 && fields.some((text) => normalizeRecallText(text).includes(q)) ? 'phrase' : 'unknown',
  };
}

/** An unavailable expansion has no candidate or attachment to publish. */
export function blockedExpansionHealth(
  gateReason: Exclude<ExpansionHealthGateReason, 'eligible' | 'expansion_error'>,
): ExpansionFunnelMeta {
  return {
    schemaVersion: 1,
    cohort: 'natural_topk',
    sourceRevision: EXPANSION_HEALTH_SOURCE_REVISION,
    eligible: false,
    gateReason,
    followupWindow: { maxToolDistance: 20, maxWallClockMs: 300_000 },
    attempted: false,
    keyword: { probed: 0, added: 0, deduped: 0 },
    sourceThread: { probed: 0, added: 0, deduped: 0 },
    conventionEdge: { attempted: false, added: 0, deduped: 0, staleSkipped: 0 },
    presented: 0,
    hints: [],
  };
}
