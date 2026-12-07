/**
 * Shared predicate for expected user-initiated invocation cancellation.
 *
 * Used across invocation orchestration (`invokeSingleCat`) and provider adapters
 * (`AcpAgentService`) so normal Stop actions (`user_cancel` / `cancel_all`) are
 * classified consistently across pre-start, cold-start, session-setup, prompt,
 * and retry boundaries.
 */
export function isExpectedUserCancelSignal(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && (signal.reason === 'user_cancel' || signal.reason === 'cancel_all');
}
