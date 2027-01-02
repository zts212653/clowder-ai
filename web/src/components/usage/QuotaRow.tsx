import { ChartLine, GripVertical, Settings } from "lucide-react";
import { useCallback, useMemo, useState, type DragEvent } from "react";
import { api, type UsageQuotaCard, type UsageQuotaWindow } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  isBalanceDuplicatedInWindows,
  partitionQuotaCards,
  quotaCardKey,
  quotaWindowKey,
  readQuotaBoardPrefs,
  reorderKeys,
  shortQuotaGroupName,
  sortQuotaWindows,
  toggleHiddenGroup,
  writeQuotaBoardPrefs,
  type QuotaBoardPrefs,
  type QuotaPool,
} from "../../lib/quotaBoard";
import { quotaTime, quotaTone } from "../../lib/quotaDisplay";
import { computeQuotaPace, inferWindowSpanMs, quotaNotStarted } from "../../lib/quotaPace";
import { HarnessGlyph } from "../../ui/AgentAvatar";
import { ProviderGlyph } from "../../ui/ProviderGlyph";
import { QuotaBar } from "../../ui/QuotaBar";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { QuotaTrendChart } from "./QuotaTrendChart";
import { fmtResetCountdown, fmtResetShort, maskAccount, type UsagePageProps } from "./usageFormat";

export function QuotaProviderIcon({ provider, size = 18 }: { provider: string; size?: number }) {
  const key = (provider || "").trim().toLowerCase();
  if (key === "opencode-go") return <HarnessGlyph adapter="opencode" size={size} />;
  if (key === "agy" || key === "antigravity") return <HarnessGlyph adapter="antigravity" size={size} />;
  if (key === "google-ai-ultra") return <HarnessGlyph adapter="gemini" size={size} />;
  if (key === "zai" || key === "anthropic" || key === "openai" || key === "openrouter") {
    return <ProviderGlyph preset={key} size={size} />;
  }
  return <HarnessGlyph adapter={key} size={size} />;
}

export interface QuotaBoardProps {
  cards: UsageQuotaCard[];
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
  nowMs: number;
  showRemaining: boolean;
  maskAccounts: boolean;
  bgRefreshing: boolean;
  refreshingAll: boolean;
  refreshingProviders: Record<string, boolean>;
  onRefreshQuota: (provider: string, accountId?: string) => void;
}

interface DragState {
  scope: string;
  dragKey: string;
  targetKey?: string;
  before?: boolean;
}

