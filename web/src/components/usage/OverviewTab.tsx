import { api } from "../../lib/api";
import { focusQuotaCard, markCycles, useReminderSwitch, useResetReminders } from "../../lib/quotaDisplay";
import { Eye, EyeOff } from "lucide-react";
import { useMemo } from "react";
import type {
  Agent,
  UsageCostBreakdown,
  UsageModelGroup,
  UsageQuotasResponse,
  UsageSummaryResponse,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { OverviewBarChart } from "./OverviewBarChart";
import { OverviewBreakdown } from "./OverviewBreakdown";
import { QuotaCardView, QuotaProviderIcon } from "./QuotaCardView";
import { maskAccount, fmtResetCountdown, fmtDuration, fmtExact, fmtMoney, fmtNum, priceSourceLabel, type SortKey, type UsagePageProps } from "./usageFormat";

export interface OverviewTabProps {
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
  agentById: Map<string, Agent>;
  summary: UsageSummaryResponse | null;
  loading: boolean;
  quotas: UsageQuotasResponse | null;
  quotasLoading: boolean;
  refreshingAllQuotas: boolean;
  refreshingProviders: Record<string, boolean>;
  nowMs: number;
  quotaShowRemaining: boolean;
  onToggleQuotaMode: () => void;
  maskAccounts: boolean;
  onToggleMask: () => void;
  onRefreshQuota: (provider: string, accountId?: string) => void;
  currency: "USD" | "CNY";
  usdToCny: number;
  sortBy: SortKey;
  onChangeSort: (s: SortKey) => void;
  collapsed: Record<string, boolean>;
  onToggleCollapse: (key: string) => void;
  onEditModelPrice: (m: UsageModelGroup) => void;
  onDrillDay: (dateKey: string) => void;
  onDrillAgent: (agentId: string) => void;
  onDrillModel: (model: string) => void;
  onDrillProject: (projectId: string) => void;
}

function OverviewQuotasSection({
  onOpenAccountSettings, quotas, quotasLoading, refreshingAllQuotas, refreshingProviders,
  nowMs, quotaShowRemaining, onToggleQuotaMode, maskAccounts, onToggleMask, onRefreshQuota,
}: Pick<
  OverviewTabProps,
  | "onOpenAccountSettings" | "quotas" | "quotasLoading" | "refreshingAllQuotas"
  | "refreshingProviders" | "nowMs" | "quotaShowRemaining" | "onToggleQuotaMode"
  | "maskAccounts" | "onToggleMask" | "onRefreshQuota"
>) {
  const { L } = useI18n();
  const reminders = useResetReminders();
  const { busy, failed, activate } = useReminderSwitch(api.switchAccount);
  const cards = quotas?.cards ?? [];
  const providerCardCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cards) counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1);
    return counts;
  }, [cards]);

  const showAddOpenCodeGo =
    Boolean(onOpenAccountSettings) &&
    !quotasLoading &&
    !quotas?.refreshing &&
    !providerCardCounts.has("opencode-go");
  const showAddAccount = Boolean(onOpenAccountSettings) && !cards.length && !quotasLoading;

  if (cards.length === 0 && !quotasLoading && !onOpenAccountSettings) return null;

  return (
    <section className="usage-quota-section">
      <div className="usage-sec-head" style={{ marginBottom: 10 }}>
        <span className="usage-sec-title" style={{ cursor: "default" }}>
          {L("本机订阅额度", "Local Quotas")}
          <span className="usage-sec-count">{cards.length}</span>
          <span className="usage-quota-legend" title={L("圆点滑块位置代表当前时间下按匀速消耗的预期比例", "Dot marker shows expected linear pace at the current time")}>
            {L("圆点为匀速预期", "Dot = linear pace")}
          </span>
          {quotas?.refreshing && cards.length > 0 && (
            <span className="usage-quota-legend" title={L("正在后台静默拉取最新订阅额度", "Refreshing latest quotas in the background")}>
              {L("· 后台更新中…", "· Updating…")}
            </span>
          )}
        </span>
        <div className="usage-sec-actions">
          <button type="button" className="usage-pill-btn" onClick={onToggleQuotaMode} title={L("切换显示剩余比例或已用比例", "Toggle between remaining and used percentage")}>
            {quotaShowRemaining ? L("显示剩余", "Remaining") : L("显示已用", "Used")}
          </button>
          <button type="button" className={`usage-pill-btn${maskAccounts ? " is-active" : ""}`} onClick={onToggleMask} title={L("截图前隐藏账号邮箱", "Mask account emails before sharing screenshots")}>
            {maskAccounts ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
            <span>{maskAccounts ? L("已打码", "Masked") : L("隐藏账号", "Mask accounts")}</span>
          </button>
        </div>
      </div>

      {onOpenAccountSettings && (showAddOpenCodeGo || showAddAccount) && (
        <div className="usage-quota-actions">
          {showAddOpenCodeGo && (
            <button type="button" className="usage-pill-btn" onClick={() => onOpenAccountSettings({ kind: "provider", preset: "opencode-go" })}>
              <QuotaProviderIcon provider="opencode-go" size={14} />
              {L("添加 OpenCode Go", "Add OpenCode Go")}
            </button>
          )}
          {showAddAccount && (
            <button type="button" className="usage-pill-btn" onClick={() => onOpenAccountSettings({ kind: "add" })}>
              {L("去设置页添加账号", "Add an account in Settings")}
            </button>
          )}
        </div>
      )}
      {reminders.length > 0 && <div className="usage-reset">
        {reminders.map(item => {
          const { card, w, key } = item;
          const label = card.alias || card.account;
          return <div key={key + w.group} className="usage-quota-actions">
            <div>{[card.name, w.group, maskAccounts ? maskAccount(label) : label, fmtResetCountdown(w.resetsAt, nowMs),
              L("剩", "Left ") + Math.round(100 - w.usedPercent) + "%"].filter(Boolean).join(" · ")}
              <div className="usage-quota-legend">{failed === key && L("切号失败 · ", "Switch failed · ")}{L("切号会重置未绑号成员的会话缓存", "Switching clears unbound members’ session caches")}</div>
            </div>
            <span className="usage-sec-actions">
              <button className="usage-pill-btn is-active" disabled={busy} onClick={() => void activate(item)}>
                {failed === key ? L("重试切号", "Retry") : L("切到该号", "Switch")}
              </button>
              <button className="usage-pill-btn" onClick={() => focusQuotaCard("quota-" + card.accountId)}>{L("查看卡片", "View card")}</button>
              <button className="usage-pill-btn" aria-label={L("本周期不再提醒", "Dismiss this cycle")} onClick={() => markCycles("dismissed", [item])}>×</button>
            </span>
          </div>;
        })}
      </div>}
      <div className="usage-quotas-grid">
        {cards.length === 0 && quotasLoading ? (
          <div className="usage-quota-card" style={{ color: "var(--ink-3)", fontSize: "0.89286rem" }}>
            {L("正在读取本机各 CLI 订阅额度…", "Loading local CLI subscription quotas…")}
          </div>
        ) : (
          cards.map((card) => {
            const refreshKey = card.accountId || card.provider;
            return (
              <QuotaCardView
                key={card.accountId || `${card.provider}-${card.account ?? ""}`}
                card={card} onOpenAccountSettings={onOpenAccountSettings} nowMs={nowMs}
                showRemaining={quotaShowRemaining} maskAccountName={maskAccounts}
                showActiveBadge={(providerCardCounts.get(card.provider) ?? 0) > 1 && card.active === true}
                bgRefreshing={Boolean(quotas?.refreshing)}
                refreshing={refreshingAllQuotas || Boolean(refreshingProviders[refreshKey]) || Boolean(refreshingProviders[card.provider])}
                onRefresh={() => onRefreshQuota(card.provider, card.accountId)}
              />
            );
          })
        )}
      </div>
    </section>
  );
}

