import { Download, X } from "lucide-react";
import type {
  Agent,
  UsageHeatmapResponse,
  UsageLedgerResponse,
  UsageLedgerRow,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { TrendMetric } from "../../lib/usageTrend";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SearchField } from "../../ui/SearchField";
import { SelectField } from "../../ui/SelectField";
import { HeatmapSection } from "./HeatmapSection";
import { SplitTrendSection } from "./SplitTrendSection";
import {
  fmtDuration,
  fmtExact,
  fmtMoney,
  fmtNum,
  fmtTimeShort,
  formatLedgerTimingDetail,
  billingKindLabel,
  priceSourceLabel,
  type HeatMetric,
  type SplitBy,
  type TrendStyle,
} from "./usageFormat";

export interface RequestsTabProps {
  ledgerError: string;
  onRetry: () => void;
  agentById: Map<string, Agent>;
  ledger: UsageLedgerResponse | null;
  loading: boolean;
  heatmap: UsageHeatmapResponse | null;
  heatMetric: HeatMetric;
  onChangeHeatMetric: (m: HeatMetric) => void;
  trendMetric: TrendMetric;
  onChangeTrendMetric: (m: TrendMetric) => void;
  trendStyle: TrendStyle;
  onChangeTrendStyle: (s: TrendStyle) => void;
  splitBy: SplitBy;
  onChangeSplitBy: (s: SplitBy) => void;
  filterAgent: string;
  onChangeAgent: (v: string) => void;
  filterModel: string;
  onChangeModel: (v: string) => void;
  filterProject: string;
  onChangeProject: (v: string) => void;
  filterStatus: string;
  onChangeStatus: (v: string) => void;
  filterDay: string;
  onChangeDay: (v: string) => void;
  filterQ: string;
  onChangeQ: (v: string) => void;
  offset: number;
  onChangeOffset: (o: number) => void;
  expandedRowId: string | null;
  onToggleExpand: (id: string) => void;
  csvUrl: string;
  currency: "USD" | "CNY";
  usdToCny: number;
  onJumpToTopic: (topicId: string, msgId?: string) => void;
}

function RequestsFilterBar({
  ledger, filterAgent, onChangeAgent, filterModel, onChangeModel,
  filterProject, onChangeProject, filterStatus, onChangeStatus,
  filterDay, onChangeDay, filterQ, onChangeQ, csvUrl,
}: Pick<
  RequestsTabProps,
  | "ledger" | "filterAgent" | "onChangeAgent" | "filterModel" | "onChangeModel"
  | "filterProject" | "onChangeProject" | "filterStatus" | "onChangeStatus"
  | "filterDay" | "onChangeDay" | "filterQ" | "onChangeQ" | "csvUrl"
>) {
  const { L } = useI18n();
  return (
    <div className="usage-filters">
      <SelectField
        variant="filter" defaultValue="" ariaLabel={L("按成员筛选", "Filter by member")} value={filterAgent}
        options={[{ value: "", label: L("全部成员", "All Members") }, ...(ledger?.agents ?? []).map((a) => ({ value: a.id, label: a.label, count: a.count }))]}
        onChange={onChangeAgent}
      />
      <SelectField
        variant="filter" defaultValue="" ariaLabel={L("按模型筛选", "Filter by model")} value={filterModel}
        options={[{ value: "", label: L("全部模型", "All Models") }, ...(ledger?.models ?? []).map((m) => ({ value: m.id, label: m.label, count: m.count }))]}
        onChange={onChangeModel}
      />
      <SelectField
        variant="filter" defaultValue="" ariaLabel={L("按项目筛选", "Filter by project")} value={filterProject}
        options={[{ value: "", label: L("全部项目", "All Projects") }, ...(ledger?.projects ?? []).map((p) => ({ value: p.id, label: p.label, count: p.count }))]}
        onChange={onChangeProject}
      />
      <div className="seg">
        {([["all", L("全部", "All")], ["ok", L("成功", "OK")], ["error", L("异常", "Errors")]] as const).map(([id, lbl]) => (
          <button key={id} type="button" className={`seg-btn${filterStatus === id ? " is-active" : ""}`} onClick={() => onChangeStatus(id)}>
            {lbl}
          </button>
        ))}
      </div>
      {filterDay && (
        <span className="usage-day-chip">
          <span>{L(`仅看 ${filterDay}`, `Day: ${filterDay}`)}</span>
          <button type="button" onClick={() => onChangeDay("")} title={L("清除日期筛选", "Clear date filter")}><X size={12} /></button>
        </span>
      )}
      <div className="usage-spacer" />
      <SearchField variant="card" size="sm" className="usage-search" placeholder={L("搜索话题、模型、成员…", "Search topics, models, members…")} value={filterQ} onChange={onChangeQ} />
      <a className="usage-pill-btn" href={csvUrl} download style={{ textDecoration: "none" }}>
        <Download size={12.5} /><span>{L("导出 CSV", "Export CSV")}</span>
      </a>
    </div>
  );
}

