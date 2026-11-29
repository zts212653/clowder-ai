import { deriveToolEventResultSummary } from '../../cats/services/tool-usage/derive-result-summary.js';
import { normalizeMcpToolName } from '../../cats/services/tool-usage/normalize-mcp-tool-name.js';
import type { AgentMessage } from '../../cats/services/types.js';

const MAX_TRACKED_QUERIES = 32;
const MAX_TRACKED_REFS = 48;
const MAX_QUERY_CHARS = 300;

export interface PreActionSearchQueryRecord {
  readonly query: string;
  readonly resultCount: number | null;
  readonly resultStatus: string;
  readonly candidateRefs: readonly string[];
}

export interface PreActionReminderToolSnapshot {
  readonly searchEvidenceCount: number;
  readonly searchQueries: readonly PreActionSearchQueryRecord[];
  readonly readMemoryCount: number;
  /** 仅计「搜索返回候选之后发起、且收到成功 tool_result 回执」的去重目标数。 */
  readonly recalledAndOpenedCount: number;
  readonly openedTargets: readonly string[];
  readonly zeroHitQueries: readonly string[];
}

interface PendingSearchCall {
  readonly toolUseId?: string;
  readonly query: string;
  resultCount: number | null;
  resultStatus: string;
  candidateRefs: string[];
  settled: boolean;
}

interface PendingReadCall {
  readonly toolUseId?: string;
  readonly target: string;
  /** 必须在读取发起时该目标已经出现在本轮更早返回的搜索候选里，杜绝先读后搜误计。 */
  readonly matchedPriorSearchCandidate: boolean;
  settled: boolean;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        return (item as { text: string }).text;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function normalizeTargetKey(value: string): string {
  return value.trim().replaceAll('\\', '/');
}

function extractCandidateRefsFromResult(text: string): string[] {
  const refs = new Set<string>();
  for (const match of text.matchAll(/"path"\s*:\s*"([^"]+)"/g)) {
    if (match[1]) refs.add(normalizeTargetKey(match[1]));
  }
  for (const match of text.matchAll(/\bsourcePath:\s*([^\s\n]+)/g)) {
    if (match[1]) refs.add(normalizeTargetKey(match[1]));
  }
  for (const match of text.matchAll(/"matterId"\s*:\s*"([^"]+)"/g)) {
    if (match[1]) refs.add(`matter:${match[1]}`);
  }
  for (const match of text.matchAll(/"messageId"\s*:\s*"([^"]+)"/g)) {
    if (match[1]) refs.add(`message:${match[1]}`);
  }
  return [...refs].slice(0, MAX_TRACKED_REFS);
}

function extractReadMemoryTarget(ref: unknown): string | null {
  if (!ref || typeof ref !== 'object') return null;
  const record = ref as Record<string, unknown>;
  if (record.kind === 'file' && typeof record.path === 'string' && record.path.trim()) {
    return normalizeTargetKey(record.path);
  }
  if (record.kind === 'matter' && typeof record.matterId === 'string' && record.matterId.trim()) {
    return `matter:${record.matterId.trim()}`;
  }
  if (record.kind === 'message' && typeof record.messageId === 'string' && record.messageId.trim()) {
    return `message:${record.messageId.trim()}`;
  }
  if (record.kind === 'cue' && typeof record.handle === 'string' && record.handle.trim()) {
    return `cue:${record.handle.trim()}`;
  }
  if (record.kind === 'profile') {
    return `profile:${typeof record.layer === 'string' ? record.layer : 'default'}`;
  }
  return null;
}

function extractOpenedTarget(toolName: string, toolInput: Record<string, unknown> | undefined): string | null {
  if (!toolInput) return null;
  if (toolName === 'read_memory') return extractReadMemoryTarget(toolInput.ref);
  if (toolName === 'Read' || toolName === 'read_file') {
    const filePath = toolInput.file_path ?? toolInput.path ?? toolInput.Path;
    return typeof filePath === 'string' && filePath.trim() ? normalizeTargetKey(filePath) : null;
  }
  if (toolName === 'get_thread_context') {
    const threadId = toolInput.threadId;
    return typeof threadId === 'string' && threadId.trim() ? `thread:${threadId.trim()}` : null;
  }
  return null;
}

function targetMatchesCandidate(opened: string, candidates: ReadonlySet<string>): boolean {
  if (candidates.has(opened)) return true;
  for (const candidate of candidates) {
    if (candidate.length >= 6 && (opened.endsWith(candidate) || candidate.endsWith(opened))) {
      return true;
    }
  }
  return false;
}

function isSuccessfulReadResult(msg: Pick<AgentMessage, 'content' | 'toolResultStatus'>): boolean {
  if (msg.toolResultStatus === 'error' || msg.toolResultStatus === 'unknown') return false;
  const text = extractTextContent(msg.content).trim();
  if (text.length === 0) return false;
  if (/^(?:Error|ENOENT|EACCES|Encountered error|Callback failed)\b/i.test(text)) return false;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { status?: unknown; error?: unknown; complete?: unknown };
      if (parsed.status === 'not_available' || parsed.status === 'error') return false;
      if (parsed.error !== undefined && parsed.error !== null) return false;
      if (parsed.complete === false && parsed.status !== 'ok') return false;
    } catch {
      // Non-JSON body text is allowed for file reads.
    }
  }
  return true;
}

type PendingIdlessCall =
  | { readonly kind: 'search'; readonly call: PendingSearchCall }
  | { readonly kind: 'read'; readonly call: PendingReadCall }
  | { readonly kind: 'other' };

