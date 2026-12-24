import { ArrowUpRight } from "lucide-react";
import { useMemo } from "react";
import type { Agent, UsageSummaryResponse } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SearchField } from "../../ui/SearchField";
import { fmtDuration, fmtExact, fmtMoney, fmtNum, fmtTimeShort } from "./usageFormat";

export interface TopicsTabProps {
  agentById: Map<string, Agent>;
  summary: UsageSummaryResponse | null;
  loading: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  query: string;
  onChangeQuery: (q: string) => void;
  sortKey: "tokens" | "cost" | "calls";
  onChangeSort: (s: "tokens" | "cost" | "calls") => void;
  onJumpToTopic: (topicId: string) => void;
}

function TopicsHourlyCard({ byHour }: { byHour: NonNullable<UsageSummaryResponse["byHour"]> }) {
  const { L } = useI18n();
  const maxHourCalls = Math.max(1, ...byHour.map((h) => h.calls));
  return (
    <section className="usage-card">
      <div className="usage-chart-header" style={{ marginBottom: 4 }}>
        <span className="usage-chart-title">{L("24 小时活跃分布", "24-Hour Activity")}</span>
        <span className="usage-chart-max">{L(`峰值 ${maxHourCalls} 次/时`, `Peak ${maxHourCalls}/hr`)}</span>
      </div>
      <svg className="usage-hours-svg" viewBox="0 0 480 110" preserveAspectRatio="none">
        {byHour.map((hb) => {
          const h = hb.calls > 0 ? Math.max(4, (hb.calls / maxHourCalls) * 96) : 2;
          return (
            <g key={hb.hour}>
              <rect x={hb.hour * 20 + 3} y={104 - h} width={14} height={h} rx={2.5} fill={hb.calls > 0 ? "var(--blue)" : "var(--hairline)"} opacity={hb.calls > 0 ? 0.8 : 1}>
                <title>{L(`${String(hb.hour).padStart(2, "0")}:00 · ${hb.calls} 次调用 · ${fmtNum(hb.tokens)} tokens`, `${String(hb.hour).padStart(2, "0")}:00 · ${hb.calls} calls · ${fmtNum(hb.tokens)} tokens`)}</title>
              </rect>
            </g>
          );
        })}
      </svg>
      <div className="usage-axis-labels"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
    </section>
  );
}

