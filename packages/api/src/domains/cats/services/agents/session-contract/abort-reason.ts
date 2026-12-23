/** Abort reasons the Host records when the operator stops a turn. */
export const USER_CANCEL_REASONS: ReadonlySet<string> = new Set(['user_cancel', 'cancel_all']);

/**
 * Whether an abort reason is the Host's own record of an operator stop. A member timeout,
 * preemption, a bare `abort()` (whose reason is a DOMException) or a provider-local stop is not.
 */
export function isUserCancelReason(reason: unknown): boolean {
  return typeof reason === 'string' && USER_CANCEL_REASONS.has(reason);
}
