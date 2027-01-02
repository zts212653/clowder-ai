import { useEffect, useMemo, useState } from "react";
import { usageRequestsCsvUrl, type Agent, type UsageModelGroup } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { usePageTab } from "../lib/navHistory";
import { drillUsageDay, resolveQuotaLocateAction, selectUsageTab, toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import { PageHeader, PageHeaderTabs } from "../ui/PageHeader";
import { SelectField } from "../ui/SelectField";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { ModelPriceModal } from "./usage/ModelPriceModal";
import { OverviewTab } from "./usage/OverviewTab";
import { RequestsTab } from "./usage/RequestsTab";
import { TopicsTab } from "./usage/TopicsTab";
import { fmtDateRange, fmtMoney, type UsagePageProps, type UsageTab } from "./usage/usageFormat";
import { useUsageData } from "./usage/useUsageData";
import { useUsageFilters } from "./usage/useUsageFilters";
import "./UsagePage.css";
import "./usage/UsageCharts.css";
import "./UsageQuotas.css";
import "./UsagePriceModal.css";

function UsageRangeSelect({ filterState }: { filterState: ReturnType<typeof useUsageFilters> }) {
  const { L } = useI18n();
  const { period, customFrom, customTo } = filterState;
  const isCustom = period === "custom";
  return (
    <SelectField
      align="right"
      ariaLabel={L("时间范围", "Date range")}
      value={period}
      options={[
        { value: "today", label: L("今天", "Today") },
        { value: "24h", label: "24h" },
        { value: "7d", label: L("7 天", "7d") },
        { value: "30d", label: L("30 天", "30d") },
        { value: "all", label: L("全部", "All") },
        { value: "custom", label: L("自定义", "Custom"), keepOpen: true },
      ]}
      onChange={filterState.selectPeriod}
      notifyReselect
      triggerLabel={isCustom ? fmtDateRange(customFrom, customTo) || undefined : undefined}
      footer={isCustom && (
        <div className="usage-range-custom">
          <label>
            <span>{L("开始", "From")}</span>
            <input type="date" className="usage-date-input" value={customFrom} onChange={(e) => filterState.setCustomFrom(e.target.value)} />
          </label>
          <label>
            <span>{L("结束", "To")}</span>
            <input type="date" className="usage-date-input" value={customTo} onChange={(e) => filterState.setCustomTo(e.target.value)} />
          </label>
        </div>
      )}
    />
  );
}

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
    <PageHeader
      title={L("用量", "Usage")}
      tabs={
        <PageHeaderTabs
          ariaLabel={L("用量视图", "Usage views")}
          items={[
            { id: "overview", label: L("概览", "Overview") },
            { id: "requests", label: L("明细", "Requests") },
            { id: "topics", label: L("话题", "Topics") },
          ]}
          value={tab}
          onChange={onChangeTab}
        />
      }
    >
      <div className="usage-cost-hero" title={L("按目录标价、自定义单价、CLI 报价估算；按量/订阅归属按当前账号推断", "Estimated from catalog prices, custom rates, and CLI-reported costs; pay-as-you-go vs subscription is inferred from the current account")}>
        <span className="usage-cost-val">≈ {heroCost}</span>
        <span className="usage-cost-note">{L("标价", "Est.")}</span>
      </div>
      <button type="button" className="btn ghost btn-sm" onClick={onToggleCurrency} title={L("切换显示币种（USD / CNY）", "Switch currency (USD / CNY)")}>
        {currency === "USD" ? "$ USD" : "¥ CNY"}
      </button>
      <UsageRangeSelect filterState={filterState} />
      <button type="button" className="icon-btn" onClick={onRefreshAll} disabled={refreshing} title={L("刷新用量与本机额度", "Refresh usage and local quotas")} aria-label={L("刷新用量与本机额度", "Refresh usage and local quotas")}>
        <RefreshSpinner active={refreshing} size={14} />
      </button>
    </PageHeader>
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

  const [tab, setTab] = usePageTab<UsageTab>("usage", "overview");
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
  const changeTab = (next: UsageTab) => selectUsageTab(next, quotaTarget, onQuotaLocated, setTab);
  const handleDrillDay = (dateKey: string) =>
    drillUsageDay(dateKey, (day) => filterState.updateFilter("day", day), changeTab);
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
