import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { normalizeMcpToolName } from '../../../cats/services/tool-usage/normalize-mcp-tool-name.js';
import type { WatcherBackfillCandidateMeta, WatcherBackfillExecutionRecord } from './backfill-watcher-matter-types.js';

export interface ToolUseMatterItem {
  itemId?: string;
  requestId?: string;
  operation?: string;
  matterId?: string;
  summary?: string;
  description?: string;
  resultOutcome?: 'succeeded' | 'failed';
  resultTime?: number;
  resultRequestId?: string;
  resultMatterId?: string;
  resultRevision?: number;
}

export interface LinkedToolUseCall {
  base: string;
  toolUseId: string | undefined;
  invocationId: string | undefined;
  eventTime: number | undefined;
  items: ToolUseMatterItem[];
  matchedResult: boolean;
}

const REQUEST_ID_JSON_RE = /"requestId"\s*:\s*"([^"]+)"/gu;
const ERROR_MARKER_RE = /\b(request_conflict|stale_revision|not_available|invalid_source)\b/u;
const DIRECT_MATTER_WRITE_TOOLS = new Set([
  'write_memory_matter',
  'create_memory_matter',
  'append_memory_matter',
  'edit_memory_matter',
  'correct_memory_matter',
  'retire_memory_matter',
]);
const MAX_TOOL_USE_LEAD_MS = 60_000;
const MAX_TOOL_RESULT_LAG_MS = 30_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Codex MCP tool_result strings often carry a header line like `mcp:server/tool (completed)\n{...}`. */
function parseEmbeddedJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const direct = parseJsonSafe(raw);
  if (direct !== null) return direct;
  const newlineObj = raw.indexOf('\n{');
  if (newlineObj >= 0) {
    const embedded = parseJsonSafe(raw.slice(newlineObj + 1));
    if (embedded !== null) return embedded;
  }
  return null;
}

function isMatterWriteTool(base: string): boolean {
  return base === 'remember' || DIRECT_MATTER_WRITE_TOOLS.has(base);
}

function deterministicRememberRequestId(
  ownerUserId: string,
  catId: string,
  threadId: string,
  clientRequestId: string,
  itemId: string,
): string {
  const groupId = `remember_${createHash('sha256')
    .update(JSON.stringify([ownerUserId, catId, threadId, clientRequestId]))
    .digest('hex')
    .slice(0, 32)}`;
  return `${groupId}:${itemId}`;
}

function payloadMetadata(
  payload: Record<string, unknown>,
): Pick<ToolUseMatterItem, 'operation' | 'matterId' | 'summary' | 'description'> {
  return {
    ...(typeof payload.operation === 'string' && payload.operation ? { operation: payload.operation } : {}),
    ...(typeof payload.matterId === 'string' && payload.matterId ? { matterId: payload.matterId } : {}),
    ...(typeof payload.summary === 'string' && payload.summary.trim() ? { summary: payload.summary.trim() } : {}),
    ...(typeof payload.description === 'string' && payload.description.trim()
      ? { description: payload.description.trim() }
      : {}),
  };
}

