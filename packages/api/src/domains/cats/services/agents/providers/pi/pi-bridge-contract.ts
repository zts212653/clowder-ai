export const PI_BRIDGE_NAME = 'clowder-pi-bridge';
/** An exact native binding must never enter the Host's generic create-after-load-failure fallback. */
export const PI_SESSION_BINDING_ERROR = -32004;

/**
 * -32004 is one code for several different faults. Carrying the reason in `error.data` lets the
 * client distinguish "the binding drifted, a replacement is the right answer" from "this history
 * cannot be opened at all" — and from faults that must keep their real error.
 */
export type PiSessionBindingReason = 'binding_drift' | 'history_unavailable';
export function piSessionBindingData(reason: PiSessionBindingReason): { reason: PiSessionBindingReason } {
  return { reason };
}
export function readPiSessionBindingReason(data: unknown): PiSessionBindingReason | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const reason = (data as { reason?: unknown }).reason;
  return reason === 'binding_drift' || reason === 'history_unavailable' ? reason : undefined;
}

/** Some line-oriented consumers treat Unicode separators as record boundaries. */
export function encodePiAcpRecord(value: unknown): string {
  return `${JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}\n`;
}
