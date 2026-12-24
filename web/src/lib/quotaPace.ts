import { tr } from "./i18n.ts";

export type QuotaPaceStatus = "fast" | "slow" | "even";

export interface QuotaPaceWindowInput {
  name?: string;
  usedPercent: number;
  spanSeconds?: number;
  resetsAt?: string;
  display?: string;
}

export interface QuotaPaceResult {
  /** Percentage of the window duration elapsed so far (0..100). */
  elapsedPct: number;
  /** Expected used percentage at an even pace (0..100). */
  expectedUsedPct: number;
  /** Expected remaining percentage at an even pace (0..100). */
  expectedRemainingPct: number;
  /** Slider marker position along the bar (0..100), aligned with showRemaining mode. */
  markerPct: number;
  /** Signed difference: actualUsedPct - expectedUsedPct. Positive means faster than even pace. */
  deltaPct: number;
  /** Rounded absolute difference in percentage points. */
  absDeltaPct: number;
  status: QuotaPaceStatus;
  /** Short Chinese pace label for card display: "快了 12%" / "慢了 8%" / "匀速". */
  label: string;
  /** Detailed tooltip comparing expected pace vs actual usage. */
  tooltip: string;
}

const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

export function inferWindowSpanMs(win: Pick<QuotaPaceWindowInput, "name" | "spanSeconds">): number {
  if (win.spanSeconds && win.spanSeconds > 0) {
    return win.spanSeconds * 1000;
  }
  const name = (win.name ?? "").trim().toLowerCase();
  if (!name) return 0;

  const hrMatch = /(\d+)\s*(?:小时|(?:hr|hrs|hours?|h)\b)/i.exec(name);
  if (hrMatch) {
    const n = Number(hrMatch[1]);
    if (n > 0) return n * 3_600_000;
  }
  const dayMatch = /(\d+)\s*(?:天|(?:days?|d)\b)/i.exec(name);
  if (dayMatch) {
    const n = Number(dayMatch[1]);
    if (n > 0) return n * 86_400_000;
  }
  const wkMatch = /(\d+)\s*(?:周|(?:wks?|weeks?|w)\b)/i.exec(name);
  if (wkMatch) {
    const n = Number(wkMatch[1]);
    if (n > 0) return n * 7 * 86_400_000;
  }
  const minMatch = /(\d+)\s*(?:分钟|(?:mins?|minutes?|m)\b)/i.exec(name);
  if (minMatch) {
    const n = Number(minMatch[1]);
    if (n > 0) return n * 60_000;
  }
  if (/月|monthly|month/i.test(name)) return 30 * 86_400_000;
  if (/周|weekly|week/i.test(name)) return 7 * 86_400_000;
  if (/日|daily|day/i.test(name)) return 86_400_000;
  return 0;
}

function clampPct(v: number): number {
  return Math.min(100, Math.max(0, v));
}

const START_TOLERANCE_MS = 2 * 60_000;

export function quotaNotStarted(win: QuotaPaceWindowInput, nowMs = Date.now()): boolean {
  if (win.display || win.usedPercent !== 0) return false;
  const span = inferWindowSpanMs(win);
  return !win.resetsAt || (span > 0 && Date.parse(win.resetsAt) - nowMs >= span - START_TOLERANCE_MS);
}

export function computeQuotaPace(
  win: QuotaPaceWindowInput,
  showRemaining: boolean,
  nowMs = Date.now(),
): QuotaPaceResult | null {
  if (win.display || !win.resetsAt || quotaNotStarted(win, nowMs)) return null;
  const endMs = Date.parse(win.resetsAt);
  if (Number.isNaN(endMs) || nowMs >= endMs) return null;

  const spanMs = inferWindowSpanMs(win);
  if (!(spanMs > 0)) return null;

  const startMs = endMs - spanMs;
  if (nowMs < startMs - CLOCK_SKEW_TOLERANCE_MS) return null;

  const elapsedPct = clampPct(((nowMs - startMs) / spanMs) * 100);
  const expectedUsedPct = elapsedPct;
  const expectedRemainingPct = 100 - elapsedPct;
  const markerPct = showRemaining ? expectedRemainingPct : expectedUsedPct;

  const usedPct = clampPct(win.usedPercent || 0);
  const remainingPct = 100 - usedPct;
  const deltaPct = usedPct - expectedUsedPct;
  const roundedDelta = Math.round(deltaPct);
  const absDeltaPct = Math.abs(roundedDelta);

  const status: QuotaPaceStatus =
    roundedDelta > 0 ? "fast" : roundedDelta < 0 ? "slow" : "even";

  const label =
    status === "fast"
      ? tr(`快了 ${absDeltaPct}%`, `${absDeltaPct}% fast`)
      : status === "slow"
        ? tr(`慢了 ${absDeltaPct}%`, `${absDeltaPct}% slow`)
        : tr("匀速", "On pace");

  const progressSummary = showRemaining
    ? tr(
        `时间剩余 ${Math.round(expectedRemainingPct)}% · 按匀速应剩 ${Math.round(expectedRemainingPct)}%，实际剩余 ${Math.round(remainingPct)}%`,
        `Time left ${Math.round(expectedRemainingPct)}% · Expected ${Math.round(expectedRemainingPct)}% left, actual ${Math.round(remainingPct)}%`,
      )
    : tr(
        `时间已过 ${Math.round(elapsedPct)}% · 按匀速应用 ${Math.round(expectedUsedPct)}%，实际已用 ${Math.round(usedPct)}%`,
        `Time elapsed ${Math.round(elapsedPct)}% · Expected ${Math.round(expectedUsedPct)}% used, actual ${Math.round(usedPct)}%`,
      );

  const paceDetail =
    status === "fast"
      ? tr(
          `比预期匀速快了 ${absDeltaPct}%：按当前速度会在重置前用完`,
          `${absDeltaPct}% faster than even pace: will run out before reset at this rate`,
        )
      : status === "slow"
        ? tr(
            `比预期匀速慢了 ${absDeltaPct}%：按当前速度可撑到重置`,
            `${absDeltaPct}% slower than even pace: on track to last until reset`,
          )
        : tr("当前使用速度与时间进度基本一致", "Current usage pace matches elapsed time");

  return {
    elapsedPct,
    expectedUsedPct,
    expectedRemainingPct,
    markerPct,
    deltaPct,
    absDeltaPct,
    status,
    label,
    tooltip: `${progressSummary}\n${paceDetail}`,
  };
}
