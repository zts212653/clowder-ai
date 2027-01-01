import { useMemo } from "react";
import type { UsageQuotaCard } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { quotaTime, quotaTone } from "../../lib/quotaDisplay";
import { computeQuotaPace, quotaNotStarted } from "../../lib/quotaPace";
import { HarnessGlyph } from "../../ui/AgentAvatar";
import { ProviderGlyph } from "../../ui/ProviderGlyph";
import { QuotaBar, type QuotaBarTone } from "../../ui/QuotaBar";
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

export interface QuotaCardViewProps {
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

function QuotaWindowList({
  grouped,
  nowMs,
  showRemaining,
  hasAnyPace,
}: {
  grouped: { group: string; windows: UsageQuotaCard["windows"] }[];
  nowMs: number;
  showRemaining: boolean;
  hasAnyPace: boolean;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="usage-quota-windows">
      {grouped.map((sec) => (
        <div key={sec.group || "__root__"} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {sec.group && <div className="usage-quota-group-label">{sec.group}</div>}
          {sec.windows.map((w) => {
            const used = Math.min(100, Math.max(0, w.usedPercent || 0));
            const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
            const pctShown = showRemaining ? rem : Math.round(used * 10) / 10;
            const fillPct = showRemaining ? rem : used;
            const tone: QuotaBarTone = quotaTone(used);
            const pace = computeQuotaPace(w, showRemaining, nowMs);
            return (
              <div key={`${sec.group}-${w.name}`} className="usage-quota-win" title={pace?.tooltip}>
                <div className="usage-quota-win-head">
                  <span className="usage-quota-win-name">{w.name}</span>
                  <span className="usage-quota-win-nums">
                    {quotaNotStarted(w, nowMs) ? (
                      <span className="usage-quota-reset">{L("尚未开始", "Not started")}</span>
                    ) : (
                      w.resetsAt && (
                        <span className="usage-quota-reset">
                          {fmtResetCountdown(w.resetsAt, nowMs, resolvedLocale)}
                        </span>
                      )
                    )}
                    <span className="usage-quota-pct">
                      {w.display
                        ? w.display
                        : (showRemaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")) + `${pctShown}%`}
                    </span>
                  </span>
                </div>
                {!w.display && <QuotaBar fillPct={fillPct} tone={tone} pace={pace} reservePaceSlot={hasAnyPace} />}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function QuotaCardHeader({
  card,
  accountDisplay,
  maskAccountName,
  showActiveBadge,
  refreshing,
  onOpenAccountSettings,
  onRefresh,
}: Pick<
  QuotaCardViewProps,
  "card" | "maskAccountName" | "showActiveBadge" | "refreshing" | "onOpenAccountSettings" | "onRefresh"
> & { accountDisplay: string }) {
  const { L } = useI18n();
  return (
    <div className="usage-quota-top">
      <div className="usage-quota-brand">
        <span className="usage-quota-brand-icon"><QuotaProviderIcon provider={card.provider} size={18} /></span>
        <div className="usage-quota-meta">
          <div className="usage-quota-name-row">
            <span className="usage-quota-name">{card.name}</span>
            {card.plan && <span className="usage-quota-plan">{card.plan}</span>}
            {showActiveBadge && <span className="usage-quota-active-pill">{L("当前", "Active")}</span>}
          </div>
          {accountDisplay && (
            <span className="usage-quota-acct" title={maskAccountName ? undefined : accountDisplay}>{accountDisplay}</span>
          )}
        </div>
      </div>
      <div className="usage-quota-right">
        <div className="usage-quota-acts">
          {card.accountId && onOpenAccountSettings && (
            <button type="button" className="btn ghost btn-sm" onClick={() => onOpenAccountSettings({ kind: "account", id: card.accountId! })}>
              {L("管理", "Manage")}
            </button>
          )}
          {card.provider === "opencode-go" && onOpenAccountSettings && (
            <button type="button" className="btn ghost btn-sm" onClick={() => onOpenAccountSettings({ kind: "provider", preset: card.provider })}>
              {L("管理密钥", "Manage keys")}
            </button>
          )}
          <button type="button" className="icon-btn" title={L("立即刷新该账号额度", "Refresh this account quota")} onClick={onRefresh} disabled={refreshing}>
            <RefreshSpinner active={refreshing} size={14} />
          </button>
        </div>
        {card.balance && <span className="usage-quota-balance">{card.balance}</span>}
      </div>
    </div>
  );
}

export function QuotaCardView({
  onOpenAccountSettings,
  card,
  nowMs,
  showRemaining,
  maskAccountName,
  showActiveBadge,
  bgRefreshing,
  refreshing,
  onRefresh,
}: QuotaCardViewProps) {
  const { L } = useI18n();
  const grouped = useMemo(() => {
    const out: { group: string; windows: UsageQuotaCard["windows"] }[] = [];
    for (const w of card.windows ?? []) {
      const g = w.group ?? "";
      const last = out[out.length - 1];
      if (last && last.group === g) last.windows.push(w);
      else out.push({ group: g, windows: [w] });
    }
    return out;
  }, [card.windows]);

  const hasAnyPace = useMemo(
    () => (card.windows ?? []).some((w) => !w.display && computeQuotaPace(w, showRemaining, nowMs) !== null),
    [card.windows, showRemaining, nowMs],
  );

  const accountDisplay = useMemo(() => {
    const acct = card.account ? (maskAccountName ? maskAccount(card.account) : card.account) : "";
    const alias = card.alias ? (maskAccountName ? maskAccount(card.alias) : card.alias) : "";
    if (alias && acct && alias !== acct) return `${alias} · ${acct}`;
    return alias || acct;
  }, [card.account, card.alias, maskAccountName]);

  return (
    <div className="usage-quota-card unit-box" id={card.accountId ? "quota-" + card.accountId : undefined}>
      <QuotaCardHeader
        card={card}
        accountDisplay={accountDisplay}
        maskAccountName={maskAccountName}
        showActiveBadge={showActiveBadge}
        refreshing={refreshing}
        onOpenAccountSettings={onOpenAccountSettings}
        onRefresh={onRefresh}
      />

      {card.error && (
        <div className="usage-quota-err quota-error-actions">
          <span title={card.error}>
            {grouped.length && !card.lapsed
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

      {grouped.length === 0 && !card.error && !card.balance && (
        <div className="usage-quota-pending">
          {refreshing || bgRefreshing ? L("正在拉取该账号额度…", "Loading quota for this account…") : L("暂无缓存额度，点击右上角刷新", "No cached quota yet — click refresh")}
        </div>
      )}

      {grouped.length > 0 && <QuotaWindowList grouped={grouped} nowMs={nowMs} showRemaining={showRemaining} hasAnyPace={hasAnyPace} />}

      <QuotaTrendChart card={card} nowMs={nowMs} showRemaining={showRemaining} foot={card.readAt && (
        <div className="usage-quota-foot">
          <span>{L(`更新于 ${quotaTime(card.readAt)}`, `Updated ${quotaTime(card.readAt)}`)}</span>
          {(refreshing || bgRefreshing) && <span>{L("更新中…", "Updating…")}</span>}
          {card.until && <span className="usage-quota-until">{L(`有效至 ${card.until.slice(0, 10)}`, `Valid until ${card.until.slice(0, 10)}`)}</span>}
        </div>
      )} />
    </div>
  );
}