/** Match remember-original-submission.ts:31 strictly: generate default requestId ONLY when payload.requestId is absent. */
function extractMatterItemFromRemember(
  ownerUserId: string,
  catId: string,
  threadId: string,
  clientRequestId: string,
  item: unknown,
): ToolUseMatterItem | null {
  if (!isRecord(item) || item.target !== 'matter') return null;
  const itemId = typeof item.itemId === 'string' && item.itemId ? item.itemId : undefined;
  const payload = isRecord(item.payload) ? item.payload : undefined;
  let requestId: string | undefined;
  if (payload && payload.requestId !== undefined) {
    requestId = typeof payload.requestId === 'string' && payload.requestId ? payload.requestId : undefined;
  } else if (clientRequestId && itemId) {
    requestId = deterministicRememberRequestId(ownerUserId, catId, threadId, clientRequestId, itemId);
  }
  return {
    ...(itemId ? { itemId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(payload ? payloadMetadata(payload) : {}),
  };
}

function extractToolUseItems(
  ownerUserId: string,
  catId: string,
  threadId: string,
  base: string,
  rawToolInput: unknown,
): ToolUseMatterItem[] {
  const rawInput = typeof rawToolInput === 'string' ? parseJsonSafe(rawToolInput) : rawToolInput;
  if (!isRecord(rawInput)) return [];
  if (base === 'remember') {
    const clientRequestId = typeof rawInput.clientRequestId === 'string' ? rawInput.clientRequestId : '';
    const items = Array.isArray(rawInput.items) ? rawInput.items : [];
    return items
      .map((item) => extractMatterItemFromRemember(ownerUserId, catId, threadId, clientRequestId, item))
      .filter((item): item is ToolUseMatterItem => item !== null);
  }
  if (!DIRECT_MATTER_WRITE_TOOLS.has(base)) return [];
  const requestId = typeof rawInput.requestId === 'string' && rawInput.requestId ? rawInput.requestId : undefined;
  return [{ ...(requestId ? { requestId } : {}), ...payloadMetadata(rawInput) }];
}

function isResultErrorObject(obj: Record<string, unknown>): boolean {
  if (obj.error) return true;
  if (isRecord(obj.result) && obj.result.error) return true;
  if (typeof obj.statusCode === 'number' && obj.statusCode >= 400) return true;
  if (obj.ok === false) return true;
  return obj.status === 'error' || obj.outcome === 'error';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function extractResultSuccessFields(entry: Record<string, unknown>): {
  requestId?: string;
  matterId?: string;
  revision?: number;
} {
  const inner = isRecord(entry.result) ? entry.result : entry;
  const writeRef = isRecord(inner.writeRef) ? inner.writeRef : undefined;
  const matter = isRecord(inner.matter) ? inner.matter : undefined;
  const requestId = nonEmptyString(writeRef?.requestId) ?? nonEmptyString(inner.requestId);
  const matterId = nonEmptyString(matter?.matterId);
  const revision =
    typeof writeRef?.revision === 'number'
      ? writeRef.revision
      : typeof matter?.revision === 'number'
        ? matter.revision
        : undefined;
  return {
    ...(requestId ? { requestId } : {}),
    ...(matterId ? { matterId } : {}),
    ...(revision !== undefined ? { revision } : {}),
  };
}

function markCallOutcome(
  items: readonly ToolUseMatterItem[],
  outcome: 'succeeded' | 'failed',
  resultTime: number | undefined,
  fields?: { requestId?: string; matterId?: string; revision?: number },
): void {
  for (const item of items) {
    item.resultOutcome = outcome;
    item.resultTime = resultTime;
    if (fields?.requestId) item.resultRequestId = fields.requestId;
    if (fields?.matterId) item.resultMatterId = fields.matterId;
    if (fields?.revision !== undefined) item.resultRevision = fields.revision;
  }
}

function applyBatchToolResult(
  call: LinkedToolUseCall,
  results: readonly unknown[],
  resultTime: number | undefined,
): void {
  for (const rawEntry of results) {
    if (!isRecord(rawEntry)) continue;
    const itemId = nonEmptyString(rawEntry.itemId);
    const fields = extractResultSuccessFields(rawEntry);
    const matched = call.items.find(
      (item) =>
        (itemId && item.itemId === itemId) ||
        (fields.requestId && item.requestId === fields.requestId) ||
        (call.items.length === 1 && rawEntry.target === 'matter'),
    );
    if (!matched) continue;
    if (isResultErrorObject(rawEntry)) {
      markCallOutcome([matched], 'failed', resultTime);
    } else {
      markCallOutcome([matched], 'succeeded', resultTime, fields);
    }
  }
}

function applyRawTextToolResult(call: LinkedToolUseCall, content: unknown, resultTime: number | undefined): void {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const looksFailed = ERROR_MARKER_RE.test(text) && !text.includes('"outcome":"applied"');
  const ids = [...new Set([...text.matchAll(REQUEST_ID_JSON_RE)].map((match) => match[1]).filter(Boolean))];
  const fallbackRequestId = !looksFailed && ids.length === 1 ? ids[0] : undefined;
  for (const item of call.items) {
    item.resultOutcome = looksFailed ? 'failed' : 'succeeded';
    item.resultTime = resultTime;
    if (fallbackRequestId && !item.requestId) item.resultRequestId = fallbackRequestId;
  }
}

function applyToolResultToCall(
  call: LinkedToolUseCall,
  event: Record<string, unknown>,
  resultTime: number | undefined,
): void {
  call.matchedResult = true;
  if (event.isError === true || event.toolResultStatus === 'error') {
    markCallOutcome(call.items, 'failed', resultTime);
    return;
  }
  const parsed = parseEmbeddedJson(event.content);
  if (isRecord(parsed) && Array.isArray(parsed.results)) {
    applyBatchToolResult(call, parsed.results, resultTime);
    return;
  }
  if (isRecord(parsed)) {
    const failed = isResultErrorObject(parsed);
    markCallOutcome(
      call.items,
      failed ? 'failed' : 'succeeded',
      resultTime,
      failed ? undefined : extractResultSuccessFields(parsed),
    );
    return;
  }
  applyRawTextToolResult(call, event.content, resultTime);
}

function findMatchingToolUseCall(
  calls: readonly LinkedToolUseCall[],
  base: string,
  toolUseId: string | undefined,
  invocationId: string | undefined,
  resultTime: number | undefined,
): LinkedToolUseCall | undefined {
  if (toolUseId) {
    for (let idx = calls.length - 1; idx >= 0; idx -= 1) {
      if (calls[idx]?.toolUseId === toolUseId) return calls[idx];
    }
  }
  for (let idx = calls.length - 1; idx >= 0; idx -= 1) {
    const candidate = calls[idx];
    if (!candidate || candidate.matchedResult || candidate.base !== base || candidate.invocationId !== invocationId)
      continue;
    if (candidate.eventTime !== undefined && resultTime !== undefined && candidate.eventTime > resultTime) continue;
    return candidate;
  }
  return undefined;
}

function processTranscriptLine(
  line: string,
  ownerUserId: string,
  catId: string,
  threadId: string,
  calls: LinkedToolUseCall[],
): void {
  if (!line.includes('remember') && !line.includes('matter')) return;
  const envelope = parseJsonSafe(line);
  if (!isRecord(envelope) || !isRecord(envelope.event)) return;
  const event = envelope.event;
  const toolName = nonEmptyString(event.toolName);
  if (!toolName) return;
  const base = normalizeMcpToolName(toolName);
  if (!isMatterWriteTool(base)) return;
  const eventTime = typeof envelope.t === 'number' ? envelope.t : undefined;
  const invocationId = nonEmptyString(envelope.invocationId);
  const toolUseId = nonEmptyString(event.toolUseId);
  if (event.type === 'tool_use') {
    const items = extractToolUseItems(ownerUserId, catId, threadId, base, event.toolInput);
    if (items.length > 0) calls.push({ base, toolUseId, invocationId, eventTime, items, matchedResult: false });
  } else if (event.type === 'tool_result') {
    const matched = findMatchingToolUseCall(calls, base, toolUseId, invocationId, eventTime);
    if (matched) applyToolResultToCall(matched, event, eventTime);
  }
}

export async function readLinkedToolUseCalls(
  filePath: string,
  ownerUserId: string,
  catId: string,
  threadId: string,
  onReadError: (error: unknown) => void,
): Promise<LinkedToolUseCall[]> {
  const calls: LinkedToolUseCall[] = [];
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  try {
    for await (const line of rl) {
      processTranscriptLine(line, ownerUserId, catId, threadId, calls);
    }
  } catch (error) {
    onReadError(error);
  } finally {
    rl.close();
  }
  return calls;
}

function executionMatchesTimeBounds(recordedAt: number, execution: WatcherBackfillExecutionRecord | null): boolean {
  if (execution?.startedAt !== undefined && recordedAt < execution.startedAt) return false;
  if (execution?.endedAt !== undefined && recordedAt > execution.endedAt) return false;
  return true;
}

function toolUseMatchesCausalWindow(
  eventTime: number | undefined,
  recordedAt: number,
  execution: WatcherBackfillExecutionRecord | null,
): boolean {
  if (recordedAt <= 0) return true;
  if (!executionMatchesTimeBounds(recordedAt, execution)) return false;
  if (typeof eventTime !== 'number') return execution?.startedAt !== undefined;
  return eventTime <= recordedAt && recordedAt - eventTime <= MAX_TOOL_USE_LEAD_MS;
}

function toolResultMatchesCausalWindow(
  eventTime: number | undefined,
  recordedAt: number,
  execution: WatcherBackfillExecutionRecord | null,
): boolean {
  if (recordedAt <= 0) return true;
  if (!executionMatchesTimeBounds(recordedAt, execution)) return false;
  if (typeof eventTime !== 'number') return execution?.startedAt !== undefined;
  return eventTime >= recordedAt && eventTime - recordedAt <= MAX_TOOL_RESULT_LAG_MS;
}

function itemMatchesCandidatePayload(item: ToolUseMatterItem, candidate: WatcherBackfillCandidateMeta): boolean {
  if (item.operation && item.operation !== candidate.operation) return false;
  if (item.matterId && item.matterId !== candidate.matterId) return false;
  if (item.resultMatterId && item.resultMatterId !== candidate.matterId) return false;
  if (item.resultRevision !== undefined && item.resultRevision !== candidate.revision) return false;
  if (
    item.summary &&
    candidate.entrySummaries.length > 0 &&
    !candidate.entrySummaries.some((summary) => summary.trim() === item.summary)
  ) {
    return false;
  }
  if (
    item.description &&
    candidate.descriptionAfter !== undefined &&
    candidate.descriptionAfter.trim() !== item.description
  ) {
    return false;
  }
  return true;
}

export function linkedItemEstablishesCausality(
  call: LinkedToolUseCall,
  item: ToolUseMatterItem,
  candidate: WatcherBackfillCandidateMeta,
  execution: WatcherBackfillExecutionRecord | null,
): boolean {
  if (item.resultOutcome === 'failed') return false;
  if (!item.requestId && item.resultOutcome !== 'succeeded') return false;
  if (!toolUseMatchesCausalWindow(call.eventTime, candidate.recordedAt, execution)) return false;
  if (
    item.resultOutcome === 'succeeded' &&
    item.resultTime !== undefined &&
    !toolResultMatchesCausalWindow(item.resultTime, candidate.recordedAt, execution)
  ) {
    return false;
  }
  return itemMatchesCandidatePayload(item, candidate);
}