function OverviewKpiStrip({ summary, loading }: { summary: UsageSummaryResponse | null; loading: boolean }) {
  const { L } = useI18n();
  const totals = summary?.totals;
  return (
    <section className="usage-kpi-strip" aria-label={L("核心用量指标", "Key usage metrics")}>
      <div className="usage-kpi-cell">
        <div className="usage-kpi-val">{totals ? fmtNum(totals.totalTokens) : loading ? "…" : "0"}</div>
        <div className="usage-kpi-label">{L("TOKEN", "TOKENS")}</div>
        <div className="usage-kpi-sub">{L(`输入 ${fmtNum(totals?.inputTokens ?? 0)} · 输出 ${fmtNum(totals?.outputTokens ?? 0)}`, `In ${fmtNum(totals?.inputTokens ?? 0)} · Out ${fmtNum(totals?.outputTokens ?? 0)}`)}</div>
      </div>
      <div className="usage-kpi-cell">
        <div className="usage-kpi-val">{totals ? fmtNum(totals.cacheReadTokens) : "0"}</div>
        <div className="usage-kpi-label">{L("缓存读取", "CACHE READ")}</div>
        <div className="usage-kpi-sub">
          {L(`命中率 ${Math.round((totals?.cacheHitRate ?? 0) * 100)}%`, `Hit rate ${Math.round((totals?.cacheHitRate ?? 0) * 100)}%`)}
          {(totals?.cacheWriteTokens ?? 0) > 0 ? L(` · 写入 ${fmtNum(totals?.cacheWriteTokens ?? 0)}`, ` · Write ${fmtNum(totals?.cacheWriteTokens ?? 0)}`) : ""}
        </div>
      </div>
      <div className="usage-kpi-cell">
        <div className="usage-kpi-val">
          {totals && totals.reasoningTokens > 0 ? fmtNum(totals.reasoningTokens) : totals && totals.medianTps > 0 ? `${totals.medianTps} t/s` : "—"}
        </div>
        <div className="usage-kpi-label">{totals && totals.reasoningTokens > 0 ? L("推理 TOKEN", "REASONING") : L("输出速度", "SPEED")}</div>
        <div className="usage-kpi-sub">
          {totals && totals.medianTps > 0
            ? L(`中位 ${totals.medianTps} tok/s · 首字 ${fmtDuration(totals.medianTtftMs)}`, `Median ${totals.medianTps} tok/s · TTFT ${fmtDuration(totals.medianTtftMs)}`)
            : L(`累计耗时 ${fmtDuration(totals?.durationMs ?? 0)}`, `Total time ${fmtDuration(totals?.durationMs ?? 0)}`)}
        </div>
      </div>
      <div className="usage-kpi-cell">
        <div className="usage-kpi-val">{totals ? fmtExact(totals.calls) : "0"}</div>
        <div className="usage-kpi-label">{L("次调用", "CALLS")}</div>
        <div className="usage-kpi-sub">
          {L(`${summary?.activeTopics ?? 0} 个话题`, `${summary?.activeTopics ?? 0} topics`)}
          {(totals?.errors ?? 0) > 0 ? L(` · ${totals?.errors} 次异常`, ` · ${totals?.errors} errors`) : ""}
        </div>
      </div>
    </section>
  );
}

