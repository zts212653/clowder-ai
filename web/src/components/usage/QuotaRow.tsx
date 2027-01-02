import { ChartLine, Settings } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import type { UsageQuotaCard } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { quotaTime, quotaTone } from "../../lib/quotaDisplay";
import { computeQuotaPace, quotaNotStarted } from "../../lib/quotaPace";
import { HarnessGlyph } from "../../ui/AgentAvatar";
import { ProviderGlyph } from "../../ui/ProviderGlyph";
import { QuotaBar } from "../../ui/QuotaBar";
import { QuotaTrendChart } from "./QuotaTrendChart";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { fmtResetCountdown, maskAccount, type UsagePageProps } from "./usageFormat";

export function QuotaProviderIcon({ provider, size = 18 }: { provider: string; size?: number }) {
  const key = (provider || "").trim().toLowerCase();
  switch (key) {
    case "opencode-go":
      return <HarnessGlyph adapter="opencode" size={size} />;
    case "agy":
    case "antigravity":
      return <HarnessGlyph adapter="antigravity" size={size} />;
    case "codex":
    case "claude":
    case "devin":
    case "grok":
    case "kimi":
    case "deepseek":
    case "gemini":
    case "pi":
    case "opencode":
    case "copilot":
    case "cursor":
    case "qwen":
    case "codebuddy":
    case "trae":
    case "codearts":
      return <HarnessGlyph adapter={key} size={size} />;
    case "google-ai-ultra":
      return <HarnessGlyph adapter="gemini" size={size} />;
    case "zai":
    case "anthropic":
    case "openai":
    case "openrouter":
      return <ProviderGlyph preset={key} size={size} />;
    default:
      return <HarnessGlyph adapter={key} size={size} />;
  }
}

export interface QuotaRowProps {
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
  card: UsageQuotaCard;
  nowMs: number;
  showRemaining: boolean;
  maskAccountName: boolean;
  showActiveBadge: boolean;
  bgRefreshing: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}

