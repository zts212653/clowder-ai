/**
 * F319 Served Model Provenance.
 *
 * The ChatGPT backend does not send the `openai-model` header that Codex uses
 * to raise its reroute warning, so the only place the upstream declares which
 * model actually answered is the Responses API object (`response.created` /
 * `response.completed` / `response.failed` → `response.model`). Stock Codex
 * 0.155.1 exposes those objects on stderr in two ways:
 *
 * - HTTPS transport: `RUST_LOG=codex_api::sse::responses=trace` prints one
 *   `SSE event: {...}` line per event.
 * - builtin websocket transport (Phase B.2): `RUST_LOG=tungstenite::protocol=trace`
 *   prints one `Received message {...}` line per frame. Frames also include
 *   `codex.response.metadata` whose `headers` carry the per-turn sticky-routing
 *   token `x-codex-turn-state` and the safety-buffering headers.
 *
 * This module turns those lines into an honest three-state fact: observed-same
 * / observed-different / unobserved. The declared model is the upstream's own
 * statement, not a fingerprint of the weights.
 */

import type { ProviderWarningSemanticEvent } from '@cat-cafe/shared';

export const CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE = 'codex_api::sse::responses=trace';
/** Phase B.2: websocket frames are only visible through tungstenite's protocol trace. */
export const CODEX_SERVED_MODEL_WS_RUST_LOG_DIRECTIVE = 'tungstenite::protocol=trace';
export const CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES = [
  CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE,
  CODEX_SERVED_MODEL_WS_RUST_LOG_DIRECTIVE,
] as const;
/**
 * `codex exec` only falls back to its own default filter when RUST_LOG is
 * unset, so an observation-only directive would silence every other crate's
 * error logs. Mirror the CLI default (`EXEC_DEFAULT_LOG_FILTER`, 0.155.1) and
 * add the trace directives on top.
 */
export const CODEX_SERVED_MODEL_RUST_LOG_DEFAULT = `error,opentelemetry_sdk=off,opentelemetry_otlp=off,${CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES.join(',')}`;
export const CODEX_SERVED_MODEL_SOURCES = ['sse_response_object', 'ws_response_object'] as const;
export type CodexServedModelSource = (typeof CODEX_SERVED_MODEL_SOURCES)[number];
/** Phase A name for the HTTPS source; the source now follows the transport. */
export const CODEX_SERVED_MODEL_SOURCE = 'sse_response_object' as const;

export interface CodexServedModelSnapshot {
  servedModel: string;
  servedResponseId: string;
  servedModelSource: CodexServedModelSource;
  upstreamTurnStateLength?: number;
  upstreamSafetyBufferingFasterModel?: string;
  upstreamSafetyBuffering?: boolean;
}

export type CodexServedModelFacts = CodexServedModelSnapshot & {
  eventType: 'response.created' | 'response.completed' | 'response.failed';
  carrier: 'exec' | 'app_server';
};

export function servedModelMatchesRequest(requestedModel: string, servedModel: string): boolean {
  return requestedModel.trim().toLowerCase() === servedModel.trim().toLowerCase();
}

export function buildCodexServedModelMismatchEvent(input: {
  catId: string;
  requestedModel: string;
  servedModel: string;
  servedResponseId: string;
  occurredAt: number;
  invocationId?: string;
  eventType?: CodexServedModelFacts['eventType'];
  carrier?: 'exec' | 'app_server';
}): ProviderWarningSemanticEvent | undefined {
  if (servedModelMatchesRequest(input.requestedModel, input.servedModel)) return undefined;
  return {
    v: 1,
    id: `served-model:codex:${input.catId}:${input.servedResponseId}`,
    kind: 'warning',
    category: 'model_reroute',
    severity: 'warning',
    occurredAt: input.occurredAt,
    ...(input.invocationId ? { invocationId: input.invocationId } : {}),
    message: `请求 ${input.requestedModel}，上游实际应答 ${input.servedModel}（response ${input.servedResponseId}）。这条回复来自不同的模型，签名不变但判断请按 ${input.servedModel} 看待。`,
    provenance: {
      provider: 'codex',
      carrier: input.carrier ?? 'exec',
      nativeType: input.eventType ?? 'response.created',
    },
  };
}

/** Add the trace directives to an operator-supplied RUST_LOG without clobbering it. */
export function mergeRustLogDirective(existing: string | undefined): string {
  const current = (existing ?? '').trim();
  if (!current) return CODEX_SERVED_MODEL_RUST_LOG_DEFAULT;
  const parts = current.split(',').map((part) => part.trim());
  const missing = CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES.filter((directive) => !parts.includes(directive));
  if (missing.length === 0) return current;
  return `${current},${missing.join(',')}`;
}

const SERVED_FACT_KEYS = [
  'servedModel',
  'servedResponseId',
  'servedModelSource',
  'upstreamTurnStateLength',
  'upstreamSafetyBufferingFasterModel',
  'upstreamSafetyBuffering',
] as const;

type ServedFactKey = (typeof SERVED_FACT_KEYS)[number];

/**
 * Phase E.1: the served facts of a finished turn, for the live `invocation_usage` channel.
 * Returns `{ served }` only when the turn was observed (`servedModel` present); otherwise `{}`
 * so an unobserved turn carries no `served` key at all (never an empty default).
 */
export function servedFactsPayload(metadata: Partial<Record<ServedFactKey, unknown>> | undefined): {
  served?: Partial<Record<ServedFactKey, unknown>>;
} {
  if (!metadata || typeof metadata.servedModel !== 'string' || metadata.servedModel.length === 0) return {};
  const served: Partial<Record<ServedFactKey, unknown>> = {};
  for (const key of SERVED_FACT_KEYS) {
    if (metadata[key] !== undefined) served[key] = metadata[key];
  }
  return { served };
}
