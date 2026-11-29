/**
 * derive-result-summary — F188 Phase F (砚砚 三审 P1-1)
 *
 * Extract per-tool result summary fields from tool_result message content.
 * Used by route-serial / route-parallel tool_result handler to merge
 * result-side data back into the event log via ToolEventLog.updateSummary().
 *
 * MCP tool wrappers (evidence-tools; graph_resolve/list_recent until F332 F2 retired them) embed
 * machine-readable result markers in their text output; this parser
 * extracts the structured summary the aggregator needs.
 */

import { parseRecallMetaFromText, stripAppendedRecallMetaBlock } from '@cat-cafe/shared';

import type { AgentMessage } from '../types.js';

export type ResultSummary = Record<string, unknown>;

export function isRecallLookupTool(name: string): boolean {
  return name === 'search_evidence' || name === 'graph_resolve' || name === 'list_recent';
}

/** Only the fields used by the recall ledger and its consumers belong in the summary. */
export function recallToolInputSummary(name: string, input: AgentMessage['toolInput']): ResultSummary {
  const fields = name === 'list_recent' ? ['since', 'scope'] : ['query', 'mode', 'scope'];
  const summary: ResultSummary = {};
  for (const field of fields) {
    const value = input?.[field];
    if (typeof value === 'string' && value.trim()) summary[field] = value;
  }
  return summary;
}

export function deriveToolEventResultSummary(
  normalizedName: string,
  message: Pick<AgentMessage, 'content' | 'toolInput' | 'toolResultStatus'>,
): ResultSummary {
  if (!isRecallLookupTool(normalizedName)) return deriveResultSummary(normalizedName, message.content);
  const input = recallToolInputSummary(normalizedName, message.toolInput);
  const result = deriveResultSummary(normalizedName, message.content);
  const status = result.resultStatus;
  if (message.toolResultStatus === 'error' && status !== 'overflow') {
    const resultStatus = status === 'timeout' || status === 'cancelled' ? status : 'error';
    return {
      ...input,
      resultStatus,
      resultCount: null,
      isError: true,
      ...(result._f200HasPrivateHits === true ? { _f200HasPrivateHits: true } : {}),
    };
  }
  return {
    ...input,
    ...(Object.keys(result).length ? result : { resultStatus: 'parser_miss' }),
  };
}

/**
 * Parse tool_result content (string OR structured array). Returns the fields
 * relevant to AC-F10 metrics for the given normalized tool name.
 */
export function deriveResultSummary(normalizedToolName: string, content: unknown): ResultSummary {
  const text = extractText(content);
  if (!text) return {};

  switch (normalizedToolName) {
    case 'search_evidence':
      return withGenericErrorFallback(deriveSearchEvidence(text), text);
    case 'graph_resolve':
      return withGenericErrorFallback(deriveGraphResolve(text), text);
    case 'list_recent':
      return withGenericErrorFallback(deriveListRecent(text), text);
    case 'command_execution':
      return withGenericErrorFallback(deriveCommandExecution(text), text);
    case 'propose_person_memory':
      return derivePersonMemoryProposalResult(text);
    case 'record_proactive_memory_abstention':
      return deriveProactiveMemoryAbstentionResult(text);
    case 'remember':
      return deriveRememberResult(text);
    default:
      return deriveGenericError(text) ?? {};
  }
}

function derivePersonMemoryProposalResult(text: string): ResultSummary {
  if (/^Person-memory proposal was NOT created:/i.test(text.trim())) {
    return { isError: true, errorMessage: text.trim() };
  }
  const genericError = deriveGenericError(text);
  if (genericError) return genericError;
  const value = parseExactJsonRecord(text, ['candidateId', 'deduped', 'messageId', 'replacesProposalId', 'status']);
  if (!value) return {};
  if (typeof value.candidateId !== 'string' || typeof value.messageId !== 'string') return {};
  if (value.status !== 'pending_approval' && value.status !== 'not_now') return {};
  if (value.deduped !== undefined && typeof value.deduped !== 'boolean') return {};
  if (value.replacesProposalId !== undefined && typeof value.replacesProposalId !== 'string') return {};
  return { proactiveMemoryOutcome: 'proposal_submitted' };
}

