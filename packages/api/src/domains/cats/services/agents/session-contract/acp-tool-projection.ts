import type { CatId } from '@cat-cafe/shared';
import { formatRecallMeta } from '@cat-cafe/shared';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { isRecallLookupTool, recallToolInputSummary } from '../../tool-usage/derive-result-summary.js';
import { normalizeMcpToolName } from '../../tool-usage/normalize-mcp-tool-name.js';
import type { AgentMessage, MessageMetadata } from '../../types.js';
import type { AcpSessionState } from './acp-event-projection.js';

const log = createModuleLogger('acp-tool-events');
export interface AcpToolSnapshot {
  source: 'mcp' | 'host_cli';
  name?: string;
  input?: Record<string, unknown>;
  payload: NonNullable<AgentMessage['toolRawPayload']>;
}

/** Optional update fields replace previous values; raw null/omission means unchanged. */
function mergeSnapshot(inner: Record<string, unknown>, previous?: AcpToolSnapshot): AcpToolSnapshot {
  const meta = inner._meta as { is_mcp_tool_call?: boolean } | undefined;
  const snapshot: AcpToolSnapshot = {
    ...previous,
    source: previous?.source ?? (meta?.is_mcp_tool_call === true ? 'mcp' : 'host_cli'),
    payload: { ...previous?.payload },
  };
  const name = [inner.name, inner.toolName, inner.tool_name].find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  if (name !== undefined) snapshot.name = name;
  else if (snapshot.name === undefined && typeof inner.title === 'string' && inner.title.length > 0)
    snapshot.name = inner.title;
  const input = [inner.rawInput, inner.toolInput, inner.input, inner.tool_input].find((value) => value != null);
  if (input !== undefined) {
    snapshot.input = isRecord(input) ? input : { rawInput: input };
    snapshot.payload.rawInput = input;
  }
  if (inner.content != null) snapshot.payload.content = inner.content;
  if (inner.rawOutput != null) snapshot.payload.rawOutput = inner.rawOutput;
  return snapshot;
}

export function transformAcpToolEvent(
  inner: Record<string, unknown>,
  catId: CatId,
  metadata: MessageMetadata,
  timestamp: number,
  state?: AcpSessionState,
): AgentMessage | AgentMessage[] | null {
  const id = typeof inner.toolCallId === 'string' && inner.toolCallId.length > 0 ? inner.toolCallId : undefined;
  const previous = id ? state?.toolCallsByCallId.get(id) : undefined;
  if (previous === null) return null;
  const snapshot = mergeSnapshot(inner, previous);
  if (!snapshot.name && !previous && inner.sessionUpdate === 'tool_call') {
    log.warn({ toolCallId: id, keys: Object.keys(inner) }, 'ACP tool name unavailable');
  }
  const toolUse: AgentMessage = {
    type: 'tool_use',
    catId,
    metadata,
    timestamp,
    ...(id ? { toolUseId: id } : {}),
    toolSource: snapshot.source,
    ...(snapshot.name !== undefined ? { toolName: snapshot.name } : {}),
    ...(snapshot.input !== undefined ? { toolInput: snapshot.input } : {}),
    ...(Object.keys(snapshot.payload).length ? { toolRawPayload: snapshot.payload } : {}),
  };
  const cancelled = inner.status === 'cancelled';
  const final = inner.status === 'completed' || inner.status === 'failed' || cancelled;
  if (!final) {
    if (state && id) state.toolCallsByCallId.set(id, snapshot);
    if (previous && id) {
      const name = normalizeMcpToolName(snapshot.name);
      if (snapshot.input === previous.input || !isRecallLookupTool(name)) return null;
      const input = recallToolInputSummary(name, snapshot.input);
      const priorInput = recallToolInputSummary(name, previous.input);
      if (!Object.keys(input).some((field) => input[field] !== priorInput[field])) return null;
      return { type: 'recall_input_update', catId, timestamp, toolUseId: id, toolName: name, toolInput: input };
    }
    return toolUse;
  }
  const result: AgentMessage = {
    type: 'tool_result',
    catId,
    metadata,
    timestamp,
    ...(id ? { toolUseId: id } : {}),
    toolSource: snapshot.source,
    ...(snapshot.name !== undefined ? { toolName: snapshot.name } : {}),
    ...(snapshot.input !== undefined ? { toolInput: snapshot.input } : {}),
    content:
      cancelled && snapshot.name && isRecallLookupTool(normalizeMcpToolName(snapshot.name))
        ? formatRecallMeta({ resultStatus: 'cancelled', resultCount: null })
        : toolResultText(snapshot.payload) || legacyToolResultText(inner),
    toolResultStatus: cancelled ? 'unknown' : inner.status === 'failed' ? 'error' : 'ok',
    ...(Object.keys(snapshot.payload).length ? { toolRawPayload: snapshot.payload } : {}),
  };
  if (state && id) state.toolCallsByCallId.set(id, null);
  // Orphan final observations still produce a pair, with no fabricated name or ID.
  return previous ? result : [toolUse, result];
}

