import type { NativeSessionBinding } from '@cat-cafe/shared';
import type { AgentMessage } from '../../types.js';

/** Invocation-local continuation; Session and F299 remain the durable owners. */
export interface NativeAuthContinuation {
  readonly binding: NativeSessionBinding;
  readonly sourceGenerationId: string;
}

export const NATIVE_AUTH_CONTINUATION_PROMPT = [
  'Continue the unfinished work in this same conversation after the authentication interruption.',
  'Use the existing conversation and recorded tool results; do not repeat the original user request or completed operations.',
  'Check the status of any running or background command before starting more work.',
  'If the outcome of an operation cannot be established, report that uncertainty and stop before repeating it.',
].join('\n');

/** A generic auth label or synthetic error tool_result cannot prove this boundary. */
export function isConfirmedNativeAuthFailure(message: AgentMessage): boolean {
  const diagnostics = message.metadata?.cliDiagnostics;
  // Multi-turn Native closes a failed verified result before process-exit diagnostics
  // arrive. The owned terminal result is auth evidence; an absent exit is not a
  // contradictory exit. Keep rejecting any transport evidence that does contradict it.
  if (
    diagnostics &&
    (diagnostics.reasonCode !== 'auth_failed' ||
      diagnostics.debugRef.signal !== null ||
      (diagnostics.debugRef.exitCode !== undefined && diagnostics.debugRef.exitCode !== 3))
  )
    return false;
  const native = message.metadata?.diagnostics?.agyNative;
  if (!native || typeof native !== 'object' || Array.isArray(native)) return false;
  const observed = native as Record<string, unknown>;
  return (
    message.type === 'error' &&
    message.errorCode === 'AGY_NATIVE_FAILED' &&
    observed.upstreamStatus === 'ERROR' &&
    observed.outcome === 'error' &&
    observed.toolResultsConfirmed === true &&
    observed.upstreamUnauthenticated === true &&
    Array.isArray(observed.deniedActions) &&
    observed.deniedActions.length === 0 &&
    Array.isArray(observed.unknownEvents) &&
    observed.unknownEvents.length === 0
  );
}
