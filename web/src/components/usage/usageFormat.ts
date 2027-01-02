import type { Agent, Locale, ProviderFocus } from "../../lib/api";
import { tr } from "../../lib/i18n";
import { billingKindLabel, fmtDateRange, fmtDuration, formatLedgerTimingDetail, priceSourceLabel } from "../../lib/usageTrend";
import { VIEW_CACHE_KEYS } from "../../lib/viewCache";

export { billingKindLabel, fmtDateRange, fmtDuration, formatLedgerTimingDetail, priceSourceLabel };

export type UsageTab = "overview" | "requests" | "topics";
export type PeriodPreset = "today" | "24h" | "7d" | "30d" | "all" | "custom";
export type SortKey = "tokens" | "cost" | "calls" | "name";
export type HeatMetric = "tokens" | "calls" | "cost";
export type TrendStyle = "bars" | "line";
export type SplitBy = "model" | "agent" | "project";

export interface UsagePageProps {
  quotaTarget?: string;
  onQuotaLocated?: () => void;
  onOpenAccountSettings?: (target: ProviderFocus) => void;
  agents?: Agent[];
  onJumpToTopic: (topicId: string, msgId?: string) => void;
}

export interface UsageRangeParams {
  period?: string;
  from?: string;
  to?: string;
  tz?: string;
}

export const SERIES_PALETTE = [
  "var(--blue)",
  "var(--green)",
  "var(--amber)",
  "#0ea5e9",
  "#e0608f",
  "#8b5cf6",
  "#64748b",
  "#94a3b8",
];

export function browserTZ(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

export function fmtNum(n: number): string {
  const v = Math.max(0, Math.round(n || 0));
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2).replace(/\.00$/, "")}B`;
  if (v >= 1_000_000) {
    return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.0+$/, "")}M`;
  }
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  return String(v);
}

export function fmtExact(n: number): string {
  return Math.round(n || 0).toLocaleString("en-US");
}

export function fmtMoney(usd: number, currency: "USD" | "CNY", rate: number): string {
  const v = (usd || 0) * (currency === "CNY" ? rate || 7.25 : 1);
  const sym = currency === "CNY" ? "¥" : "$";
  if (v === 0) return `${sym}0.00`;
  if (v < 0.01) return `${sym}${v.toFixed(4)}`;
  if (v < 100) return `${sym}${v.toFixed(2)}`;
  return `${sym}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtResetCountdown(iso?: string, nowMs = Date.now(), locale?: Locale): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - nowMs;
  if (Number.isNaN(diff) || diff <= 0) return tr("即将重置", "Resets soon", locale);
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return tr(`${mins}m 后重置`, `Resets in ${mins}m`, locale);
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) {
    return tr(`${hrs}h ${mins % 60}m 后重置`, `Resets in ${hrs}h ${mins % 60}m`, locale);
  }
  const days = Math.floor(hrs / 24);
  return tr(`${days}d ${hrs % 24}h 后重置`, `Resets in ${days}d ${hrs % 24}h`, locale);
}

export function fmtResetShort(iso?: string, nowMs = Date.now(), locale?: Locale): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - nowMs;
  if (Number.isNaN(diff) || diff <= 0) return tr("即将", "Soon", locale);
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function maskAccount(s?: string): string {
  if (!s) return "";
  const at = s.indexOf("@");
  if (at > 1) {
    return `${s.slice(0, 2)}***${s.slice(at)}`;
  }
  if (s.length <= 4) return "****";
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

export function fmtTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}/${da} ${hh}:${mm}`;
}

export function summaryCacheKey(params: UsageRangeParams): string {
  return `${VIEW_CACHE_KEYS.usageSummaryPrefix}${params.period ?? ""}|${params.from ?? ""}|${params.to ?? ""}|${params.tz ?? ""}`;
}

export function ledgerCacheKey(params: {
  period?: string;
  from?: string;
  to?: string;
  tz?: string;
  agentId?: string;
  model?: string;
  projectId?: string;
  status?: string;
  day?: string;
  q?: string;
  splitBy?: string;
  offset: number;
}): string {
  return `${VIEW_CACHE_KEYS.usageLedgerPrefix}${params.period ?? ""}|${params.from ?? ""}|${params.to ?? ""}|${params.tz ?? ""}|${params.agentId ?? ""}|${params.model ?? ""}|${params.projectId ?? ""}|${params.status ?? ""}|${params.day ?? ""}|${params.q ?? ""}|${params.splitBy ?? ""}|${params.offset}`;
}

export function heatmapCacheKey(params: {
  tz?: string;
  agentId?: string;
  model?: string;
  projectId?: string;
  status?: string;
}): string {
  return `${VIEW_CACHE_KEYS.usageHeatmapPrefix}${params.tz ?? ""}|${params.agentId ?? ""}|${params.model ?? ""}|${params.projectId ?? ""}|${params.status ?? ""}`;
}
