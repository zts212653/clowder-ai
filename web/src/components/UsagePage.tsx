import { useEffect, useMemo, useState } from "react";
import { usageRequestsCsvUrl, type Agent, type UsageModelGroup } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { resolveQuotaLocateAction, toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { ModelPriceModal } from "./usage/ModelPriceModal";
import { OverviewTab } from "./usage/OverviewTab";
import { RequestsTab } from "./usage/RequestsTab";
import { TopicsTab } from "./usage/TopicsTab";
import { fmtMoney, type UsagePageProps, type UsageTab } from "./usage/usageFormat";
import { useUsageData } from "./usage/useUsageData";
import { useUsageFilters } from "./usage/useUsageFilters";
import "./UsagePage.css";
import "./UsageQuotas.css";
import "./UsagePriceModal.css";

function UsageTopbar({
  tab,
  onChangeTab,
  filterState,
  currency,
  heroCost,
  refreshing,
  onToggleCurrency,
  onRefreshAll,
}: {
  tab: UsageTab;
  onChangeTab: (next: UsageTab) => void;
  filterState: ReturnType<typeof useUsageFilters>;
  currency: "USD" | "CNY";
  heroCost: string;
  refreshing: boolean;
  onToggleCurrency: () => void;
  onRefreshAll: () => void;
}) {
  const { L } = useI18n();
  return (
    <header className="usage-topbar">
      <div className="seg" role="tablist" aria-label={L("用量视图", "Usage views")}>
        {([["overview", L("概览", "Overview")], ["requests", L("明细", "Requests")], ["topics", L("话题", "Topics")]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={`seg-btn${tab === id ? " is-active" : ""}`} onClick={() => onChangeTab(id)}>
            {label}
          </button>
        ))}
      </div>
      <div className="seg" role="group" aria-label={L("时间范围", "Date range")}>
        {([["today", L("今天", "Today")], ["24h", "24h"], ["7d", L("7 天", "7d")], ["30d", L("30 天", "30d")], ["all", L("全部", "All")], ["custom", L("自定义", "Custom")]] as const).map(([id, label]) => (
          <button key={id} type="button" className={`seg-btn${filterState.period === id ? " is-active" : ""}`} onClick={() => filterState.selectPeriod(id)}>
            {label}
          </button>
        ))}
      </div>
      {filterState.period === "custom" && (
        <div className="usage-range-custom">
          <input type="date" className="usage-date-input" value={filterState.customFrom} onChange={(e) => filterState.setCustomFrom(e.target.value)} aria-label={L("开始日期", "Start date")} />
          <span>→</span>
          <input type="date" className="usage-date-input" value={filterState.customTo} onChange={(e) => filterState.setCustomTo(e.target.value)} aria-label={L("结束日期", "End date")} />
        </div>
      )}
      <div className="usage-spacer" />
      <div className="usage-topbar-right">
        <button type="button" className="usage-pill-btn" onClick={onToggleCurrency} title={L("切换显示币种（USD / CNY）", "Switch currency (USD / CNY)")}>
          {currency === "USD" ? "$ USD" : "¥ CNY"}
        </button>
        <button type="button" className="usage-pill-btn" onClick={onRefreshAll} disabled={refreshing} title={L("刷新用量与本机额度", "Refresh usage and local quotas")}>
          <RefreshSpinner active={refreshing} size={12.5} />
          <span>{L("刷新", "Refresh")}</span>
        </button>
        <div className="usage-cost-hero" title={L("按官方标价及自定义单价估算", "Estimated from list and custom token prices")}>
          <span className="usage-cost-val">≈ {heroCost}</span>
          <span className="usage-cost-note">{L("标价", "Est.")}</span>
        </div>
      </div>
    </header>
  );
}

interface UsageTabBodyProps {
  tab: UsageTab;
  agentById: Map<string, Agent>;
  data: ReturnType<typeof useUsageData>;
  filterState: ReturnType<typeof useUsageFilters>;
  quotaShowRemaining: boolean;
  maskAccounts: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onToggleMask: () => void;
  onEditModelPrice: (m: UsageModelGroup) => void;
  onDrillDay: (dateKey: string) => void;
  onSwitchTab: (tab: UsageTab) => void;
  onJumpToTopic: (topicId: string) => void;
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
}

function UsageTabBody({
  tab, agentById, data, filterState, quotaShowRemaining, maskAccounts,
  currency, usdToCny, onToggleMask, onEditModelPrice, onDrillDay,
  onSwitchTab, onJumpToTopic, onOpenAccountSettings,
}: UsageTabBodyProps) {
  if (tab === "overview") {
    return (
      <OverviewTab
        onOpenAccountSettings={onOpenAccountSettings} agentById={agentById} summary={data.summary}
        loading={data.summaryLoading} quotas={data.quotas} quotasLoading={data.quotasInitialLoading}
        refreshingAllQuotas={data.refreshingAllQuotas} refreshingProviders={data.refreshingProviders}
        nowMs={data.nowMs} quotaShowRemaining={quotaShowRemaining} onToggleQuotaMode={toggleQuotaDisplay}
        maskAccounts={maskAccounts} onToggleMask={onToggleMask}
        onRefreshQuota={(prov, accId) => void data.loadQuotas(true, prov, accId)}
        currency={currency} usdToCny={usdToCny} sortBy={filterState.sortBy} onChangeSort={filterState.setSortBy}
        collapsed={filterState.collapsed} onToggleCollapse={filterState.toggleCollapse}
        onEditModelPrice={onEditModelPrice} onDrillDay={onDrillDay}
        onDrillAgent={(agentId) => { filterState.updateFilter("agent", agentId); onSwitchTab("requests"); }}
        onDrillModel={(model) => { filterState.updateFilter("model", model); onSwitchTab("requests"); }}
        onDrillProject={(projectId) => { filterState.updateFilter("project", projectId); onSwitchTab("requests"); }}
      />
    );
  }
  if (tab === "requests") {
    return (
      <RequestsTab
        ledgerError={data.ledgerError} onRetry={data.loadLedger} agentById={agentById}
        ledger={data.ledger} loading={data.ledgerLoading} heatmap={data.heatmap}
        heatMetric={filterState.heatMetric} onChangeHeatMetric={filterState.setHeatMetric}
        trendMetric={filterState.trendMetric} onChangeTrendMetric={filterState.setTrendMetric}
        trendStyle={filterState.trendStyle} onChangeTrendStyle={filterState.setTrendStyle}
        splitBy={filterState.splitBy} onChangeSplitBy={filterState.setSplitBy}
        filterAgent={filterState.filters.agent} onChangeAgent={(v) => filterState.updateFilter("agent", v)}
        filterModel={filterState.filters.model} onChangeModel={(v) => filterState.updateFilter("model", v)}
        filterProject={filterState.filters.project} onChangeProject={(v) => filterState.updateFilter("project", v)}
        filterStatus={filterState.filters.status} onChangeStatus={(v) => filterState.updateFilter("status", v)}
        filterDay={filterState.filters.day} onChangeDay={(v) => filterState.updateFilter("day", v)}
        filterQ={filterState.filters.q} onChangeQ={(v) => filterState.updateFilter("q", v)}
        offset={filterState.ledgerOffset} onChangeOffset={filterState.setLedgerOffset}
        expandedRowId={filterState.expandedRowId} onToggleExpand={filterState.toggleExpandRow}
        csvUrl={usageRequestsCsvUrl({
          ...filterState.rangeParams,
          agentId: filterState.filters.agent || undefined,
          model: filterState.filters.model || undefined,
          projectId: filterState.filters.project || undefined,
          status: filterState.filters.status !== "all" ? filterState.filters.status : undefined,
          day: filterState.filters.day || undefined,
          q: filterState.filters.q.trim() || undefined,
        })}
        currency={currency} usdToCny={usdToCny} onJumpToTopic={onJumpToTopic}
      />
    );
  }
  return (
    <TopicsTab
      agentById={agentById} summary={data.summary} loading={data.summaryLoading}
      currency={currency} usdToCny={usdToCny} query={filterState.topicQ}
      onChangeQuery={filterState.setTopicQ} sortKey={filterState.topicSort}
      onChangeSort={filterState.setTopicSort} onJumpToTopic={onJumpToTopic}
    />
  );
}

export function UsagePage({
  quotaTarget,
  onQuotaLocated,
  agents: knownAgents = [],
  onJumpToTopic,
  onOpenAccountSettings,
}: UsagePageProps) {
  const agentById = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of knownAgents) m.set(a.id, a);
    return m;
  }, [knownAgents]);

  const [tab, setTab] = useState<UsageTab>("overview");
  const [maskAccounts, setMaskAccounts] = useState<boolean>(false);
  const [editingModel, setEditingModel] = useState<UsageModelGroup | null>(null);
  const quotaShowRemaining = useQuotaDisplay();

  const filterState = useUsageFilters();
  const data = useUsageData({
    tab, tz: filterState.tz, rangeParams: filterState.rangeParams,
    filters: filterState.filters, splitBy: filterState.splitBy, ledgerOffset: filterState.ledgerOffset,
  });

  useEffect(() => {
    const action = resolveQuotaLocateAction(tab, quotaTarget);
    if (action === "switch_overview") setTab("overview");
    else if (action === "clear") onQuotaLocated?.();
  }, [tab, quotaTarget, data.quotas, onQuotaLocated]);

  const currency = data.settings.currency;
  const usdToCny = data.settings.usdToCny || 7.25;
  const changeTab = (next: UsageTab) => {
    if (quotaTarget) onQuotaLocated?.();
    setTab(next);
  };
  const handleDrillDay = (dateKey: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      filterState.updateFilter("day", dateKey);
      changeTab("requests");
    }
  };
  const activeTotals = tab === "requests" && data.ledger ? data.ledger.totals : data.summary?.totals;
  const heroCost = activeTotals ? fmtMoney(activeTotals.costUsd, currency, usdToCny) : "—";

  return (
    <div className="usage-page">
      <UsageTopbar
        tab={tab} onChangeTab={changeTab} filterState={filterState} currency={currency} heroCost={heroCost}
        refreshing={data.summaryLoading || data.refreshingAllQuotas}
        onToggleCurrency={() => void data.toggleCurrency()} onRefreshAll={data.refreshAll}
      />
      <div className="usage-scroll">
        <div className="usage-container">
          <UsageTabBody
            tab={tab} agentById={agentById} data={data} filterState={filterState}
            quotaShowRemaining={quotaShowRemaining} maskAccounts={maskAccounts}
            currency={currency} usdToCny={usdToCny}
            onToggleMask={() => setMaskAccounts((v) => !v)}
            onEditModelPrice={setEditingModel} onDrillDay={handleDrillDay}
            onSwitchTab={changeTab} onJumpToTopic={onJumpToTopic}
            onOpenAccountSettings={onOpenAccountSettings}
          />
        </div>
      </div>
      {editingModel && (
        <ModelPriceModal
          model={editingModel} onClose={() => setEditingModel(null)}
          onSave={(price) => { setEditingModel(null); void data.saveModelPrice(editingModel.model, price); }}
        />
      )}
    </div>
  );
}
