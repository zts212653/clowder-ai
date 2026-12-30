import { ChevronDown, ChevronRight, Tag } from "lucide-react";
import { useMemo } from "react";
import type { Agent, UsageModelGroup, UsageSummaryResponse } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { fmtMoney, fmtNum, type SortKey } from "./usageFormat";

export interface OverviewBreakdownProps {
  agentById: Map<string, Agent>;
  summary: UsageSummaryResponse | null;
  currency: "USD" | "CNY";
  usdToCny: number;
  sortBy: SortKey;
  onChangeSort: (s: SortKey) => void;
  collapsed: Record<string, boolean>;
  onToggleCollapse: (key: string) => void;
  onEditModelPrice: (m: UsageModelGroup) => void;
  onDrillAgent: (agentId: string) => void;
  onDrillModel: (model: string) => void;
  onDrillProject: (projectId: string) => void;
}

function sortUsageGroups<T extends { totals: { totalTokens: number; costUsd: number; calls: number } }>(
  list: T[],
  sortBy: SortKey,
  nameOf: (x: T) => string,
): T[] {
  return [...list].sort((a, b) => {
    if (sortBy === "cost") return b.totals.costUsd - a.totals.costUsd;
    if (sortBy === "calls") return b.totals.calls - a.totals.calls;
    if (sortBy === "name") return nameOf(a).localeCompare(nameOf(b));
    return b.totals.totalTokens - a.totals.totalTokens;
  });
}

function calcUsageShare(
  itemTotals: { totalTokens: number; calls: number },
  totals?: UsageSummaryResponse["totals"],
): number {
  if (totals && totals.totalTokens > 0) return itemTotals.totalTokens / totals.totalTokens;
  if (totals && totals.calls > 0) return itemTotals.calls / totals.calls;
  return 0;
}

function BreakdownRowMetrics({
  totalTokens,
  calls,
  costUsd,
  outputTokens,
  currency,
  usdToCny,
  extra,
}: {
  totalTokens: number;
  calls: number;
  costUsd: number;
  outputTokens: number;
  currency: "USD" | "CNY";
  usdToCny: number;
  extra?: React.ReactNode;
}) {
  const { L } = useI18n();
  return (
    <div className="usage-row-metrics">
      {extra}
      <div className="usage-row-metric">
        <span className="usage-row-metric-main">{fmtNum(totalTokens)}</span>
        <span className="usage-row-metric-sub">{L(`${calls} 次`, `${calls} calls`)}</span>
      </div>
      <div className="usage-row-metric">
        <span className="usage-row-metric-main">{fmtMoney(costUsd, currency, usdToCny)}</span>
        <span className="usage-row-metric-sub">{L(`出 ${fmtNum(outputTokens)}`, `Out ${fmtNum(outputTokens)}`)}</span>
      </div>
    </div>
  );
}