function deriveProactiveMemoryAbstentionResult(text: string): ResultSummary {
  const genericError = deriveGenericError(text);
  if (genericError) return genericError;
  const value = parseExactJsonRecord(text, ['status']);
  if (value?.status !== 'recorded') return {};
  return { proactiveMemoryOutcome: 'abstention_recorded' };
}

/**
 * cat_cafe_remember forwards each item to its original route (2026-11-13 the per-kind tools left the
 * cat surface). Only accepted person / person_defer / person_abstain rows become proactive-memory
 * outcomes, keyed by itemId so the evaluator can read the matching item payload.
 */
function deriveRememberResult(text: string): ResultSummary {
  // A refused row carries its own `error`; only a non-JSON callback failure is a tool error.
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return deriveGenericError(text) ?? {};
  }
  const results = body && typeof body === 'object' ? (body as { results?: unknown }).results : undefined;
  if (!Array.isArray(results)) return {};
  const outcomes = results.flatMap((row) => {
    const outcome = rememberRowOutcome(row);
    return outcome ? [outcome] : [];
  });
  return outcomes.length > 0 ? { proactiveMemoryOutcomes: outcomes } : {};
}

function rememberRowOutcome(row: unknown): { itemId: string; outcome: string } | null {
  if (!row || typeof row !== 'object') return null;
  const { itemId, target, statusCode, result } = row as Record<string, unknown>;
  if (typeof itemId !== 'string' || typeof statusCode !== 'number' || statusCode < 200 || statusCode >= 300)
    return null;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const value = result as Record<string, unknown>;
  if (target === 'person') {
    const summary = derivePersonMemoryProposalResult(JSON.stringify(value));
    return summary.proactiveMemoryOutcome === 'proposal_submitted' ? { itemId, outcome: 'proposal_submitted' } : null;
  }
  if (target === 'person_defer')
    return typeof value.receiptId === 'string' && typeof value.status === 'string' && value.status !== 'stale_ignored'
      ? { itemId, outcome: 'deferred_receipt_recorded' }
      : null;
  if (target === 'person_abstain')
    return value.status === 'recorded' ? { itemId, outcome: 'abstention_recorded' } : null;
  return null;
}

function parseExactJsonRecord(text: string, allowedKeys: readonly string[]): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const allowed = new Set(allowedKeys);
    if (Object.keys(record).some((key) => !allowed.has(key))) return null;
    return record;
  } catch {
    return null;
  }
}

function withGenericErrorFallback(summary: ResultSummary, text: string): ResultSummary {
  const genericError = deriveGenericError(text);
  if (summary.resultStatus === 'error' && genericError) {
    return { ...summary, ...genericError, resultStatus: 'error' };
  }
  if (Object.keys(summary).length > 0) return summary;
  return genericError ? { ...genericError, resultStatus: 'error' } : {};
}

function deriveGenericError(text: string): ResultSummary | null {
  const message = stripRecallMeta(text).trim();
  if (!message) return null;
  if (!GENERIC_ERROR_PATTERN.test(message)) return null;
  return { isError: true, errorMessage: message };
}

const GENERIC_ERROR_PATTERN =
  /^(?:error:|callback failed|callback request failed|refused:|access denied:|.*\bfailed\b|.*\berror\b|.*\brejected\b)/i;

function stripRecallMeta(text: string): string {
  return stripAppendedRecallMetaBlock(text);
}

function deriveCommandExecution(text: string): ResultSummary {
  const summary: ResultSummary = {};
  const lines = text.split('\n');
  let outputStart = 0;
  const command = readMatch(lines, outputStart, /^command:\s*(.+)$/);
  if (command) {
    summary.command = command;
    outputStart += 1;
  }
  const status = readMatch(lines, outputStart, /^status:\s*(.+)$/);
  if (status) {
    summary.status = status;
    outputStart += 1;
  }
  const exitCode = readMatch(lines, outputStart, /^exit_code:\s*(-?\d+)$/);
  if (exitCode !== undefined) {
    summary.exitCode = Number.parseInt(exitCode, 10);
    outputStart += 1;
  }
  const stdout = lines.slice(outputStart).join('\n').trimEnd();
  if (stdout) summary.stdout = stdout;
  return summary;
}

function readMatch(lines: readonly string[], index: number, pattern: RegExp): string | undefined {
  const line = lines[index];
  if (line === undefined) return undefined;
  return pattern.exec(line)?.[1];
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object' && 'text' in c && typeof (c as { text: unknown }).text === 'string') {
          return (c as { text: string }).text;
        }
        return '';
      })
      .join('\n');
  }
  return '';
}

