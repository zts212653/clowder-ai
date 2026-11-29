/**
 * Network bytes the processes behind one cat turn sent and received, observed by the host (macOS
 * `nettop`, per connection). It counts connections that leave the machine — directly, through the
 * local proxy, or through the cat's own model gateway on this machine — and never the cat's loopback
 * calls back into Clowder AI. Sampling misses a connection that opens and closes between two samples, so
 * the numbers can only read low.
 * `unmeasured`: the meter ran but found none of this turn's processes on this machine, so it cannot
 * say; it is shown as such, never as a number. Absent on a message = no meter (another platform, an
 * older message).
 */
export type InvocationEgress = MeasuredInvocationEgress | UnmeasuredInvocationEgress;

export interface MeasuredInvocationEgress {
  unmeasured?: undefined;
  txBytes: number;
  rxBytes: number;
  /** Median txBytes of this cat's recent observed turns, when there are enough of them. */
  typicalTxBytes?: number;
  /** Set once, when this turn crossed the "sending too much" line; the thread got one notice. */
  alert?: InvocationEgressAlert;
}

export interface UnmeasuredInvocationEgress {
  unmeasured: true;
  txBytes?: undefined;
  rxBytes?: undefined;
  typicalTxBytes?: undefined;
  alert?: undefined;
}

export interface InvocationEgressAlert {
  reason: 'burst' | 'total';
  /** txBytes of the turn when the line was crossed. */
  txBytes: number;
  atMs: number;
}

/** Five minutes of sending at least this many bytes is far above any normal turn (see the meter). */
export const EGRESS_BURST_WINDOW_MS = 5 * 60_000;
export const EGRESS_BURST_TX_BYTES = 250_000_000;
/** A whole turn sending this much is worth knowing even when it went slowly. */
export const EGRESS_TOTAL_TX_BYTES = 1_000_000_000;

/** "12MB", "1.2GB", "860KB": decimal units, as network bills count them. */
export function formatEgressBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes >= 1e9) return `${trim(bytes / 1e9)}GB`;
  if (bytes >= 1e6) return `${trim(bytes / 1e6)}MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)}KB`;
  return `${Math.round(bytes)}B`;
}

function trim(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value >= 10 ? value.toFixed(0) : value.toFixed(1);
}
