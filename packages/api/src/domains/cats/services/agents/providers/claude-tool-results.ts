/**
 * Claude tool results — the `user` events that answer an assistant `tool_use`.
 *
 * The stream never names the tool on a result, only the `tool_use_id`, so the
 * parser remembers each tool_use name until its result arrives.
 *
 * Scope: only the recall lookup tools surface a `tool_result` today. The recall
 * ledger is the consumer that was starved (every Claude search was stored as
 * "result not recorded"). Surfacing every tool's result would also wake code
 * that has never run for Claude: callback-post confirmation, the ball-to-operator
 * signal, the tool-step display, and per-result storage size. Widening is a
 * one-line change to `surfacesClaudeToolResult` once each of those is verified.
 */

import type { CatId } from '@cat-cafe/shared';
import { isRecallLookupTool } from '../../tool-usage/derive-result-summary.js';
import { normalizeMcpToolName } from '../../tool-usage/normalize-mcp-tool-name.js';
import type { AgentMessage } from '../../types.js';

export interface ClaudeToolResultState {
  /** tool_use id → native tool name, kept until the matching result arrives. */
  toolNames?: Map<string, string>;
}

export function surfacesClaudeToolResult(nativeToolName: string): boolean {
  return isRecallLookupTool(normalizeMcpToolName(nativeToolName));
}

export function rememberClaudeToolUse(state: ClaudeToolResultState, block: { id?: unknown; name?: unknown }): void {
  if (typeof block.id !== 'string' || typeof block.name !== 'string') return;
  state.toolNames ??= new Map();
  state.toolNames.set(block.id, block.name);
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return parts.join('\n');
}

/** `user` event → one `tool_result` per surfaced block; null when nothing is surfaced. */
export function transformClaudeToolResults(
  event: Record<string, unknown>,
  catId: CatId,
  state: ClaudeToolResultState,
): AgentMessage[] | null {
  const content = (event.message as Record<string, unknown> | undefined)?.content;
  if (!Array.isArray(content) || !state.toolNames) return null;

  const results: AgentMessage[] = [];
  for (const value of content) {
    if (typeof value !== 'object' || value === null) continue;
    const block = value as Record<string, unknown>;
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    const toolName = state.toolNames.get(block.tool_use_id);
    // Unpaired (e.g. a resumed session's replay) cannot be classified: skip rather than guess.
    if (toolName === undefined) continue;
    // Pairing is one-shot, so a replayed result is not surfaced twice.
    state.toolNames.delete(block.tool_use_id);
    if (!surfacesClaudeToolResult(toolName)) continue;
    results.push({
      type: 'tool_result',
      catId,
      toolName,
      toolUseId: block.tool_use_id,
      toolResultStatus: block.is_error === true ? 'error' : 'ok',
      content: resultText(block.content),
      timestamp: Date.now(),
    });
  }
  return results.length > 0 ? results : null;
}