/**
 * F332 find: beside other find groups a coverage page may use compact rows — one `rows: anchor [matchType] [fields]`
 * header, then `  anchor: <anchor> [matchType:x] [values]` per row, where a sourcePath equal to the anchor is "=".
 * Returns a reader of one row block's sourcePath so the same original Read still pairs with its candidate.
 */
function compactCoverageSourcePathReader(text: string): (block: string, anchor: string) => string | undefined {
  const header = /^rows: anchor \[matchType\] \[([^\]]*)\]/m.exec(text);
  const index = header ? header[1]!.split(', ').indexOf('sourcePath') : -1;
  if (index < 0) return () => undefined;
  return (block, anchor) => {
    const row = /^\s+anchor:\s+\S+ \[matchType:[^\]]+\] (\[.*\])$/m.exec(block)?.[1];
    if (!row) return undefined;
    try {
      const value = (JSON.parse(row) as unknown[])[index];
      if (value === '=') return anchor;
      return typeof value === 'string' && value ? value : undefined;
    } catch {
      return undefined;
    }
  };
}

/** The Codex transformer prefixes an MCP result's text with `mcp:server/tool (completed)`. */
const CODEX_MCP_RESULT_LABEL = /^mcp:\S+ \(completed\)\n/;

type JsonResultItem = { threadId?: unknown; messageId?: unknown; anchor?: unknown };

/** What a search result must name to be read later: a message (thread + id) or a document anchor. */
function jsonResultTarget(item: unknown, index: number) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  const { threadId, messageId, anchor } = item as JsonResultItem;
  const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
  if (text(threadId) && text(messageId)) {
    return { anchor: `message:${threadId}:${messageId}`, rank: index, threadId, messageId, docKind: 'message' };
  }
  return text(anchor) ? { anchor, rank: index } : null;
}

/**
 * `search_evidence` can answer with a bare `{ results: [...] }` JSON body: resultUnit=message
 * (MessageSearchResponse) and the older callback shape. The MCP contract keeps the message wire
 * parseable JSON, so it carries no `<recall-meta>`; read the count from the body itself.
 *
 * Every result must name what a later read would open — a message, or an anchored document —
 * and becomes one read target at its original rank: a coarser target (the whole thread) would
 * credit reads that never touched the hit, and a result with no target would count as searched
 * but unreadable. A list with any unreadable result is not counted by guess.
 */
function deriveJsonResultsBody(text: string): ResultSummary | null {
  const json = text.replace(CODEX_MCP_RESULT_LABEL, '').trimStart();
  if (!json.startsWith('{')) return null;
  type Degradation = { degraded?: unknown; degradeReason?: unknown };
  let body: Degradation & { results?: unknown; meta?: Degradation };
  try {
    body = JSON.parse(json);
  } catch {
    return null;
  }
  const results = body.results;
  if (!Array.isArray(results)) return null;
  const targets = results.map(jsonResultTarget);
  if (targets.some((target) => target === null)) return null;

  const summary: ResultSummary = {
    resultStatus: results.length > 0 ? 'counted' : 'no_results',
    resultCount: results.length,
  };
  // MessageSearchResponse reports degradation under `meta`; the older callback shape at the top level.
  const degradation = body.meta?.degraded === true ? body.meta : body;
  if (degradation.degraded === true) {
    summary.degraded = true;
    if (typeof degradation.degradeReason === 'string' && degradation.degradeReason) {
      summary.degradeReason = degradation.degradeReason;
    }
  }
  const seen = new Set<string>();
  const unique = (targets as NonNullable<(typeof targets)[number]>[]).filter(({ anchor }) => {
    if (seen.has(anchor)) return false;
    seen.add(anchor);
    return true;
  });
  if (unique.length > 0) summary._f200Candidates = unique;
  return summary;
}