function BreakdownModelsSection({
  models,
  totals,
  collapsed,
  currency,
  usdToCny,
  onToggleCollapse,
  onEditModelPrice,
  onDrillModel,
}: {
  models: UsageModelGroup[];
  totals?: UsageSummaryResponse["totals"];
  collapsed: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onToggleCollapse: () => void;
  onEditModelPrice: (m: UsageModelGroup) => void;
  onDrillModel: (model: string) => void;
}) {
  const { L } = useI18n();
  return (
    <section>
      <div className="usage-sec-head" style={{ marginBottom: 8 }}>
        <button type="button" className="usage-sec-title" onClick={onToggleCollapse}>
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <span>{L("模型", "Models")}</span>
          <span className="usage-sec-count">{models.length}</span>
        </button>
      </div>
      {!collapsed && (
        <div className="usage-list">
          {models.map((m) => {
            const share = calcUsageShare(m.totals, totals);
            const priceLabel =
              m.priceSource === "custom" ? L("自定义价", "Custom")
                : m.priceSource === "reported" ? L("CLI 报价", "CLI reported")
                  : m.priceSource === "unpriced" ? L("设单价", "Set price")
                    : m.price ? `$${m.price.input}/$${m.price.output}` : L("单价", "Price");
            return (
              <div key={m.model || "__unknown__"} className="usage-list-row is-clickable" onClick={() => onDrillModel(m.model || "__unknown__")} title={L("点击查看该模型的调用明细", "View request details for this model")}>
                <div className="usage-row-who">
                  <div className="usage-row-text">
                    <span className="usage-row-name">{m.displayName || m.model || L("未记录模型", "Unknown model")}</span>
                    <span className="usage-row-sub" style={m.mixedEstimate ? { display: "flex", alignItems: "center", minWidth: 0 } : undefined}>
                      {m.mixedEstimate && <span style={{ flexShrink: 0 }}>{L("混合上限估算", "mixed upper bound")} · </span>}
                      <span style={m.mixedEstimate ? { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } : undefined}>
                        {m.model && m.displayName && m.displayName !== m.model ? `${m.model} · ` : ""}
                        {m.model ? m.adapter || "model" : L("早期历史记录未存模型名", "Legacy record without model name")} · {L("缓存命中", "Cache hit")} {Math.round(m.totals.cacheHitRate * 100)}%
                      </span>
                    </span>
                  </div>
                </div>
                <div className="usage-row-bar-box">
                  <div className="usage-row-track"><div className="usage-row-fill" style={{ width: `${Math.max(2, Math.round(share * 100))}%` }} /></div>
                  <span className="usage-row-share">{Math.round(share * 100)}%</span>
                </div>
                <BreakdownRowMetrics
                  totalTokens={m.totals.totalTokens} calls={m.totals.calls} costUsd={m.totals.costUsd}
                  outputTokens={m.totals.outputTokens} currency={currency} usdToCny={usdToCny}
                  extra={m.model ? (
                    <button
                      type="button"
                      className={`usage-price-btn${m.priceSource === "custom" ? " is-custom" : m.priceSource === "unpriced" ? " is-unpriced" : ""}`}
                      onClick={(e) => { e.stopPropagation(); onEditModelPrice(m); }}
                      title={L("自定义该模型的每百万 Token 单价（USD）", "Set custom USD / 1M token pricing for this model")}
                    >
                      <Tag size={11} /><span>{priceLabel}</span>
                    </button>
                  ) : null}
                />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function OverviewBreakdown({
  agentById, summary, currency, usdToCny, sortBy, onChangeSort,
  collapsed, onToggleCollapse, onEditModelPrice, onDrillAgent, onDrillModel, onDrillProject,
}: OverviewBreakdownProps) {
  const { L } = useI18n();
  const totals = summary?.totals;
  const agents = useMemo(() => sortUsageGroups(summary?.byAgent ?? [], sortBy, (a) => a.name), [summary?.byAgent, sortBy]);
  const models = useMemo(() => sortUsageGroups(summary?.byModel ?? [], sortBy, (m) => m.model), [summary?.byModel, sortBy]);
  const projects = useMemo(() => sortUsageGroups(summary?.byProject ?? [], sortBy, (p) => p.name), [summary?.byProject, sortBy]);

  return (
    <>
      <section>
        <div className="usage-sec-head" style={{ marginBottom: 8 }}>
          <button type="button" className="usage-sec-title" onClick={() => onToggleCollapse("agents")}>
            {collapsed.agents ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            <span>{L("成员", "Members")}</span>
            <span className="usage-sec-count">{agents.length}</span>
          </button>
          <div className="usage-sec-actions">
            <div className="seg">
              {([["tokens", L("Token", "Tokens")], ["cost", L("花费", "Cost")], ["calls", L("调用", "Calls")], ["name", L("名称", "Name")]] as const).map(([k, lbl]) => (
                <button key={k} type="button" className={`seg-btn${sortBy === k ? " is-active" : ""}`} onClick={() => onChangeSort(k)}>{lbl}</button>
              ))}
            </div>
          </div>
        </div>
        {!collapsed.agents && (
          <div className="usage-list">
            {agents.map((ag) => {
              const share = calcUsageShare(ag.totals, totals);
              return (
                <div key={ag.agentId} className="usage-list-row is-clickable" onClick={() => onDrillAgent(ag.agentId)} title={L("点击查看该成员的调用明细", "View request details for this member")}>
                  <div className="usage-row-who">
                    <AgentAvatar agent={agentById.get(ag.agentId) ?? { name: ag.name, displayName: ag.name, adapter: ag.adapter ?? "", color: ag.color ?? "", avatar: "" }} size={AVATAR_SIZE.control} />
                    <div className="usage-row-text">
                      <span className="usage-row-name">{ag.name}</span>
                      <span className="usage-row-sub">
                        {ag.adapter || "cli"} · {L("缓存命中", "Cache hit")} {Math.round(ag.totals.cacheHitRate * 100)}%
                        {ag.totals.medianTps > 0 ? ` · ${ag.totals.medianTps} tok/s` : ""}
                      </span>
                    </div>
                  </div>
                  <div className="usage-row-bar-box">
                    <div className="usage-row-track"><div className="usage-row-fill" style={{ width: `${Math.max(2, Math.round(share * 100))}%`, background: ag.color || "var(--blue)" }} /></div>
                    <span className="usage-row-share">{Math.round(share * 100)}%</span>
                  </div>
                  <BreakdownRowMetrics totalTokens={ag.totals.totalTokens} calls={ag.totals.calls} costUsd={ag.totals.costUsd} outputTokens={ag.totals.outputTokens} currency={currency} usdToCny={usdToCny} />
                </div>
              );
            })}
          </div>
        )}
      </section>

      <BreakdownModelsSection
        models={models} totals={totals} collapsed={Boolean(collapsed.models)}
        currency={currency} usdToCny={usdToCny}
        onToggleCollapse={() => onToggleCollapse("models")}
        onEditModelPrice={onEditModelPrice} onDrillModel={onDrillModel}
      />

      {projects.length > 0 && (
        <section>
          <div className="usage-sec-head" style={{ marginBottom: 8 }}>
            <button type="button" className="usage-sec-title" onClick={() => onToggleCollapse("projects")}>
              {collapsed.projects ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              <span>{L("项目", "Projects")}</span>
              <span className="usage-sec-count">{projects.length}</span>
            </button>
          </div>
          {!collapsed.projects && (
            <div className="usage-list">
              {projects.map((p) => {
                const share = calcUsageShare(p.totals, totals);
                return (
                  <div key={p.projectId} className="usage-list-row is-clickable" onClick={() => onDrillProject(p.projectId)} title={L("点击查看该项目的调用明细", "View request details for this project")}>
                    <div className="usage-row-who">
                      <div className="usage-row-text">
                        <span className="usage-row-name">{p.name}</span>
                        <span className="usage-row-sub">{L(`缓存命中 ${Math.round(p.totals.cacheHitRate * 100)}% · 工具调用 ${p.totals.toolCalls} 次`, `Cache hit ${Math.round(p.totals.cacheHitRate * 100)}% · ${p.totals.toolCalls} tool calls`)}</span>
                      </div>
                    </div>
                    <div className="usage-row-bar-box">
                      <div className="usage-row-track"><div className="usage-row-fill" style={{ width: `${Math.max(2, Math.round(share * 100))}%`, background: "var(--green)" }} /></div>
                      <span className="usage-row-share">{Math.round(share * 100)}%</span>
                    </div>
                    <BreakdownRowMetrics totalTokens={p.totals.totalTokens} calls={p.totals.calls} costUsd={p.totals.costUsd} outputTokens={p.totals.outputTokens} currency={currency} usdToCny={usdToCny} />
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </>
  );
}
