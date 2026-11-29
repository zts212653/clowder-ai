import {
  EGRESS_BURST_TX_BYTES,
  EGRESS_BURST_WINDOW_MS,
  EGRESS_TOTAL_TX_BYTES,
  formatEgressBytes,
  type InvocationEgress,
} from '@cat-cafe/shared';

/**
 * F325: the usage line's last item — what this turn's processes sent out. A turn that sent far too much says so in words
 * ("偏多") beside a warning dot; DESIGN.md: the state colour is the dot, the words are warning pulled toward the ink.
 * A turn whose processes were not found says "量不到" instead of a number that would only read low.
 */
export const EGRESS_WARNING_TEXT = 'color-mix(in oklch, var(--semantic-warning) 55%, var(--shell-ink))';

export function egressLabel(egress: InvocationEgress): string {
  if (egress.unmeasured) return '传出 量不到';
  return `传出 ${formatEgressBytes(egress.txBytes)}${egress.alert ? ' 偏多' : ''}`;
}

export function egressTitle(egress: InvocationEgress): string {
  if (egress.unmeasured) return '没在这台机器上找到这一轮发请求的进程，量不到它传出了多少';
  const parts = [
    `这一轮传出 ${formatEgressBytes(egress.txBytes)}，收到 ${formatEgressBytes(egress.rxBytes)}`,
    egress.typicalTxBytes !== undefined
      ? `平时一轮约 ${formatEgressBytes(egress.typicalTxBytes)}`
      : '平时一轮：记录还不够',
  ];
  if (egress.alert?.reason === 'burst') {
    parts.push(`${EGRESS_BURST_WINDOW_MS / 60_000} 分钟内传出超过 ${formatEgressBytes(EGRESS_BURST_TX_BYTES)}`);
  } else if (egress.alert?.reason === 'total') {
    parts.push(`这一轮传出超过 ${formatEgressBytes(EGRESS_TOTAL_TX_BYTES)}`);
  }
  return parts.join(' · ');
}

export function EgressWarningDot({ className = '' }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-2 w-2 flex-none rounded-full ${className}`}
      style={{ backgroundColor: 'var(--semantic-warning)' }}
    />
  );
}

/** The value as it sits in the usage line: plain like the token counts, or the warning when the turn crossed the line. */
export function EgressUsageValue({ egress }: { egress: InvocationEgress }) {
  if (!egress.alert) {
    return (
      <span data-egress className="tabular-nums" title={egressTitle(egress)}>
        {egressLabel(egress)}
      </span>
    );
  }
  return (
    <span
      data-egress
      data-egress-alert={egress.alert.reason}
      className="whitespace-nowrap font-medium tabular-nums"
      style={{ color: EGRESS_WARNING_TEXT }}
      title={egressTitle(egress)}
    >
      <EgressWarningDot className="mr-1 align-middle" />
      {egressLabel(egress)}
    </span>
  );
}
