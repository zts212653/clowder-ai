import { ChevronRight, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  api,
  type CommonsOverview,
  type CommonsRowsPage,
  type UsageQuotasResponse,
  type UsageSummaryResponse,
} from "../../../lib/api";

interface Props {
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function MobileUsageCommonsPage({ L, showToast }: Props) {
  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [quotas, setQuotas] = useState<UsageQuotasResponse | null>(null);
  const [commons, setCommons] = useState<CommonsOverview | null>(null);
  const [activeTable, setActiveTable] = useState<string>("");
  const [tableRows, setTableRows] = useState<CommonsRowsPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sum, quo, com] = await Promise.all([
        api.getUsageSummary({ period: "7d" }),
        api.getUsageQuotas().catch(() => null),
        api.getCommonsOverview().catch(() => null),
      ]);
      setSummary(sum);
      setQuotas(quo);
      setCommons(com);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("加载用量失败", "Failed to load usage"));
    } finally {
      setLoading(false);
    }
  }, [L, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRefreshQuotas = async () => {
    if (refreshingQuotas) return;
    setRefreshingQuotas(true);
    try {
      const next = await api.refreshUsageQuotas();
      setQuotas(next);
      showToast(L("订阅额度已刷新", "Quotas refreshed"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("刷新失败", "Refresh failed"));
    } finally {
      setRefreshingQuotas(false);
    }
  };

  const openTable = async (name: string) => {
    setActiveTable(name);
    setTableRows(null);
    try {
      setTableRows(await api.getCommonsTableRows(name, { limit: 30 }));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("读取数据表失败", "Failed to read table"));
    }
  };

  if (activeTable) {
    return (
      <div className="m-wb-pad">
        <div className="m-wb-subbar">
          <button type="button" className="btn subtle btn-sm" onClick={() => setActiveTable("")}>
            {L("返回总览", "Overview")}
          </button>
          <span className="m-wb-subbar-title">{activeTable}</span>
        </div>
        {!tableRows ? (
          <div className="m-bs-empty">{L("读取表中…", "Loading rows…")}</div>
        ) : tableRows.rows.length === 0 ? (
          <div className="m-bs-empty">{L("表内暂无记录", "No rows")}</div>
        ) : (
          <div className="m-bs-group">
            {tableRows.rows.map((row, idx) => {
              const pairs = tableRows.columns.slice(0, 4).map((col, ci) => ({
                k: col.name,
                v: String(row.cells[ci]?.value ?? ""),
              }));
              return (
                <div key={row.rowKey || String(idx)}>
                  {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
                  <div className="m-wb-db-row">
                    {pairs.map(({ k, v }) => (
                      <div key={k} className="m-wb-db-kv">
                        <span className="m-wb-db-k">{k}</span>
                        <span className="m-wb-db-v">{v}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (loading && !summary) {
    return <div className="m-bs-empty">{L("加载用量与共享数据…", "Loading usage & data…")}</div>;
  }

  return (
    <div className="m-wb-pad">
      {summary && (
        <>
          <div className="m-bs-sec">
            <span>{L("近 7 天汇总", "Last 7 days")}</span>
            <span>{L(`${summary.totals.calls} 次调用`, `${summary.totals.calls} calls`)}</span>
          </div>
          <div className="m-bs-group m-wb-card">
            <div className="m-wb-stats-grid">
              <div>
                <div className="m-wb-sub">{L("估算花费", "Cost")}</div>
                <div className="m-wb-stat-val">${summary.totals.costUsd.toFixed(2)}</div>
              </div>
              <div>
                <div className="m-wb-sub">{L("总 Token", "Tokens")}</div>
                <div className="m-wb-stat-val">{formatTokens(summary.totals.totalTokens)}</div>
              </div>
              <div>
                <div className="m-wb-sub">{L("活跃话题", "Topics")}</div>
                <div className="m-wb-stat-val">{summary.activeTopics}</div>
              </div>
            </div>
          </div>
        </>
      )}

      {quotas && quotas.cards.length > 0 && (
        <>
          <div className="m-bs-sec">
            <span>{L("本机订阅额度（只读）", "Local quotas (read-only)")}</span>
            <button
              type="button"
              className="m-wb-link-btn"
              disabled={refreshingQuotas}
              onClick={() => void handleRefreshQuotas()}
            >
              <RefreshCw size={11} />
              <span>{refreshingQuotas ? L("刷新中…", "Refreshing…") : L("刷新", "Refresh")}</span>
            </button>
          </div>
          <div className="m-bs-group">
            {quotas.cards.map((c, idx) => (
              <div key={`${c.provider}:${c.accountId ?? idx}`}>
                {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
                <div className="m-bs-row">
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">{c.name || c.provider}</span>
                    <span className="m-bs-row-sub">
                      {c.plan || c.alias || c.account || c.error || L("已连接", "Connected")}
                    </span>
                  </span>
                  {c.windows?.[0] && (
                    <span className="m-wb-badge">
                      {Math.max(0, Math.round(100 - c.windows[0].usedPercent))}%
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {commons && commons.tables.length > 0 && (
        <>
          <div className="m-bs-sec">
            <span>{L("共享 SQLite 表（只读）", "Shared SQLite tables (read-only)")}</span>
            <span>{commons.tables.length}</span>
          </div>
          <div className="m-bs-group">
            {commons.tables.map((tb, idx) => (
              <div key={tb.name}>
                {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
                <button type="button" className="m-bs-row" onClick={() => void openTable(tb.name)}>
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">{tb.name}</span>
                    <span className="m-bs-row-sub">
                      {L(`${tb.rowCount} 行 · ${tb.columns.length} 列`, `${tb.rowCount} rows · ${tb.columns.length} cols`)}
                    </span>
                  </span>
                  <ChevronRight size={15} className="m-wb-chev" />
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