function UsageCostCaveat({
  summary, currency, usdToCny,
}: {
  summary: UsageSummaryResponse | null;
  currency: "USD" | "CNY";
  usdToCny: number;
}) {
  const { L } = useI18n();
  if (!summary || summary.billing.length === 0) return null;
  const find = (rows: UsageCostBreakdown[], key: string) => rows.find((r) => r.key === key);
  const api = find(summary.billing, "api");
  const subscription = find(summary.billing, "subscription");
  const unknown = find(summary.billing, "unknown");
  const unknownCalls = unknown?.calls ?? 0;
  const sources = ["catalog", "custom", "reported"].map((key) => `${priceSourceLabel(key, L)} ${fmtMoney(find(summary.priceSources, key)?.costUsd ?? 0, currency, usdToCny)}`);
  sources.push(`${priceSourceLabel("unpriced", L)} ${find(summary.priceSources, "unpriced")?.calls ?? 0} ${L("次", "calls")}`);
  return (
    <div
      className="usage-sec-head"
      style={{ fontSize: "0.85714rem", color: "var(--ink-3)", fontVariantNumeric: "tabular-nums", flexWrap: "wrap" }}
      title={L(
        "按当前单价设置重算；未计价调用按 $0 未计入。按量/订阅归属按当前账号推断，费用含 CLI 报价与目录标价估算。",
        "Recalculated from current price settings; unpriced calls count as $0 and are excluded. Billing kind is inferred from the current account; costs include CLI-reported and catalog list-price estimates.",
      )}
    >
      <span>
        {L("按量 API ≈", "Pay-as-you-go API ≈")} {fmtMoney(api?.costUsd ?? 0, currency, usdToCny)}
        {" · "}
        {L("订阅池等价 ≈", "Subscription equivalent ≈")} {fmtMoney(subscription?.costUsd ?? 0, currency, usdToCny)}
        {unknownCalls > 0 ? ` · ${L(`未识别 ${unknownCalls} 次`, `Unidentified ${unknownCalls} calls`)}` : ""}
        {" · "}
        {sources.join(" · ")}
      </span>
    </div>
  );
}