/**
 * 追踪单轮 invocation 内实际发生的 `search_evidence` 调用与搜索之后的成功打开行为。
 * 严格约束：先搜索命中候选 -> 后发起读取 -> 收到可关联到该次读取的成功 tool_result，才计入 recalledAndOpenedCount。
 */
export class PreActionReminderTurnTracker {
  private readonly searches: PendingSearchCall[] = [];
  private readonly reads: PendingReadCall[] = [];
  private readonly pendingIdlessCalls: PendingIdlessCall[] = [];
  private readonly candidatesSeen = new Set<string>();
  private readonly openedTargets = new Set<string>();
  private readonly recalledAndOpenedTargets = new Set<string>();
  private searchEvidenceCount = 0;
  private readMemoryCount = 0;

  observeToolUse(msg: Pick<AgentMessage, 'toolName' | 'toolUseId' | 'toolInput'>): void {
    if (!msg.toolName) return;
    const normalized = normalizeMcpToolName(msg.toolName);
    const input = msg.toolInput as Record<string, unknown> | undefined;

    if (normalized === 'search_evidence') {
      this.searchEvidenceCount += 1;
      if (this.searches.length < MAX_TRACKED_QUERIES) {
        const rawQuery = typeof input?.query === 'string' ? input.query.trim() : '';
        const call: PendingSearchCall = {
          ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
          query: rawQuery.slice(0, MAX_QUERY_CHARS),
          resultCount: null,
          resultStatus: 'pending',
          candidateRefs: [],
          settled: false,
        };
        this.searches.push(call);
        if (!msg.toolUseId) this.pendingIdlessCalls.push({ kind: 'search', call });
      }
      return;
    }

    if (normalized === 'read_memory') {
      this.readMemoryCount += 1;
    }

    const target = extractOpenedTarget(normalized, input);
    if (target && this.reads.length < MAX_TRACKED_REFS) {
      const call: PendingReadCall = {
        ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
        target,
        matchedPriorSearchCandidate: targetMatchesCandidate(target, this.candidatesSeen),
        settled: false,
      };
      this.reads.push(call);
      if (!msg.toolUseId) this.pendingIdlessCalls.push({ kind: 'read', call });
      return;
    }

    if (!msg.toolUseId && this.pendingIdlessCalls.length < MAX_TRACKED_REFS * 2) {
      this.pendingIdlessCalls.push({ kind: 'other' });
    }
  }

  observeToolResult(msg: Pick<AgentMessage, 'toolUseId' | 'content' | 'toolResultStatus'>): void {
    if (msg.toolUseId) {
      const searchTarget = this.searches.find((s) => !s.settled && s.toolUseId === msg.toolUseId);
      if (searchTarget) {
        this.settleSearch(searchTarget, msg);
        return;
      }
      const readTarget = this.reads.find((r) => !r.settled && r.toolUseId === msg.toolUseId);
      if (readTarget) {
        this.settleRead(readTarget, msg);
      }
      return;
    }

    const nextIdless = this.pendingIdlessCalls.shift();
    if (!nextIdless || nextIdless.kind === 'other') return;
    if (nextIdless.kind === 'search' && !nextIdless.call.settled) {
      this.settleSearch(nextIdless.call, msg);
    } else if (nextIdless.kind === 'read' && !nextIdless.call.settled) {
      this.settleRead(nextIdless.call, msg);
    }
  }

  private settleSearch(target: PendingSearchCall, msg: Pick<AgentMessage, 'content' | 'toolResultStatus'>): void {
    target.settled = true;
    const summary = deriveToolEventResultSummary('search_evidence', {
      content: msg.content,
      toolResultStatus: msg.toolResultStatus,
    });
    target.resultStatus = typeof summary.resultStatus === 'string' ? summary.resultStatus : 'unknown';
    target.resultCount = typeof summary.resultCount === 'number' ? summary.resultCount : null;

    const text = extractTextContent(msg.content);
    const refs = extractCandidateRefsFromResult(text);
    target.candidateRefs = refs;
    for (const ref of refs) {
      if (this.candidatesSeen.size < MAX_TRACKED_REFS * 2) this.candidatesSeen.add(ref);
    }
  }

  private settleRead(target: PendingReadCall, msg: Pick<AgentMessage, 'content' | 'toolResultStatus'>): void {
    target.settled = true;
    if (!isSuccessfulReadResult(msg)) return;
    if (this.openedTargets.size < MAX_TRACKED_REFS) {
      this.openedTargets.add(target.target);
    }
    if (target.matchedPriorSearchCandidate) {
      this.recalledAndOpenedTargets.add(target.target);
    }
  }

  snapshot(): PreActionReminderToolSnapshot {
    const searchQueries: PreActionSearchQueryRecord[] = this.searches.map((s) => ({
      query: s.query,
      resultCount: s.resultCount,
      resultStatus: s.resultStatus,
      candidateRefs: s.candidateRefs,
    }));
    const zeroHitQueries = searchQueries
      .filter((s) => s.query.length > 0 && (s.resultStatus === 'no_results' || s.resultCount === 0))
      .map((s) => s.query);

    return {
      searchEvidenceCount: this.searchEvidenceCount,
      searchQueries,
      readMemoryCount: this.readMemoryCount,
      recalledAndOpenedCount: this.recalledAndOpenedTargets.size,
      openedTargets: [...this.openedTargets],
      zeroHitQueries,
    };
  }
}