/** A known prompt termination ends the Host's wait for its still-open recall calls. */
export function* settlePendingAcpRecalls(
  state: AcpSessionState,
  catId: CatId,
  metadata: MessageMetadata,
  resultStatus: 'timeout' | 'cancelled',
): Iterable<AgentMessage> {
  for (const [toolUseId, snapshot] of state.toolCallsByCallId) {
    if (!snapshot?.name || !isRecallLookupTool(normalizeMcpToolName(snapshot.name))) continue;
    state.toolCallsByCallId.set(toolUseId, null);
    yield {
      type: 'tool_result',
      catId,
      metadata,
      timestamp: Date.now(),
      toolUseId,
      toolName: snapshot.name,
      toolInput: snapshot.input,
      toolResultStatus: 'error',
      content: formatRecallMeta({ resultStatus, resultCount: null }),
    };
  }
}

/** Display projection only; native payloads remain separately available for transcript audit. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describeBlock(value: unknown): string {
  if (!isRecord(value)) return '[unknown] Unsupported tool content; original payload retained.';
  const type = typeof value.type === 'string' ? value.type : 'unknown';
  if (type === 'content') return describeBlock(value.content);
  if (type === 'text' && typeof value.text === 'string') return value.text;
  if (type === 'diff') {
    return `[diff] ${typeof value.path === 'string' ? value.path : ''}\n${JSON.stringify({
      oldText: value.oldText,
      newText: value.newText,
    })}`;
  }
  if (type === 'resource_link') {
    return `[resource_link] ${typeof value.uri === 'string' ? value.uri : ''}`;
  }
  if (type === 'resource' && isRecord(value.resource)) {
    const resource = value.resource;
    const uri = typeof resource.uri === 'string' ? resource.uri : '';
    return typeof resource.text === 'string'
      ? `[resource] ${uri}\n${resource.text}`
      : `[resource] ${uri} Binary preview unavailable; original payload retained.`;
  }
  if (type === 'terminal') {
    return `[terminal] ${typeof value.terminalId === 'string' ? value.terminalId : ''} Live output unavailable; original payload retained.`;
  }
  return `[${type}] Not rendered in tool output; original payload retained.`;
}

function toolResultText(payload: { content?: unknown; rawOutput?: unknown }): string {
  const content = payload.content;
  if (Array.isArray(content) && content.length > 0) return content.map(describeBlock).join('\n');
  if (isRecord(content)) return describeBlock(content);
  const raw = payload.rawOutput;
  return raw == null ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw);
}

function legacyToolResultText(inner: Record<string, unknown>): string {
  const text = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    if (Array.isArray(value)) return value.map(text).filter(Boolean).join('\n');
    const record = value as Record<string, unknown>;
    return typeof record.text === 'string' ? record.text : text(record.content);
  };
  const content = text(inner.content);
  if (content) return content;
  return inner.rawOutput === undefined
    ? ''
    : typeof inner.rawOutput === 'string'
      ? inner.rawOutput
      : JSON.stringify(inner.rawOutput);
}