function TopicsMemberBreakdownCard({
  byAgent,
  agentById,
}: {
  byAgent: NonNullable<UsageSummaryResponse["byAgent"]>;
  agentById: Map<string, Agent>;
}) {
  const { L } = useI18n();
  const maxAgentTokens = Math.max(1, ...byAgent.map((x) => x.totals.totalTokens));
  return (
    <section className="usage-card">
      <div className="usage-chart-title">{L("成员贡献分布", "Member Breakdown")}</div>
      {byAgent.length === 0 ? (
        <div style={{ padding: "24px 0", fontSize: "0.85714rem", color: "var(--ink-3)" }}>{L("暂无数据", "No data")}</div>
      ) : (
        <div className="usage-mini-bars">
          {byAgent.slice(0, 6).map((a) => (
            <div key={a.agentId} className="usage-mini-bar-row">
              <div className="usage-mini-bar-top">
                <span className="usage-mini-bar-name is-member">
                  <AgentAvatar agent={agentById.get(a.agentId) ?? { name: a.name, displayName: a.name, adapter: a.adapter ?? "", color: a.color ?? "", avatar: "" }} size={AVATAR_SIZE.compact} />
                  <span className="usage-mini-bar-label">{a.name}</span>
                </span>
                <span className="usage-mini-bar-val">{L(`${a.totals.calls} 次`, `${a.totals.calls} calls`)} · {fmtNum(a.totals.totalTokens)}</span>
              </div>
              <div className="usage-row-track">
                <div className="usage-row-fill" style={{ width: `${Math.max(3, Math.round((a.totals.totalTokens / maxAgentTokens) * 100))}%`, background: a.color || "var(--blue)" }} />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function TopicsInsightCards({
  agentById, summary, topTopics, currency, usdToCny, onJumpToTopic,
}: {
  agentById: Map<string, Agent>;
  summary: UsageSummaryResponse | null;
  topTopics: NonNullable<UsageSummaryResponse["byTopic"]>;
  currency: "USD" | "CNY";
  usdToCny: number;
  onJumpToTopic: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const topProjects = (summary?.byProject ?? []).slice(0, 6);
  const topTopicMax = Math.max(1, ...topTopics.map((t) => t.totals.totalTokens));
  const topProjMax = Math.max(1, ...topProjects.map((p) => p.totals.totalTokens));

  return (
    <div className="usage-insight-grid">
      <section className="usage-card">
        <div className="usage-chart-title">{L("最耗话题 Top", "Top Topics")}</div>
        {topTopics.length === 0 ? (
          <div style={{ padding: "24px 0", fontSize: "0.85714rem", color: "var(--ink-3)" }}>{L("暂无数据", "No data")}</div>
        ) : (
          <div className="usage-mini-bars">
            {topTopics.map((t) => (
              <div key={t.topicId} className="usage-mini-bar-row" style={{ cursor: "pointer" }} onClick={() => onJumpToTopic(t.topicId)}>
                <div className="usage-mini-bar-top">
                  <span className="usage-mini-bar-name">{t.title}</span>
                  <span className="usage-mini-bar-val">{fmtNum(t.totals.totalTokens)} · {fmtMoney(t.totals.costUsd, currency, usdToCny)}</span>
                </div>
                <div className="usage-row-track">
                  <div className="usage-row-fill" style={{ width: `${Math.max(3, Math.round((t.totals.totalTokens / topTopicMax) * 100))}%` }} />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <TopicsHourlyCard byHour={summary?.byHour ?? []} />

      <section className="usage-card">
        <div className="usage-chart-title">{L("项目消耗分布", "Top Projects")}</div>
        {topProjects.length === 0 ? (
          <div style={{ padding: "24px 0", fontSize: "0.85714rem", color: "var(--ink-3)" }}>{L("暂无数据", "No data")}</div>
        ) : (
          <div className="usage-mini-bars">
            {topProjects.map((p) => (
              <div key={p.projectId} className="usage-mini-bar-row">
                <div className="usage-mini-bar-top">
                  <span className="usage-mini-bar-name">{p.name}</span>
                  <span className="usage-mini-bar-val">{fmtNum(p.totals.totalTokens)} · {fmtMoney(p.totals.costUsd, currency, usdToCny)}</span>
                </div>
                <div className="usage-row-track">
                  <div className="usage-row-fill" style={{ width: `${Math.max(3, Math.round((p.totals.totalTokens / topProjMax) * 100))}%`, background: "var(--green)" }} />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <TopicsMemberBreakdownCard byAgent={summary?.byAgent ?? []} agentById={agentById} />
    </div>
  );
}

function TopicsListSection({
  topics, totals, loading, currency, usdToCny, query, onChangeQuery, sortKey, onChangeSort, onJumpToTopic,
}: {
  topics: NonNullable<UsageSummaryResponse["byTopic"]>;
  totals?: UsageSummaryResponse["totals"];
  loading: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  query: string;
  onChangeQuery: (q: string) => void;
  sortKey: "tokens" | "cost" | "calls";
  onChangeSort: (s: "tokens" | "cost" | "calls") => void;
  onJumpToTopic: (topicId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <section>
      <div className="usage-sec-head" style={{ marginBottom: 10 }}>
        <span className="usage-sec-title" style={{ cursor: "default" }}>
          {L("话题消耗清单", "Usage by Topic")}
          <span className="usage-sec-count">{topics.length}</span>
        </span>
        <div className="usage-sec-actions">
          <div className="usage-segs">
            {([["tokens", L("按 Token", "Tokens")], ["cost", L("按花费", "Cost")], ["calls", L("按回合", "Turns")]] as const).map(([k, lbl]) => (
              <button key={k} type="button" className={`usage-seg${sortKey === k ? " is-active" : ""}`} onClick={() => onChangeSort(k)}>{lbl}</button>
            ))}
          </div>
          <SearchField variant="card" size="sm" className="usage-search" placeholder={L("筛选话题或项目…", "Filter topics or projects…")} value={query} onChange={onChangeQuery} />
        </div>
      </div>

      {topics.length === 0 && !loading ? (
        <div className="usage-empty">{L("没有匹配的话题消耗记录", "No matching topic usage records")}</div>
      ) : (
        <div className="usage-list">
          {topics.map((t) => {
            const share = totals && totals.totalTokens > 0 ? t.totals.totalTokens / totals.totalTokens : totals && totals.calls > 0 ? t.totals.calls / totals.calls : 0;
            return (
              <div key={t.topicId} className="usage-list-row is-clickable" onClick={() => onJumpToTopic(t.topicId)}>
                <div className="usage-row-who">
                  <div className="usage-row-text">
                    <span className="usage-row-name">{t.title}<ArrowUpRight size={12} style={{ marginLeft: 4, verticalAlign: "-1px", color: "var(--ink-3)" }} /></span>
                    <span className="usage-row-sub">
                      {t.projectName || L("未关联项目", "No project")}
                      {t.lastActiveAt ? L(` · 最近活跃 ${fmtTimeShort(t.lastActiveAt)}`, ` · Active ${fmtTimeShort(t.lastActiveAt)}`) : ""}
                      {t.totals.cacheHitRate > 0 ? L(` · 缓存命中 ${Math.round(t.totals.cacheHitRate * 100)}%`, ` · Cache hit ${Math.round(t.totals.cacheHitRate * 100)}%`) : ""}
                      {t.totals.toolCalls > 0 ? L(` · ${t.totals.toolCalls} 次工具调用`, ` · ${t.totals.toolCalls} tool calls`) : ""}
                    </span>
                  </div>
                </div>
                <div className="usage-row-bar-box">
                  <div className="usage-row-track"><div className="usage-row-fill" style={{ width: `${Math.max(2, Math.round(share * 100))}%` }} /></div>
                  <span className="usage-row-share">{Math.round(share * 100)}%</span>
                </div>
                <div className="usage-row-metrics">
                  <div className="usage-row-metric">
                    <span className="usage-row-metric-main">{fmtNum(t.totals.totalTokens)}</span>
                    <span className="usage-row-metric-sub">{L(`${t.totals.calls} 回合`, `${t.totals.calls} turns`)}</span>
                  </div>
                  <div className="usage-row-metric">
                    <span className="usage-row-metric-main">{fmtMoney(t.totals.costUsd, currency, usdToCny)}</span>
                    <span className="usage-row-metric-sub">{fmtDuration(t.totals.durationMs)}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function TopicsTab({
  agentById, summary, loading, currency, usdToCny, query, onChangeQuery, sortKey, onChangeSort, onJumpToTopic,
}: TopicsTabProps) {
  const { L } = useI18n();
  const topics = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (summary?.byTopic ?? []).filter((t) => !q || t.title.toLowerCase().includes(q) || (t.projectName ?? "").toLowerCase().includes(q));
    return [...list].sort((a, b) => {
      if (sortKey === "cost") return b.totals.costUsd - a.totals.costUsd;
      if (sortKey === "calls") return b.totals.calls - a.totals.calls;
      return b.totals.totalTokens - a.totals.totalTokens;
    });
  }, [summary?.byTopic, query, sortKey]);
  const totals = summary?.totals;

  return (
    <>
      <section className="usage-kpi-strip">
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{summary?.activeTopics ?? 0}</div>
          <div className="usage-kpi-label">{L("活跃话题", "ACTIVE TOPICS")}</div>
          <div className="usage-kpi-sub">{L("本周期内产生调用的话题", "Topics with activity in this range")}</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtExact(totals?.calls ?? 0)}</div>
          <div className="usage-kpi-label">{L("成员回合", "TURNS")}</div>
          <div className="usage-kpi-sub">{L(`累计耗时 ${fmtDuration(totals?.durationMs ?? 0)}`, `Total time ${fmtDuration(totals?.durationMs ?? 0)}`)}</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtExact(totals?.toolCalls ?? 0)}</div>
          <div className="usage-kpi-label">{L("工具调用", "TOOL CALLS")}</div>
          <div className="usage-kpi-sub">{L("读写文件、命令与检索总计", "File ops, commands & search total")}</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtMoney(totals?.costUsd ?? 0, currency, usdToCny)}</div>
          <div className="usage-kpi-label">{L("估算花费", "EST. COST")}</div>
          <div className="usage-kpi-sub">{L(`总计 ${fmtNum(totals?.totalTokens ?? 0)} tokens`, `${fmtNum(totals?.totalTokens ?? 0)} tokens total`)}</div>
        </div>
      </section>
      <TopicsInsightCards agentById={agentById} summary={summary} topTopics={topics.slice(0, 6)} currency={currency} usdToCny={usdToCny} onJumpToTopic={onJumpToTopic} />
      <TopicsListSection topics={topics} totals={totals} loading={loading} currency={currency} usdToCny={usdToCny} query={query} onChangeQuery={onChangeQuery} sortKey={sortKey} onChangeSort={onChangeSort} onJumpToTopic={onJumpToTopic} />
    </>
  );
}