function RequestsSpeedTable({ speeds }: { speeds: UsageLedgerResponse["speeds"] }) {
  const { L } = useI18n();
  return (
    <section className="usage-card" style={{ padding: 0, overflow: "hidden" }}>
      <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--hairline)" }}>
        <span className="usage-chart-title">{L("模型速度排行", "Model Speed")}</span>
        <span className="usage-chart-sub">{L("输出 ≥ 20 tokens 的成功回合中位数（有耗时记录时扣除工具等待）", "Median across completed turns with ≥ 20 output tokens (excludes tool wait when recorded)")}</span>
      </div>
      <table className="usage-table">
        <thead>
          <tr>
            <th>{L("模型", "Model")}</th>
            <th className="is-num">{L("输出速度", "Speed")}</th>
            <th className="is-num">{L("首字延迟 (TTFT)", "TTFT")}</th>
            <th className="is-num">{L("平均输出", "Avg Out")}</th>
            <th className="is-num">{L("样本", "Samples")}</th>
          </tr>
        </thead>
        <tbody>
          {speeds.map((sp) => (
            <tr key={sp.model}>
              <td>
                <span style={{ fontWeight: 550, color: "var(--ink-strong)" }}>{sp.displayName || sp.model}</span>
                {sp.adapter && <span style={{ marginLeft: 6, fontSize: "0.78571rem", color: "var(--ink-3)" }}>{sp.adapter}</span>}
              </td>
              <td className="is-num" style={{ fontWeight: 600, color: "var(--ink-strong)" }}>{sp.medianTps} tok/s</td>
              <td className="is-num">{fmtDuration(sp.medianTtftMs)}</td>
              <td className="is-num">{fmtNum(sp.avgOutput)}</td>
              <td className="is-num">{sp.samples}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function RequestsLedgerSection({
  ledgerError, onRetry, agentById, ledger, loading, offset, onChangeOffset,
  expandedRowId, onToggleExpand, currency, usdToCny, onJumpToTopic,
}: Pick<
  RequestsTabProps,
  | "ledgerError" | "onRetry" | "agentById" | "ledger" | "loading" | "offset"
  | "onChangeOffset" | "expandedRowId" | "onToggleExpand" | "currency" | "usdToCny" | "onJumpToTopic"
>) {
  const { L } = useI18n();
  const rows = ledger?.rows ?? [];
  const totalRows = ledger?.totalRows ?? 0;
  const limit = ledger?.limit ?? 50;

  return (
    <section>
      {!ledgerError && (
        <div className="usage-pager" style={{ marginBottom: 6 }}>
          <span>
            {L("共 ", "Total ")}<strong>{fmtExact(totalRows)}</strong>{L(" 条调用", " calls")}
            {ledger ? L(` · 总 Token ${fmtNum(ledger.totals.totalTokens)} · 估算 ${fmtMoney(ledger.totals.costUsd, currency, usdToCny)}`, ` · ${fmtNum(ledger.totals.totalTokens)} tokens · Est. ${fmtMoney(ledger.totals.costUsd, currency, usdToCny)}`) : ""}
          </span>
          {loading && <span>{L("加载中…", "Loading…")}</span>}
        </div>
      )}

      {ledgerError ? (
        <div role="alert" className="usage-empty" style={{ overflowWrap: "anywhere" }}>
          {L("调用明细加载失败", "Failed to load requests")} · {ledgerError}{" "}
          <button type="button" className="usage-pill-btn" onClick={onRetry}>{L("重试", "Retry")}</button>
        </div>
      ) : loading && !ledger ? null : rows.length === 0 ? (
        <div className="usage-empty">{L("没有符合筛选条件的调用记录", "No matching request records")}</div>
      ) : (
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>{L("时间", "Time")}</th><th>{L("话题", "Topic")}</th><th>{L("成员", "Member")}</th><th>{L("模型", "Model")}</th>
                <th className="is-num">{L("输入 / 缓存", "In / Cache")}</th><th className="is-num">{L("输出", "Out")}</th>
                <th className="is-num">{L("耗时 / 速度", "Time / Speed")}</th><th className="is-num">{L("花费", "Cost")}</th><th>{L("状态", "Status")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <LedgerTableRow
                  key={r.messageId} row={r} agent={agentById.get(r.agentId)}
                  isOpen={expandedRowId === r.messageId} currency={currency} usdToCny={usdToCny}
                  onToggle={() => onToggleExpand(r.messageId)} onJump={() => onJumpToTopic(r.topicId, r.messageId)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {totalRows > limit && (
        <div className="usage-pager" style={{ marginTop: 10 }}>
          <span>{L(`第 ${offset + 1} – ${Math.min(totalRows, offset + rows.length)} 条，共 ${totalRows} 条`, `Showing ${offset + 1}–${Math.min(totalRows, offset + rows.length)} of ${totalRows}`)}</span>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="usage-pill-btn" disabled={offset <= 0} onClick={() => onChangeOffset(Math.max(0, offset - limit))}>{L("上一页", "Previous")}</button>
            <button type="button" className="usage-pill-btn" disabled={offset + limit >= totalRows} onClick={() => onChangeOffset(offset + limit)}>{L("下一页", "Next")}</button>
          </div>
        </div>
      )}
    </section>
  );
}

export function RequestsTab(props: RequestsTabProps) {
  const {
    agentById, ledger, heatmap, heatMetric, onChangeHeatMetric, trendMetric, onChangeTrendMetric,
    trendStyle, onChangeTrendStyle, splitBy, onChangeSplitBy, filterDay, onChangeDay, currency, usdToCny,
  } = props;

  return (
    <>
      <RequestsFilterBar {...props} />
      {heatmap && (
        <HeatmapSection
          heatmap={heatmap} metric={heatMetric} onChangeMetric={onChangeHeatMetric}
          selectedDay={filterDay} onSelectDay={(d) => onChangeDay(d === filterDay ? "" : d)}
          currency={currency} usdToCny={usdToCny}
        />
      )}
      {ledger && ledger.buckets.length > 0 && ledger.series.length > 0 && (
        <SplitTrendSection
          agentById={agentById} ledger={ledger} metric={trendMetric} onChangeMetric={onChangeTrendMetric}
          style={trendStyle} onChangeStyle={onChangeTrendStyle} splitBy={splitBy} onChangeSplitBy={onChangeSplitBy}
          currency={currency} usdToCny={usdToCny}
        />
      )}
      {ledger && ledger.speeds.length > 0 && <RequestsSpeedTable speeds={ledger.speeds} />}
      <RequestsLedgerSection {...props} />
    </>
  );
}

function LedgerRowDetail({ row }: { row: UsageLedgerRow }) {
  const { L, resolvedLocale } = useI18n();
  const priceLabel = priceSourceLabel(row.priceSource, L);
  const billingLabel = billingKindLabel(row.billingKind, L);
  return (
    <tr>
      <td colSpan={9} className="usage-detail-cell">
        <div className="usage-detail-grid">
          <div>
            <div className="usage-detail-k">
              {L("输入 / 缓存读 / 缓存写", "Input / Cache Read / Write")}
            </div>
            <div className="usage-detail-v">
              {fmtExact(row.inputTokens)} / {fmtExact(row.cacheReadTokens)} /{" "}
              {fmtExact(row.cacheWriteTokens)}
            </div>
          </div>
          <div>
            <div className="usage-detail-k">
              {L("输出 / 推理 Token", "Output / Reasoning Tokens")}
            </div>
            <div className="usage-detail-v">
              {fmtExact(row.outputTokens)} / {fmtExact(row.reasoningTokens)}
            </div>
          </div>
          <div>
            <div className="usage-detail-k">{L("首字延迟 / 工具调用", "TTFT / Tool Calls")}</div>
            <div className="usage-detail-v">
              {formatLedgerTimingDetail(row, resolvedLocale)}
            </div>
          </div>
          <div>
            <div className="usage-detail-k">
              {L("项目 / 通道 / 计价来源", "Project / Channel / Pricing")}
            </div>
            <div className="usage-detail-v">
              {row.projectName || L("无", "None")} ·{" "}
              {row.channel === "dm" ? L("私聊", "DM") : L("公屏", "Public")} · {priceLabel} · {billingLabel}
              {row.mixedEstimate ? ` · ${L("混合模型上限估算", "mixed-model upper-bound estimate")}` : ""}
            </div>
          </div>
          {row.errorText && (
            <div style={{ gridColumn: "1 / -1" }}>
              <div className="usage-detail-k">{L("错误信息", "Error")}</div>
              <div className="usage-detail-v" style={{ color: "var(--danger)" }}>
                {row.errorText}
              </div>
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}

function LedgerTableRow({
  row,
  agent,
  isOpen,
  currency,
  usdToCny,
  onToggle,
  onJump,
}: {
  row: UsageLedgerRow;
  agent?: Agent;
  isOpen: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onToggle: () => void;
  onJump: () => void;
}) {
  const { L } = useI18n();
  const isErr = row.status === "error" || row.status === "interrupted";
  return (
    <>
      <tr className="usage-tr-data" onClick={onToggle}>
        <td style={{ whiteSpace: "nowrap", color: "var(--ink-2)" }}>{fmtTimeShort(row.createdAt)}</td>
        <td>
          <button
            type="button"
            className="usage-topic-link"
            onClick={(e) => {
              e.stopPropagation();
              onJump();
            }}
            title={L(`跳转到话题「${row.topicTitle}」`, `Open topic “${row.topicTitle}”`)}
          >
            {row.topicTitle}
          </button>
        </td>
        <td style={{ whiteSpace: "nowrap" }}>
          <span className="usage-member-cell">
            <AgentAvatar
              agent={
                agent ?? {
                  name: row.agentName,
                  displayName: row.agentName,
                  adapter: row.adapter ?? "",
                  color: "",
                  avatar: "",
                }
              }
              size={AVATAR_SIZE.compact}
            />
            <span>{row.agentName}</span>
          </span>
        </td>
        <td style={{ whiteSpace: "nowrap", color: "var(--ink-2)" }}>
          {row.model || L("未记录模型", "Unknown model")}
        </td>
        <td className="is-num">
          {fmtNum(row.inputTokens)}
          {row.cacheReadTokens > 0 && (
            <span style={{ color: "var(--ink-3)", marginLeft: 4 }}>
              +{fmtNum(row.cacheReadTokens)}
            </span>
          )}
        </td>
        <td className="is-num">{fmtNum(row.outputTokens)}</td>
        <td className="is-num" style={{ whiteSpace: "nowrap" }}>
          {fmtDuration(row.durationMs)}
          {row.tps > 0 && <span style={{ color: "var(--ink-3)", marginLeft: 5 }}>{row.tps}t/s</span>}
        </td>
        <td className="is-num" style={{ fontWeight: 550 }}>
          {fmtMoney(row.costUsd, currency, usdToCny)}
        </td>
        <td>
          <span className={`usage-status-pill ${isErr ? "is-err" : "is-ok"}`}>
            {row.status === "complete"
              ? L("成功", "OK")
              : row.status === "interrupted"
                ? L("中断", "Stopped")
                : L("异常", "Error")}
          </span>
        </td>
      </tr>
      {isOpen && <LedgerRowDetail row={row} />}
    </>
  );
}