interface BoardCtx {
  nowMs: number;
  showRemaining: boolean;
  maskAccounts: boolean;
  bgRefreshing: boolean;
  switchingId: string;
  isRefreshing: (card: UsageQuotaCard) => boolean;
  onRefreshQuota: (provider: string, accountId?: string) => void;
  onSwitchAccount: (card: UsageQuotaCard) => void;
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
  dragState: DragState | null;
  onDragStart: (scope: string, key: string, e: DragEvent) => void;
  onDragOver: (scope: string, key: string, e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
  onDragEnd: () => void;
}

function formatAccountLabel(card: UsageQuotaCard, mask: boolean, compactEmail: boolean): string {
  const rawAcct = card.account ? (mask ? maskAccount(card.account) : card.account) : "";
  const rawAlias = card.alias ? (mask ? maskAccount(card.alias) : card.alias) : "";
  const acct = compactEmail && rawAcct.includes("@") ? rawAcct.slice(0, rawAcct.indexOf("@")) : rawAcct;
  if (rawAlias && acct && rawAlias !== acct) return `${rawAlias} · ${acct}`;
  return rawAlias || acct;
}

function QuotaErrorBanner({ card, cached, ctx }: { card: UsageQuotaCard; cached: boolean; ctx: BoardCtx }) {
  const { L } = useI18n();
  if (!card.error) return null;
  const text = cached && !card.lapsed
    ? L(`刷新失败（保留旧值）：${card.error}`, `Refresh failed (cached): ${card.error}`)
    : card.error;
  return (
    <div className="usage-quota-err quota-error-actions">
      <span title={card.error}>{text}</span>
      {card.accountId && ctx.onOpenAccountSettings && card.lapsed ? (
        <button type="button" onClick={() => ctx.onOpenAccountSettings?.({ kind: "account", id: card.accountId! })}>
          {L("去重登", "Sign in")}
        </button>
      ) : (
        <button type="button" disabled={ctx.isRefreshing(card)} onClick={() => ctx.onRefreshQuota(card.provider, card.accountId)}>
          {L("重试", "Retry")}
        </button>
      )}
    </div>
  );
}

function QuotaMetricCell({
  w,
  label,
  nowMs,
  showRemaining,
}: {
  w: UsageQuotaWindow;
  label?: string;
  nowMs: number;
  showRemaining: boolean;
}) {
  const { L, resolvedLocale } = useI18n();
  if (w.display) {
    return (
      <div className="usage-quota-cell">
        <div className="usage-quota-cell-top">
          <span className="usage-quota-cell-left">
            <span className="usage-quota-pct">{w.display}</span>
            {label && <span className="usage-quota-wlabel">{label}</span>}
          </span>
        </div>
      </div>
    );
  }

  const used = Math.min(100, Math.max(0, w.usedPercent || 0));
  const fillPct = showRemaining ? 100 - used : used;
  const shownPct = Math.round(fillPct * 10) / 10;
  const tone = quotaTone(used);
  const pace = computeQuotaPace(w, showRemaining, nowMs);
  const notStarted = quotaNotStarted(w, nowMs);
  const spanMs = inferWindowSpanMs(w);
  const remMs = w.resetsAt ? Date.parse(w.resetsAt) - nowMs : Number.NaN;
  const expiringSoon =
    !notStarted && spanMs >= 7 * 86_400_000 && Number.isFinite(remMs) && remMs > 0 && remMs <= 24 * 3_600_000 && 100 - used >= 50;

  let metaText = notStarted ? L("未启", "Idle") : fmtResetShort(w.resetsAt, nowMs, resolvedLocale);
  let metaTone = "";
  if (tone === "danger") {
    metaTone = " is-danger";
  } else if (expiringSoon) {
    const hrs = Math.max(1, Math.round(remMs / 3_600_000));
    metaText = L(`${hrs}h 清零`, `${hrs}h left`);
    metaTone = " is-warn";
  } else if (pace?.status === "fast" && pace.absDeltaPct >= 5) {
    metaText = metaText
      ? L(`快${pace.absDeltaPct}% · ${metaText}`, `${pace.absDeltaPct}% fast · ${metaText}`)
      : pace.label;
    metaTone = " is-warn";
  }

  const tipParts = [
    notStarted ? L("尚未开始", "Not started") : w.resetsAt && fmtResetCountdown(w.resetsAt, nowMs, resolvedLocale),
    pace?.tooltip,
  ].filter(Boolean);

  return (
    <div className="usage-quota-cell" title={tipParts.join("\n") || undefined}>
      <div className="usage-quota-cell-top">
        <span className="usage-quota-cell-left">
          <span className={`usage-quota-pct${tone === "danger" ? " is-danger" : ""}`}>{shownPct}%</span>
          {label && <span className="usage-quota-wlabel">{label}</span>}
        </span>
        {metaText && <span className={`usage-quota-reset${metaTone}`}>{metaText}</span>}
      </div>
      <QuotaBar fillPct={fillPct} tone={tone} pace={pace} />
    </div>
  );
}

function QuotaCells({
  card,
  mode,
  pool,
  fullAccount,
  ctx,
}: {
  card: UsageQuotaCard;
  mode: "pool" | "single";
  pool?: QuotaPool;
  fullAccount: string;
  ctx: BoardCtx;
}) {
  const { L } = useI18n();
  const windows = card.windows ?? [];
  const orderedSingle = useMemo(() => sortQuotaWindows(windows), [windows]);
  const balanceOnly =
    Boolean(card.balance) &&
    orderedSingle.every((w) => Boolean(w.display)) &&
    (orderedSingle.length === 0 || isBalanceDuplicatedInWindows(card));
  const extraBalance = Boolean(card.balance) && !isBalanceDuplicatedInWindows(card) && !balanceOnly;

  if (card.error && windows.length === 0) {
    return (
      <div className="usage-quota-cells usage-quota-cells-single">
        <QuotaErrorBanner card={card} cached={false} ctx={ctx} />
      </div>
    );
  }
  if (windows.length === 0 && !card.balance) {
    return (
      <div className="usage-quota-cells usage-quota-cells-single">
        <div className="usage-quota-pending">
          {ctx.isRefreshing(card) || ctx.bgRefreshing
            ? L("正在拉取该账号额度…", "Loading quota…")
            : L("暂无缓存额度", "No cached quota yet")}
        </div>
      </div>
    );
  }
  if (mode === "pool" && pool && pool.columns.length > 0) {
    const colCount = pool.columns.length;
    const multiGroup = pool.visibleGroups.length > 1;
    return (
      <div className="usage-quota-cells-wrap">
        <QuotaErrorBanner card={card} cached ctx={ctx} />
        <div
          className={`usage-quota-cells${colCount >= 4 ? " is-dense" : ""}`}
          style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
        >
          {pool.columns.map((col) => {
            const win = windows.find((w) => quotaWindowKey(w) === col.key);
            const mobileLabel = multiGroup ? `${shortQuotaGroupName(col.group)} · ${col.name}` : col.name;
            if (!win) {
              return (
                <div key={col.key} className="usage-quota-cell">
                  <span className="usage-quota-wlabel">—</span>
                </div>
              );
            }
            return (
              <div key={col.key} className="usage-quota-pool-slot">
                <span className="usage-quota-mobile-col">{mobileLabel}</span>
                <QuotaMetricCell w={win} nowMs={ctx.nowMs} showRemaining={ctx.showRemaining} />
              </div>
            );
          })}
        </div>
      </div>
    );
  }
  if (balanceOnly) {
    return (
      <div className="usage-quota-cells usage-quota-cells-single">
        <div className="usage-quota-bal">
          <span className="usage-quota-pct">{card.balance}</span>
          {fullAccount && <span className="usage-quota-reset">{fullAccount}</span>}
        </div>
      </div>
    );
  }

  const totalCols = orderedSingle.length + (extraBalance ? 1 : 0);
  return (
    <div className="usage-quota-cells-wrap">
      <QuotaErrorBanner card={card} cached ctx={ctx} />
      <div
        className={`usage-quota-cells${totalCols >= 4 ? " is-dense" : ""}`}
        style={{ gridTemplateColumns: `repeat(${Math.max(1, totalCols)}, minmax(0, 1fr))` }}
      >
        {orderedSingle.map((w) => (
          <QuotaMetricCell
            key={quotaWindowKey(w)}
            w={w}
            label={w.group ? `${shortQuotaGroupName(w.group)} ${w.name}` : w.name}
            nowMs={ctx.nowMs}
            showRemaining={ctx.showRemaining}
          />
        ))}
        {extraBalance && (
          <div className="usage-quota-cell">
            <div className="usage-quota-cell-top">
              <span className="usage-quota-cell-left">
                <span className="usage-quota-pct">{card.balance}</span>
                <span className="usage-quota-wlabel">{L("余额", "Balance")}</span>
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function QuotaAccountRow({
  card,
  mode,
  pool,
  dragScope,
  ctx,
}: {
  card: UsageQuotaCard;
  mode: "pool" | "single";
  pool?: QuotaPool;
  dragScope: string;
  ctx: BoardCtx;
}) {
  const { L } = useI18n();
  const [trendOpen, setTrendOpen] = useState(false);
  const key = quotaCardKey(card);
  const windows = card.windows ?? [];
  const hasTrend = windows.some((w) => !w.display && Number.isFinite(w.usedPercent));
  const showTrend = trendOpen && hasTrend;
  const fullAccount = useMemo(() => formatAccountLabel(card, ctx.maskAccounts, false), [card, ctx.maskAccounts]);
  const shortAccount = useMemo(() => formatAccountLabel(card, ctx.maskAccounts, true), [card, ctx.maskAccounts]);
  const freshness = [
    card.readAt && L(`更新于 ${quotaTime(card.readAt)}`, `Updated ${quotaTime(card.readAt)}`),
    card.until && L(`有效至 ${card.until.slice(0, 10)}`, `Valid until ${card.until.slice(0, 10)}`),
  ].filter(Boolean);
  const trendLabel = ctx.showRemaining ? L("剩余额度走势", "Quota trend") : L("已用额度走势", "Usage trend");
  const refreshLabel = L("刷新额度", "Refresh quota");
  const manage = !ctx.onOpenAccountSettings
    ? undefined
    : card.accountId
      ? { label: L("管理账号", "Manage account"), open: () => ctx.onOpenAccountSettings?.({ kind: "account", id: card.accountId! }) }
      : card.provider === "opencode-go"
        ? { label: L("管理密钥", "Manage keys"), open: () => ctx.onOpenAccountSettings?.({ kind: "provider", preset: card.provider }) }
        : undefined;

  const canSwitch = mode === "pool" && Boolean(card.accountId) && card.active !== true;
  const showActiveBadge = mode === "pool" && card.active === true;
  const { dragState } = ctx;
  const balanceOnly = Boolean(card.balance) && windows.every((w) => Boolean(w.display));
  const subText = mode === "pool" ? card.plan || "" : balanceOnly ? "" : shortAccount;
  const rowClasses = [
    "usage-quota-row",
    showActiveBadge ? "is-active-acct" : "",
    showTrend ? "is-open" : "",
    dragState?.scope === dragScope && dragState.dragKey === key ? "is-dragging" : "",
    dragState?.scope === dragScope && dragState.targetKey === key && dragState.before === true ? "is-drop-before" : "",
    dragState?.scope === dragScope && dragState.targetKey === key && dragState.before === false ? "is-drop-after" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="usage-quota-row-wrap" id={card.accountId ? "quota-" + card.accountId : undefined}>
      <div
        className={rowClasses}
        draggable
        onDragStart={(e) => ctx.onDragStart(dragScope, key, e)}
        onDragOver={(e) => ctx.onDragOver(dragScope, key, e)}
        onDrop={ctx.onDrop}
        onDragEnd={ctx.onDragEnd}
      >
        <div className="usage-quota-who">
          <span className="usage-quota-grip" title={L("拖动调整顺序", "Drag to reorder")} aria-hidden="true">
            <GripVertical size={12} />
          </span>
          {mode === "single" && (
            <span className="usage-quota-brand-icon">
              <QuotaProviderIcon provider={card.provider} size={16} />
            </span>
          )}
          <div className="usage-quota-meta">
            <div className="usage-quota-name-row">
              <span className="usage-quota-name" title={mode === "pool" ? (ctx.maskAccounts ? undefined : fullAccount) : card.name}>
                {mode === "pool" ? shortAccount || card.name : card.name}
              </span>
              {mode === "single" && card.plan && <span className="usage-quota-plan" title={card.plan}>{card.plan}</span>}
              {showActiveBadge && <span className="usage-quota-active-pill">{L("当前", "Active")}</span>}
            </div>
            <div className="usage-quota-sub-row">
              <span className="usage-quota-acct" title={ctx.maskAccounts ? undefined : subText}>{subText}</span>
              <div className="usage-quota-acts">
                {canSwitch && (
                  <button
                    type="button"
                    className="btn subtle btn-sm usage-quota-switch-btn"
                    disabled={ctx.switchingId === card.accountId}
                    onClick={() => ctx.onSwitchAccount(card)}
                  >
                    {ctx.switchingId === card.accountId ? L("切换中", "Switching") : L("切号", "Switch")}
                  </button>
                )}
                {hasTrend && (
                  <button
                    type="button"
                    className={`icon-btn${showTrend ? " is-active" : ""}`}
                    title={trendLabel}
                    aria-label={trendLabel}
                    aria-expanded={showTrend}
                    onClick={() => setTrendOpen(!trendOpen)}
                  >
                    <ChartLine size={14} />
                  </button>
                )}
                {manage && (
                  <button type="button" className="icon-btn" title={manage.label} aria-label={manage.label} onClick={manage.open}>
                    <Settings size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  title={[refreshLabel, ...freshness].join(" · ")}
                  aria-label={refreshLabel}
                  onClick={() => ctx.onRefreshQuota(card.provider, card.accountId)}
                  disabled={ctx.isRefreshing(card)}
                >
                  <RefreshSpinner active={ctx.isRefreshing(card)} size={14} />
                </button>
              </div>
            </div>
          </div>
        </div>
        <QuotaCells card={card} mode={mode} pool={pool} fullAccount={fullAccount} ctx={ctx} />
      </div>

      {showTrend && (
        <div className="usage-quota-trend-wrap">
          <QuotaTrendChart
            open={showTrend}
            card={card}
            nowMs={ctx.nowMs}
            showRemaining={ctx.showRemaining}
            foot={freshness.length > 0 && <div className="usage-quota-foot">{freshness.map((t) => <span key={String(t)}>{t}</span>)}</div>}
          />
        </div>
      )}
    </div>
  );
}

function QuotaPoolSection({
  pool,
  hasTop,
  sortCol,
  ctx,
  onToggleGroup,
  onSortCol,
  onClearSort,
}: {
  pool: QuotaPool;
  hasTop: boolean;
  sortCol: string | null | undefined;
  ctx: BoardCtx;
  onToggleGroup: (pool: QuotaPool, group: string) => void;
  onSortCol: (provider: string, colKey: string) => void;
  onClearSort: (provider: string) => void;
}) {
  const { L } = useI18n();
  const colCount = pool.columns.length;
  const multiGroup = pool.visibleGroups.length > 1;

  return (
    <div className={`usage-quota-pool${hasTop ? " has-top" : ""}`}>
      <div className="usage-quota-pool-bar">
        <span className="usage-quota-pool-brand">
          <span className="usage-quota-brand-icon"><QuotaProviderIcon provider={pool.provider} size={16} /></span>
          <span>{pool.name}</span>
        </span>
        <div className="usage-quota-group-pills">
          {sortCol && (
            <button
              type="button"
              className="usage-quota-group-pill is-sort-clear"
              onClick={() => onClearSort(pool.provider)}
              title={L("恢复手动拖拽顺序", "Restore manual order")}
            >
              {L("按余量 ×", "Sorted ×")}
            </button>
          )}
          {pool.groups.length > 1 &&
            pool.groups.map((g) => {
              const visible = pool.visibleGroups.includes(g);
              const hasDanger = !visible && pool.hiddenDangerGroups.has(g);
              return (
                <button
                  key={g}
                  type="button"
                  className={`usage-quota-group-pill${visible ? " is-on" : ""}`}
                  aria-pressed={visible}
                  onClick={() => onToggleGroup(pool, g)}
                  title={
                    visible
                      ? L("点击隐藏该模型组", "Hide this model group")
                      : hasDanger
                        ? L("该组内有账号额度告急，点击展开", "An account in this group is nearly depleted; click to show")
                        : L("点击展开该模型组", "Show this model group")
                  }
                >
                  {hasDanger && <span className="usage-quota-alert-dot" aria-hidden="true" />}
                  <span>{shortQuotaGroupName(g)}</span>
                </button>
              );
            })}
        </div>
      </div>

      {colCount > 0 && (
        <div className={`usage-quota-colhead${colCount >= 4 ? " is-dense" : ""}`}>
          <div className="usage-quota-colhead-who">{L("账号", "Account")}</div>
          <div className="usage-quota-colhead-cols" style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}>
            {pool.columns.map((col) => {
              const isSorted = sortCol === col.key;
              const title = multiGroup ? `${shortQuotaGroupName(col.group)} · ${col.name}` : col.name;
              return (
                <div key={col.key}>
                  <button
                    type="button"
                    className={`usage-quota-sort-btn${isSorted ? " is-sorted" : ""}`}
                    onClick={() => onSortCol(pool.provider, col.key)}
                    title={L("按剩余从高到低排序，再点恢复手动序", "Sort by remaining desc; click again for manual order")}
                  >
                    <span>{title}</span>
                    <span aria-hidden="true">{isSorted ? "↓" : "⇅"}</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {pool.cards.map((card) => (
        <QuotaAccountRow key={quotaCardKey(card)} card={card} mode="pool" pool={pool} dragScope={`pool:${pool.provider}`} ctx={ctx} />
      ))}
    </div>
  );
}

/**
 * Unified subscription quota board:
 * - Multi-account providers (>=2 accounts) merge into aligned pool tables with 1-click model-group toggles & column sort.
 * - Single-account providers render as compact horizontal rows (windows ordered short -> long, zero card-height voids).
 */
export function QuotaBoard({
  cards,
  onOpenAccountSettings,
  nowMs,
  showRemaining,
  maskAccounts,
  bgRefreshing,
  refreshingAll,
  refreshingProviders,
  onRefreshQuota,
}: QuotaBoardProps) {
  const { L } = useI18n();
  const [prefs, setPrefs] = useState<QuotaBoardPrefs>(() => readQuotaBoardPrefs());
  const [poolSortCols, setPoolSortCols] = useState<Record<string, string | null>>({});
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [switchingId, setSwitchingId] = useState("");

  const updatePrefs = useCallback((updater: (prev: QuotaBoardPrefs) => QuotaBoardPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      writeQuotaBoardPrefs(next);
      return next;
    });
  }, []);

  const { pools, singles } = useMemo(
    () => partitionQuotaCards(cards, prefs, poolSortCols),
    [cards, prefs, poolSortCols],
  );

  const handleSwitchAccount = useCallback(
    async (card: UsageQuotaCard) => {
      if (!card.accountId || switchingId) return;
      setSwitchingId(card.accountId);
      try {
        await api.switchAccount(card.accountId);
        onRefreshQuota(card.provider, card.accountId);
      } finally {
        setSwitchingId("");
      }
    },
    [onRefreshQuota, switchingId],
  );

  const handleToggleGroup = useCallback(
    (pool: QuotaPool, group: string) => {
      const nextHidden = toggleHiddenGroup(pool.groups, prefs.hiddenGroups[pool.provider] ?? [], group);
      updatePrefs((prev) => ({ ...prev, hiddenGroups: { ...prev.hiddenGroups, [pool.provider]: nextHidden } }));
      const sortCol = poolSortCols[pool.provider];
      if (sortCol && nextHidden.some((g) => sortCol.startsWith(`${g}::`))) {
        setPoolSortCols((prev) => ({ ...prev, [pool.provider]: null }));
      }
    },
    [poolSortCols, prefs.hiddenGroups, updatePrefs],
  );

  const handleSortCol = useCallback((provider: string, colKey: string) => {
    setPoolSortCols((prev) => ({ ...prev, [provider]: prev[provider] === colKey ? null : colKey }));
  }, []);

  const handleClearSort = useCallback((provider: string) => {
    setPoolSortCols((prev) => ({ ...prev, [provider]: null }));
  }, []);

  const handleDragStart = useCallback((scope: string, dragKey: string, e: DragEvent) => {
    setDragState({ scope, dragKey });
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragKey);
  }, []);

  const handleDragOver = useCallback(
    (scope: string, targetKey: string, e: DragEvent) => {
      if (!dragState || dragState.scope !== scope || dragState.dragKey === targetKey) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const rect = e.currentTarget.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height / 2;
      if (dragState.targetKey !== targetKey || dragState.before !== before) {
        setDragState({ scope, dragKey: dragState.dragKey, targetKey, before });
      }
    },
    [dragState],
  );

  const handleDrop = useCallback(
    (e: DragEvent) => {
      if (!dragState || !dragState.targetKey) return;
      e.preventDefault();
      const { scope, dragKey, targetKey, before } = dragState;
      if (scope === "single") {
        updatePrefs((prev) => ({ ...prev, singleOrder: reorderKeys(singles.map(quotaCardKey), dragKey, targetKey, Boolean(before)) }));
      } else if (scope.startsWith("pool:")) {
        const provider = scope.slice("pool:".length);
        const pool = pools.find((p) => p.provider === provider);
        if (pool) {
          updatePrefs((prev) => ({
            ...prev,
            poolOrders: { ...prev.poolOrders, [provider]: reorderKeys(pool.cards.map(quotaCardKey), dragKey, targetKey, Boolean(before)) },
          }));
          setPoolSortCols((prev) => ({ ...prev, [provider]: null }));
        }
      }
      setDragState(null);
    },
    [dragState, pools, singles, updatePrefs],
  );

  const handleDragEnd = useCallback(() => setDragState(null), []);
  const isRefreshing = useCallback(
    (card: UsageQuotaCard) => {
      const rk = card.accountId || card.provider;
      return refreshingAll || Boolean(refreshingProviders[rk]) || Boolean(refreshingProviders[card.provider]);
    },
    [refreshingAll, refreshingProviders],
  );

  const ctx: BoardCtx = useMemo(
    () => ({
      nowMs,
      showRemaining,
      maskAccounts,
      bgRefreshing,
      switchingId,
      isRefreshing,
      onRefreshQuota,
      onSwitchAccount: handleSwitchAccount,
      onOpenAccountSettings,
      dragState,
      onDragStart: handleDragStart,
      onDragOver: handleDragOver,
      onDrop: handleDrop,
      onDragEnd: handleDragEnd,
    }),
    [
      bgRefreshing, dragState, handleDragEnd, handleDragOver, handleDragStart, handleDrop,
      handleSwitchAccount, isRefreshing, maskAccounts, nowMs, onOpenAccountSettings, onRefreshQuota,
      showRemaining, switchingId,
    ],
  );

  return (
    <div className="usage-quota-board unit-box">
      {pools.map((pool, i) => (
        <QuotaPoolSection
          key={pool.provider}
          pool={pool}
          hasTop={i > 0}
          sortCol={poolSortCols[pool.provider]}
          ctx={ctx}
          onToggleGroup={handleToggleGroup}
          onSortCol={handleSortCol}
          onClearSort={handleClearSort}
        />
      ))}

      {pools.length > 0 && singles.length > 0 && (
        <div className="usage-quota-divider">{L("其他订阅与余额", "Other subscriptions & balances")}</div>
      )}

      {singles.map((card) => (
        <QuotaAccountRow key={quotaCardKey(card)} card={card} mode="single" dragScope="single" ctx={ctx} />
      ))}
    </div>
  );
}
