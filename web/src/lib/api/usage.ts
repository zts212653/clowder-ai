import { req } from "./client.ts";

export function usageRequestsCsvUrl(opts: {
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
}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) {
    if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
  }
  return `/api/v1/usage/requests.csv?${qs.toString()}`;
}

export interface UsageModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  display?: string;
  source?: string;
}

export interface UsageSettings {
  currency: "USD" | "CNY";
  usdToCny: number;
  customPrices: Record<string, UsageModelPrice>;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  calls: number;
  errors: number;
  toolCalls: number;
  costUsd: number;
  durationMs: number;
  medianTps: number;
  medianTtftMs: number;
  speedSamples: number;
}

export interface UsageCostBreakdown {
  key: string;
  calls: number;
  tokens: number;
  costUsd: number;
}

export interface UsageBucket {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  calls: number;
  errors: number;
  costUsd: number;
}

export interface UsageAgentGroup {
  agentId: string;
  name: string;
  avatar?: string;
  color?: string;
  adapter?: string;
  totals: UsageTotals;
  lastActiveAt?: string;
}

export interface UsageModelGroup {
  model: string;
  displayName?: string;
  adapter?: string;
  price?: UsageModelPrice;
  priceSource: string;
  mixedEstimate?: boolean;
  totals: UsageTotals;
}

export interface UsageProjectGroup {
  projectId: string;
  name: string;
  totals: UsageTotals;
}

export interface UsageTopicGroup {
  topicId: string;
  title: string;
  projectId?: string;
  projectName?: string;
  totals: UsageTotals;
  lastActiveAt?: string;
}

export interface UsageHourBucket {
  hour: number;
  calls: number;
  tokens: number;
  costUsd: number;
}

export interface UsageSpeedRow {
  model: string;
  displayName?: string;
  adapter?: string;
  samples: number;
  medianTps: number;
  medianTtftMs: number;
  avgOutput: number;
}

export interface UsageSummaryResponse {
  period: string;
  hourly: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  totals: UsageTotals;
  activeTopics: number;
  buckets: UsageBucket[];
  byAgent: UsageAgentGroup[];
  byModel: UsageModelGroup[];
  byProject: UsageProjectGroup[];
  byTopic: UsageTopicGroup[];
  byHour: UsageHourBucket[];
  speeds: UsageSpeedRow[];
  unpricedModels: string[];
  priceSources: UsageCostBreakdown[];
  billing: UsageCostBreakdown[];
}

export interface UsageLedgerRow {
  messageId: string;
  topicId: string;
  topicTitle: string;
  channel: string;
  agentId: string;
  agentName: string;
  agentAvatar?: string;
  agentColor?: string;
  adapter?: string;
  model: string;
  projectId?: string;
  projectName?: string;
  status: string;
  errorText?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  priceSource: string;
  billingKind?: string;
  mixedEstimate?: boolean;
  durationMs: number;
  apiDurationMs?: number;
  toolDurationMs?: number;
  ttftMs: number;
  tps: number;
  toolCalls: number;
  createdAt: string;
}

export interface UsageSplitSeries {
  key: string;
  label: string;
  color?: string;
  total: number;
  tokens: number;
  calls: number;
  costUsd: number;
  values: number[];
  costs: number[];
  counts: number[];
}

export interface UsageFilterOption {
  id: string;
  label: string;
  count: number;
}

export interface UsageLedgerResponse {
  period: string;
  hourly: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  totals: UsageTotals;
  totalRows: number;
  offset: number;
  limit: number;
  rows: UsageLedgerRow[];
  buckets: UsageBucket[];
  splitBy: string;
  series: UsageSplitSeries[];
  speeds: UsageSpeedRow[];
  agents: UsageFilterOption[];
  models: UsageFilterOption[];
  projects: UsageFilterOption[];
}

export interface UsageHeatmapDay {
  date: string;
  tokens: number;
  calls: number;
  costUsd: number;
}

export interface UsageHeatmapResponse {
  startDate: string;
  endDate: string;
  days: UsageHeatmapDay[];
  maxTokens: number;
  maxCalls: number;
  maxCost: number;
}

export interface UsageQuotaPoint {
  at: string;
  usedPercent: number;
}

export interface UsageQuotaWindow {
  resetSoon?: boolean;
  name: string;
  group?: string;
  usedPercent: number;
  spanSeconds?: number;
  resetsAt?: string;
  display?: string;
  history?: UsageQuotaPoint[];
}

export interface UsageQuotaCard {
  provider: string;
  name: string;
  accountId?: string;
  account?: string;
  alias?: string;
  active?: boolean;
  plan?: string;
  balance?: string;
  until?: string;
  windows: UsageQuotaWindow[];
  readAt?: string;
  error?: string;
  lapsed?: boolean;
  held?: boolean;
}

export interface UsageQuotasResponse {
  cards: UsageQuotaCard[];
  days: number;
  fetchedAt: string;
  refreshing?: boolean;
}

export const usageApi = {
  // Usage & Quotas
  getUsageSummary: (opts: { period?: string; from?: string; to?: string; tz?: string }) => {
    const qs = new URLSearchParams();
    if (opts.period) qs.set("period", opts.period);
    if (opts.from) qs.set("from", opts.from);
    if (opts.to) qs.set("to", opts.to);
    if (opts.tz) qs.set("tz", opts.tz);
    return req<UsageSummaryResponse>(`/api/v1/usage/summary?${qs.toString()}`);
  },
  getUsageRequests: (opts: {
    period?: string;
    from?: string;
    to?: string;
    tz?: string;
    agentId?: string;
    model?: string;
    projectId?: string;
    topicId?: string;
    status?: string;
    day?: string;
    q?: string;
    splitBy?: string;
    offset?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
    }
    return req<UsageLedgerResponse>(`/api/v1/usage/requests?${qs.toString()}`);
  },
  getUsageHeatmap: (opts: {
    tz?: string;
    agentId?: string;
    model?: string;
    projectId?: string;
    status?: string;
  }) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined && v !== null && String(v) !== "") qs.set(k, String(v));
    }
    return req<UsageHeatmapResponse>(`/api/v1/usage/heatmap?${qs.toString()}`);
  },
  getUsageQuotas: (opts?: { refresh?: boolean; provider?: string; accountId?: string; days?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.refresh) qs.set("refresh", "1");
    if (opts?.provider) qs.set("provider", opts.provider);
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    if (opts?.days !== undefined) qs.set("days", String(opts.days));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<UsageQuotasResponse>(`/api/v1/usage/quotas${tail}`);
  },
  refreshUsageQuotas: (opts?: { provider?: string; accountId?: string; days?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.provider) qs.set("provider", opts.provider);
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    if (opts?.days !== undefined) qs.set("days", String(opts.days));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<UsageQuotasResponse>(`/api/v1/usage/quotas/refresh${tail}`, { method: "POST" });
  },
  getUsageSettings: () => req<UsageSettings>("/api/v1/usage/settings"),
  saveUsageSettings: (cfg: UsageSettings) =>
    req<UsageSettings>("/api/v1/usage/settings", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
};