export function OverviewTab(props: OverviewTabProps) {
  const { L } = useI18n();
  const {
    agentById, summary, loading, currency, usdToCny, sortBy, onChangeSort,
    collapsed, onToggleCollapse, onEditModelPrice, onDrillDay, onDrillAgent, onDrillModel, onDrillProject,
  } = props;
  const totals = summary?.totals;

  return (
    <>
      <OverviewQuotasSection
        onOpenAccountSettings={props.onOpenAccountSettings} quotas={props.quotas}
        quotasLoading={props.quotasLoading} refreshingAllQuotas={props.refreshingAllQuotas}
        refreshingProviders={props.refreshingProviders} nowMs={props.nowMs}
        quotaShowRemaining={props.quotaShowRemaining} onToggleQuotaMode={props.onToggleQuotaMode}
        maskAccounts={props.maskAccounts} onToggleMask={props.onToggleMask} onRefreshQuota={props.onRefreshQuota}
      />
      <OverviewKpiStrip summary={summary} loading={loading} />
      <UsageCostCaveat summary={summary} currency={currency} usdToCny={usdToCny} />
      <OverviewBarChart buckets={summary?.buckets ?? []} hourly={summary?.hourly ?? false} currency={currency} usdToCny={usdToCny} onSelectBucket={onDrillDay} />
      {summary && summary.unpricedModels.length > 0 && (
        <div className="usage-sec-head" style={{ fontSize: "0.85714rem", color: "var(--amber)" }}>
          <span>
            {L(
              `${summary.unpricedModels.length} 个模型暂无官方标价（${summary.unpricedModels.slice(0, 3).join("、")}${summary.unpricedModels.length > 3 ? "…" : ""}），可在下方模型清单点击单价标签自定义价格。`,
              `${summary.unpricedModels.length} models have no list price (${summary.unpricedModels.slice(0, 3).join(", ")}${summary.unpricedModels.length > 3 ? "…" : ""}). Click a price tag below to set custom rates.`,
            )}
          </span>
        </div>
      )}
      {totals && totals.calls === 0 && !loading ? (
        <div className="usage-empty">
          {L("当前时间范围内还没有猫咖对话调用记录，试试切换到「全部」或先和成员聊几句。", "No usage records in this range yet. Try switching to “All” or start a chat first.")}
        </div>
      ) : (
        <OverviewBreakdown
          agentById={agentById} summary={summary} currency={currency} usdToCny={usdToCny}
          sortBy={sortBy} onChangeSort={onChangeSort} collapsed={collapsed} onToggleCollapse={onToggleCollapse}
          onEditModelPrice={onEditModelPrice} onDrillAgent={onDrillAgent} onDrillModel={onDrillModel} onDrillProject={onDrillProject}
        />
      )}
    </>
  );
}