function deriveSearchEvidence(text: string): ResultSummary {
  const jsonResults = deriveJsonResultsBody(text);
  if (jsonResults) return jsonResults;
  const meta = parseRecallMetaFromText(text);
  const summary: ResultSummary = meta ? { ...meta } : {};
  const hasStructuredResultCount = hasOwnResultCount(meta);
  // "Found N result(s)" or "No results found"
  const found = /Found\s+(\d+)\s+result/i.exec(text);
  const empty = /No results found/i.test(text);
  if (!hasStructuredResultCount && summary.resultCount == null && empty) {
    summary.resultCount = 0;
    summary.topScore = null;
  } else if (!hasStructuredResultCount && summary.resultCount == null && found?.[1]) {
    summary.resultCount = Number.parseInt(found[1], 10);
  }
  if (summary.resultStatus == null) {
    if (empty || summary.resultCount === 0) summary.resultStatus = 'no_results';
    else if (summary.resultCount != null) summary.resultStatus = 'counted';
  }
  // Phase F nudge marker (composeMemoryNavigationNudge): "🧭 Memory navigation"
  if (text.includes('🧭 Memory navigation')) {
    summary.nudgeEmitted = true;
  } else if (summary.resultCount != null) {
    summary.nudgeEmitted = false;
  }
  // Historical telemetry field: read rank from the structured preview first,
  // then accept both the current match header and legacy bare-rank header.
  const structuredTopRank = meta?.previewItems?.[0]?.matchRank;
  const firstHit = /\[(?:match:)?(high|mid|low)(?:\s+·[^\]]*)?\]/.exec(text);
  const topRank = structuredTopRank ?? firstHit?.[1];
  if (topRank) summary.topConfidence = topRank;

  // F200: extract per-result candidates (anchor + docKind + sourcePath).
  // HW-4 根因②b (砚砚 P1-2): block-scoped so the optional sourcePath/type
  // lines pair to their own anchor instead of a global regex drifting
  // across result blocks when sourcePath is absent on some results.
  const f200Cands: Array<{ anchor: string; rank: number; docKind?: string; sourcePath?: string }> = [];
  const compactSourcePath = compactCoverageSourcePathReader(text);
  const anchorMatches = [...text.matchAll(/^\s+anchor:\s+(\S+)/gm)];
  for (let i = 0; i < anchorMatches.length; i++) {
    const anchor = anchorMatches[i]![1]!;
    const blockStart = anchorMatches[i]!.index ?? 0;
    const blockEnd = i + 1 < anchorMatches.length ? (anchorMatches[i + 1]!.index ?? text.length) : text.length;
    const block = text.slice(blockStart, blockEnd);
    const docKind = /^\s+type:\s+(\S+)/m.exec(block)?.[1];
    const sourcePath = /^\s+sourcePath:\s+(\S+)/m.exec(block)?.[1] ?? compactSourcePath(block, anchor);
    f200Cands.push({ anchor, rank: f200Cands.length, docKind, ...(sourcePath ? { sourcePath } : {}) });
  }
  if (f200Cands.length > 0) summary._f200Candidates = f200Cands;

  if (/\[redacted\s+—\s+\w+\s+collection\]/i.test(text)) {
    summary._f200HasPrivateHits = true;
  }

  return summary;
}

