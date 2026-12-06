/**
 * Kimi CLI stream-json event parsing utilities
 *
 * Extracts text, thinking content, tool calls, usage stats, and session IDs
 * from the Kimi CLI `--output-format stream-json` output.
 */

import type { AgentAccessKimiEvent } from '@clowder-ai/agent-contract';
import type { TokenUsage } from '../../types.js';
import { appendLocalImagePathHints } from './image-cli-bridge.js';

export interface KimiPrintMessage {
  role?: string;
  content?: unknown;
  thinking?: unknown;
  reasoning?: unknown;
  reasoning_content?: unknown;
  thought?: unknown;
  tool_calls?: unknown[];
  usage?: unknown;
  stats?: unknown;
  session_id?: string;
  sessionId?: string;
}

export function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return { raw };
  }
}

export function extractTextContent(content: unknown): string | null {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!Array.isArray(content)) return null;
  const text = content
    .map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      const block = item as Record<string, unknown>;
      if (typeof block.text === 'string') return block.text;
      if (typeof block.content === 'string') return block.content;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
  return text.length > 0 ? text : null;
}

export function extractThinkingContent(message: KimiPrintMessage): string | null {
  const candidates = [message.thinking, message.reasoning, message.reasoning_content, message.thought];
  for (const candidate of candidates) {
    const text = extractTextContent(candidate);
    if (text) return text;
  }
  if (Array.isArray(message.content)) {
    const thinkText = message.content
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const block = item as Record<string, unknown>;
        if (typeof block.think === 'string') return block.think;
        if (typeof block.reasoning === 'string') return block.reasoning;
        if (block.type === 'thinking' && typeof block.text === 'string') return block.text;
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
    if (thinkText) return thinkText;
  }
  return null;
}

export function parseUsage(candidate: unknown): TokenUsage | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const stats = candidate as Record<string, unknown>;
  const usage = {} as TokenUsage;
  if (typeof stats.total_tokens === 'number') usage.totalTokens = stats.total_tokens;
  if (typeof stats.input_tokens === 'number') usage.inputTokens = stats.input_tokens;
  if (typeof stats.output_tokens === 'number') usage.outputTokens = stats.output_tokens;
  if (typeof stats.cached_input_tokens === 'number') usage.cacheReadTokens = stats.cached_input_tokens;
  if (typeof stats.last_turn_input_tokens === 'number') usage.lastTurnInputTokens = stats.last_turn_input_tokens;
  if (typeof stats.context_window === 'number') usage.contextWindowSize = stats.context_window;
  if (typeof stats.context_used_tokens === 'number') usage.contextUsedTokens = stats.context_used_tokens;
  return Object.keys(usage).length > 0 ? usage : null;
}

export function readSessionIdFromMessage(message: KimiPrintMessage): string | undefined {
  const values = [message.session_id, message.sessionId];
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return undefined;
}

export function buildKimiPrompt(prompt: string, imagePaths: readonly string[] = []): string {
  return appendLocalImagePathHints(prompt, imagePaths);
}

function readToolCall(call: unknown) {
  if (!call || typeof call !== 'object' || !('function' in call)) return [];
  const fn = call.function;
  if (!fn || typeof fn !== 'object' || !('name' in fn) || typeof fn.name !== 'string' || !fn.name) return [];
  return [{ name: fn.name, input: parseToolArguments('arguments' in fn ? fn.arguments : undefined) }];
}

export function normalizeKimiEvent(raw: unknown): AgentAccessKimiEvent {
  if (!raw || typeof raw !== 'object') return { kind: 'ignored' };
  if ('line' in raw && typeof raw.line === 'string') {
    const sessionId = /To resume this session:\s*kimi\s+-r\s+([a-z0-9-]+)/i.exec(raw.line)?.[1];
    return sessionId ? { kind: 'resume', sessionId } : { kind: 'ignored' };
  }
  const message = raw as KimiPrintMessage & { type?: unknown };
  if (message.role === 'meta') {
    const sessionId = message.type === 'session.resume_hint' ? readSessionIdFromMessage(message) : undefined;
    return sessionId ? { kind: 'resume', sessionId } : { kind: 'ignored' };
  }
  if (message.role !== 'assistant') return { kind: 'ignored' };
  const tools = (Array.isArray(message.tool_calls) ? message.tool_calls : []).flatMap(readToolCall);
  const sessionId = readSessionIdFromMessage(message);
  const text = extractTextContent(message.content);
  const thinking = extractThinkingContent(message);
  const usage = parseUsage(message.usage) ?? parseUsage(message.stats);
  return {
    kind: 'assistant',
    ...(sessionId ? { sessionId } : {}),
    ...(text ? { text } : {}),
    ...(thinking ? { thinking } : {}),
    ...(usage ? { usage } : {}),
    tools,
  };
}
