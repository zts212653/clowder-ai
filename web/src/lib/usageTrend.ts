import type { Locale, UsageBucket, UsageSplitSeries } from "./api.ts";
import { tr } from "./i18n.ts";

export type TrendMetric = "tokens" | "cost" | "calls";

export function priceSourceLabel(source: string, L: (zh: string, en: string) => string): string {
  if (source === "custom") return L("自定义价", "Custom");
  if (source === "catalog") return L("官方标价", "List price");
  if (source === "reported") return L("CLI 报价", "CLI reported");
  if (source === "unpriced") return L("未计价", "Unpriced");
  return source;
}

export function billingKindLabel(kind: string | undefined, L: (zh: string, en: string) => string): string {
  if (kind === "api") return L("按量 API", "Pay-as-you-go API");
  if (kind === "subscription") return L("订阅池", "Subscription");
  return L("账号未识别", "Unidentified account");
}

export function trendSeries(series: UsageSplitSeries[], metric: TrendMetric) {
  const field = metric === "cost" ? "costUsd" : metric;
  const sorted = series.map(s => ({
    key: s.key, label: s.label, color: s.color, isOther: false,
    total: s[field],
    points: metric === "cost" ? s.costs : metric === "calls" ? s.counts : s.values,
    tokens: s.tokens, calls: s.calls,
  })).sort((a, b) => b.total - a.total || b.tokens - a.tokens ||
    b.calls - a.calls || a.key.localeCompare(b.key));
  if (sorted.length <= 7) return sorted;

  const tail = sorted.splice(6);
  sorted.push({
    key: "__other__", label: String(tail.length), color: "#94a3b8", isOther: true,
    total: tail.reduce((sum, s) => sum + s.total, 0),
    points: tail[0].points.map((_, i) => tail.reduce((sum, s) => sum + s.points[i], 0)),
    tokens: tail.reduce((sum, s) => sum + s.tokens, 0),
    calls: tail.reduce((sum, s) => sum + s.calls, 0),
  });
  return sorted;
}

export function bucketTotal(bucket: Pick<UsageBucket, "totalTokens" | "costUsd" | "calls">, metric: TrendMetric) {
  return metric === "tokens" ? bucket.totalTokens : metric === "cost" ? bucket.costUsd : bucket.calls;
}

export function bucketTime(key: string) {
  return key.includes("T") ? key.replace("T", " ") + ":00" : key;
}

/** Compact label for a custom range: "12-16 → 12-29", or "2025-12-16 → 01-02" when it starts in another year. */
export function fmtDateRange(from: string, to: string, thisYear = new Date().getFullYear()): string {
  if (!from || !to) return "";
  // Within a year the end date reads on from the start, so only longer spans repeat the year.
  const withinYear = to >= from && to < `${Number(from.slice(0, 4)) + 1}${from.slice(4)}`;
  return `${from.startsWith(`${thisYear}-`) ? from.slice(5) : from} → ${withinYear ? to.slice(5) : to}`;
}

export function fmtDuration(ms: number): string {
  if (!ms || ms <= 0) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function formatLedgerTimingDetail(
  row: { ttftMs: number; toolCalls: number; apiDurationMs?: number; toolDurationMs?: number },
  locale?: Locale,
): string {
  const base = `${fmtDuration(row.ttftMs)} / ${tr(`${row.toolCalls} 次`, `${row.toolCalls}`, locale)}`;
  const parts = [base];
  if (row.apiDurationMs && row.apiDurationMs > 0) {
    parts.push(`${tr("API", "API", locale)} ${fmtDuration(row.apiDurationMs)}`);
  }
  if (row.toolDurationMs && row.toolDurationMs > 0) {
    parts.push(`${tr("工具", "Tools", locale)} ${fmtDuration(row.toolDurationMs)}`);
  }
  return parts.join(" · ");
}

export function trendTicks(totals: number[], lines: number[][], integer: boolean) {
  let peak = 0;
  for (const values of lines.length ? lines : [totals]) {
    for (const value of values) peak = Math.max(peak, value);
  }
  const scale = 10 ** Math.floor(Math.log10((peak || 1) / 4));
  const step = Math.max(integer ? 1 : 0, Math.ceil(peak / (4 * scale)) * scale || 1);
  return [0, step, step * 2, step * 3, step * 4];
}

export function labelIndices(count: number, width: number) {
  const stride = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(width / 58))));
  return Array.from({ length: Math.ceil(count / stride) }, (_, i) => i * stride);
}