function deriveGraphResolve(text: string): ResultSummary {
  const meta = parseRecallMetaFromText(text);
  const summary: ResultSummary = meta ? { ...meta } : {};
  const hasStructuredResultCount = hasOwnResultCount(meta);
  // Candidate list mode: "Candidates for ... (N matches ..."
  const candidates = /Candidates\s+for\s+.+?\((\d+)\s+match/i.exec(text);
  if (candidates?.[1]) {
    summary.candidateCount = Number.parseInt(candidates[1], 10);
    // Parse ranked anchors: [0] F167 / [1] world:lexander:dragon / [2] docs/decisions/019
    // 砚砚 cloud P2: broaden from `[A-Za-z][\w.-]+` to include `:` and `/` so
    // multi-segment anchors aren't truncated (FM-2 selection linking depends on
    // exact-string match against centerAnchor).
    const ranked: string[] = [];
    const anchorRe = /\[\d+\]\s+([\w.:/-]+)/g;
    let m: RegExpExecArray | null;
    m = anchorRe.exec(text);
    while (m !== null) {
      if (m[1]) ranked.push(m[1]);
      m = anchorRe.exec(text);
    }
    if (ranked.length > 0) summary.rankedCandidateAnchors = ranked;

    // F200: extract candidates with docKind from candidate list
    const f200Cands: Array<{ anchor: string; rank: number; docKind?: string }> = [];
    const candDetailRe = /\[(\d+)\]\s+([\w.:/-]+)\s+—\s+.+\n\s+kind=(\S+)/g;
    let cm: RegExpExecArray | null;
    cm = candDetailRe.exec(text);
    while (cm !== null) {
      f200Cands.push({ anchor: cm[2]!, rank: Number.parseInt(cm[1]!, 10), docKind: cm[3] });
      cm = candDetailRe.exec(text);
    }
    if (f200Cands.length > 0) summary._f200Candidates = f200Cands;
  }
  // Graph subgraph mode: "Graph for \"X\":  N nodes, M edges (depth=D)"
  const graph = /Graph\s+for\s+"([^"]+)":\s+(\d+)\s+nodes,\s+(\d+)\s+edges/i.exec(text);
  if (graph) {
    summary.centerAnchor = graph[1];
    summary.nodeCount = Number.parseInt(graph[2]!, 10);
    summary.edgeCount = Number.parseInt(graph[3]!, 10);
    summary.candidateCount = 1;
    summary.selectedCandidateIndex = 0;
    summary.selectedAnchor = graph[1];
    // F200: center anchor + neighbor anchors from edges as candidates
    const center = graph[1]!;
    const f200Cands: Array<{ anchor: string; rank: number; docKind?: string }> = [{ anchor: center, rank: 0 }];
    // F200: extract traversed edges for Phase C edge weights
    const f200Edges: Array<{ from: string; to: string; relation: string }> = [];
    const edgeRe = /([\w.:/-]+)\s+-\[(\w+)\]->\s+([\w.:/-]+)/g;
    let em: RegExpExecArray | null;
    em = edgeRe.exec(text);
    while (em !== null) {
      f200Edges.push({ from: em[1]!, to: em[3]!, relation: em[2]! });
      em = edgeRe.exec(text);
    }
    if (f200Edges.length > 0) {
      summary._f200Edges = f200Edges;
      const seen = new Set([center]);
      for (const edge of f200Edges) {
        for (const anchor of [edge.from, edge.to]) {
          if (!seen.has(anchor)) {
            seen.add(anchor);
            f200Cands.push({ anchor, rank: f200Cands.length });
          }
        }
      }
    }
    summary._f200Candidates = f200Cands;
  }
  // No-match
  if (/No graph node found/i.test(text)) {
    summary.candidateCount = 0;
  }
  if (!hasStructuredResultCount && summary.resultCount == null && typeof summary.candidateCount === 'number') {
    summary.resultCount = summary.candidateCount;
  }
  if (summary.resultStatus == null) {
    if (summary.candidateCount === 0) summary.resultStatus = 'no_results';
    else if (summary.candidateCount != null || summary.nodeCount != null) summary.resultStatus = 'counted';
  }
  return summary;
}

function deriveListRecent(text: string): ResultSummary {
  const meta = parseRecallMetaFromText(text);
  const summary: ResultSummary = meta ? { ...meta } : {};
  const hasStructuredResultCount = hasOwnResultCount(meta);
  // "Recent items (last 7d): N found"
  const m = /Recent\s+items\s+\(last\s+(\S+)\):\s+(\d+)\s+found/i.exec(text);
  if (m?.[1]) summary.since = m[1];
  if (!hasStructuredResultCount && summary.resultCount == null && m?.[2]) {
    summary.resultCount = Number.parseInt(m[2], 10);
  }
  if (summary.resultStatus == null && summary.resultCount != null) {
    summary.resultStatus = summary.resultCount === 0 ? 'no_results' : 'counted';
  }

  // F200: extract candidates from recent items
  const f200Cands: Array<{ anchor: string; rank: number; docKind?: string }> = [];
  const itemRe = /\|\s+([\w.:/-]+)\s+—\s+.+?\((\w+)\)/g;
  let rm: RegExpExecArray | null;
  rm = itemRe.exec(text);
  while (rm !== null) {
    f200Cands.push({ anchor: rm[1]!, rank: f200Cands.length, docKind: rm[2] });
    rm = itemRe.exec(text);
  }
  if (f200Cands.length > 0) summary._f200Candidates = f200Cands;

  return summary;
}

function hasOwnResultCount(meta: { resultCount?: number | null } | null): boolean {
  return meta != null && Object.hasOwn(meta, 'resultCount');
}