function QuotaWindowRow({ w, nowMs, showRemaining }: {
  w: UsageQuotaCard["windows"][number];
  nowMs: number;
  showRemaining: boolean;
}) {
  const { L, resolvedLocale } = useI18n();
  const reset = quotaNotStarted(w, nowMs)
    ? L("尚未开始", "Not started")
    : w.resetsAt && fmtResetCountdown(w.resetsAt, nowMs, resolvedLocale);
  if (w.display) {
    return (
      <div className="usage-quota-win">
        <span>{w.name}</span>
        <span className="usage-quota-text">
          {reset && <span className="usage-quota-reset">{reset}</span>}
          <span>{w.display}</span>
        </span>
      </div>
    );
  }
  const used = Math.min(100, Math.max(0, w.usedPercent || 0));
  const fillPct = showRemaining ? 100 - used : used;
  const pace = computeQuotaPace(w, showRemaining, nowMs);
  return (
    <div className="usage-quota-win" title={pace?.tooltip}>
      <span>{w.name}</span>
      <QuotaBar fillPct={fillPct} tone={quotaTone(used)} pace={pace} />
      {reset && <span className="usage-quota-reset">{reset}</span>}
      <span className="usage-quota-pct">
        {showRemaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")}{Math.round(fillPct * 10) / 10}%
      </span>
    </div>
  );
}

/** 一个账号一行：左边是谁，右边每条额度一行，各账号的进度条和数字上下对齐。 */
export function QuotaRow({
  onOpenAccountSettings,
  card,
  nowMs,
  showRemaining,
  maskAccountName,
  showActiveBadge,
  bgRefreshing,
  refreshing,
  onRefresh,
}: QuotaRowProps) {
  const { L } = useI18n();
  const [trendOpen, setTrendOpen] = useState(false);
  const windows = card.windows ?? [];
  const hasTrend = windows.some((w) => !w.display && Number.isFinite(w.usedPercent));
  const showTrend = trendOpen && hasTrend;

  const accountDisplay = useMemo(() => {
    const acct = card.account ? (maskAccountName ? maskAccount(card.account) : card.account) : "";
    const alias = card.alias ? (maskAccountName ? maskAccount(card.alias) : card.alias) : "";
    if (alias && acct && alias !== acct) return `${alias} · ${acct}`;
    return alias || acct;
  }, [card.account, card.alias, maskAccountName]);

  const freshness = [
    card.readAt && L(`更新于 ${quotaTime(card.readAt)}`, `Updated ${quotaTime(card.readAt)}`),
    card.until && L(`有效至 ${card.until.slice(0, 10)}`, `Valid until ${card.until.slice(0, 10)}`),
  ].filter(Boolean);
  const trendLabel = showRemaining ? L("剩余额度走势", "Quota trend") : L("已用额度走势", "Usage trend");
  const refreshLabel = L("刷新额度", "Refresh quota");
  const manage = !onOpenAccountSettings ? undefined
    : card.accountId ? { label: L("管理账号", "Manage account"), open: () => onOpenAccountSettings({ kind: "account", id: card.accountId! }) }
      : card.provider === "opencode-go" ? { label: L("管理密钥", "Manage keys"), open: () => onOpenAccountSettings({ kind: "provider", preset: card.provider }) }
        : undefined;

  return (
    <div className={`usage-quota-row${showTrend ? " is-open" : ""}`} id={card.accountId ? "quota-" + card.accountId : undefined}>
      <div className="usage-quota-who">
        <span className="usage-quota-brand-icon"><QuotaProviderIcon provider={card.provider} size={18} /></span>
        <div className="usage-quota-meta">
          <div className="usage-quota-name-row">
            <span className="usage-quota-name">{card.name}</span>
            {card.plan && <span className="usage-quota-plan" title={card.plan}>{card.plan}</span>}
            {showActiveBadge && <span className="usage-quota-active-pill">{L("当前", "Active")}</span>}
          </div>
          {accountDisplay && (
            <span className="usage-quota-acct" title={maskAccountName ? undefined : accountDisplay}>{accountDisplay}</span>
          )}
        </div>
        <div className="usage-quota-acts">
          {hasTrend && (
            <button type="button" className={`icon-btn${showTrend ? " is-active" : ""}`} title={trendLabel} aria-label={trendLabel} aria-expanded={showTrend} onClick={() => setTrendOpen(!trendOpen)}>
              <ChartLine size={14} />
            </button>
          )}
          {manage && (
            <button type="button" className="icon-btn" title={manage.label} aria-label={manage.label} onClick={manage.open}>
              <Settings size={14} />
            </button>
          )}
          <button type="button" className="icon-btn" title={[refreshLabel, ...freshness].join(" · ")} aria-label={refreshLabel} onClick={onRefresh} disabled={refreshing}>
            <RefreshSpinner active={refreshing} size={14} />
          </button>
        </div>
      </div>

      <div className="usage-quota-windows">
        {card.error && (
          <div className="usage-quota-err quota-error-actions">
            <span title={card.error}>
              {windows.length && !card.lapsed
                ? L(`刷新失败（保留旧值）：${card.error}`, `Refresh failed (cached): ${card.error}`)
                : card.error}
            </span>
            {card.accountId && onOpenAccountSettings && card.lapsed ? (
              <button type="button" onClick={() => onOpenAccountSettings({ kind: "account", id: card.accountId! })}>{L("去重登", "Sign in")}</button>
            ) : (
              <button type="button" disabled={refreshing} onClick={onRefresh}>{L("重试", "Retry")}</button>
            )}
          </div>
        )}
        {windows.length === 0 && !card.error && !card.balance && (
          <div className="usage-quota-pending">
            {refreshing || bgRefreshing ? L("正在拉取该账号额度…", "Loading quota for this account…") : L("暂无缓存额度", "No cached quota yet")}
          </div>
        )}
        {windows.map((w, i) => (
          <Fragment key={`${w.group ?? ""}-${w.name}`}>
            {w.group && w.group !== windows[i - 1]?.group && <div className="usage-quota-group-label">{w.group}</div>}
            <QuotaWindowRow w={w} nowMs={nowMs} showRemaining={showRemaining} />
          </Fragment>
        ))}
        {card.balance && (
          <div className="usage-quota-win">
            <span>{L("余额", "Balance")}</span>
            <span className="usage-quota-text">{card.balance}</span>
          </div>
        )}
      </div>

      <QuotaTrendChart open={showTrend} card={card} nowMs={nowMs} showRemaining={showRemaining} foot={freshness.length > 0 && (
        <div className="usage-quota-foot">{freshness.map((t) => <span key={String(t)}>{t}</span>)}</div>
      )} />
    </div>
  );
}
