import { ChevronDown, SlidersHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import type { AccountView, AdapterAccountCapability, Agent } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { quotaTime } from "../../lib/quotaDisplay";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { AccountManageDrawer } from "./AccountManageDrawer";
import { QuotaDetails, QuotaSummary } from "./AccountQuotaBlocks";
import { accountDotClass, fmtDateShort, fmtSourceLabel, type AddTabMode } from "./accountUtils";

export interface AccountCardProps {
  acc: AccountView;
  cap: AdapterAccountCapability;
  boundAgents: Agent[];
  canFold: boolean;
  isOpen: boolean;
  expanded: boolean;
  busySwitchId: string;
  refreshing: boolean;
  onToggleFold: () => void;
  onToggleManage: () => void;
  onCloseManage: () => void;
  onSwitch: (id: string) => void;
  onRefreshOne: (id: string) => void;
  onReauth?: (acc: AccountView, mode: AddTabMode) => void;
  onOpenTrend?: (id: string) => void;
  onCommitAlias: (acc: AccountView, nextAlias: string) => Promise<boolean>;
  onToggleInPool: (acc: AccountView) => Promise<void>;
  onDelete: (acc: AccountView) => Promise<boolean>;
  reorderGrip?: ReactNode;
}

function AccountCardIdentity({
  acc, cap, canFold, isOpen, onToggleFold,
}: {
  acc: AccountView;
  cap: AdapterAccountCapability;
  canFold: boolean;
  isOpen: boolean;
  onToggleFold: () => void;
}) {
  const { L } = useI18n();
  const emailSub = acc.email || acc.user || "";
  const showSubEmail = Boolean(emailSub && emailSub !== acc.alias);
  return (
    <div className="acct-card-who" onClick={canFold ? onToggleFold : undefined}>
      {canFold && (
        <button type="button" className="acct-fold" aria-expanded={isOpen} aria-label={acc.alias + L(" 额度", " quota")}>
          <ChevronDown size={14} />
        </button>
      )}
      <span className={`acct-dot ${accountDotClass(acc)}`} />
      <div className="acct-card-name-wrap">
        <div className="acct-card-name-line">
          <span className="acct-card-name" title={acc.alias}>{acc.alias}</span>
          {acc.active && <span className="acct-chip is-blue">{L("当前", "Active")}</span>}
          {acc.lapsed && <span className="acct-chip is-danger">{L("需重登", "Sign in")}</span>}
          {canFold && !isOpen && cap.supportsAutoSwitch && !acc.inPool && (
            <span className="acct-chip is-no-auto">{L("不自动切", "Auto-switch off")}</span>
          )}
        </div>
        {(!canFold || isOpen) && (acc.plan || showSubEmail) && (
          <div className="acct-card-meta-line">
            {acc.plan && <span className="acct-chip is-neutral">{acc.plan}</span>}
            {showSubEmail && <span className="acct-card-email" title={emailSub}>{emailSub}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

function AccountCardActions({
  acc, boundAgents, busySwitchId, refreshing, expanded,
  onReauth, onSwitch, onRefreshOne, onToggleManage, reorderGrip,
}: {
  acc: AccountView;
  boundAgents: Agent[];
  busySwitchId: string;
  refreshing: boolean;
  expanded: boolean;
  onReauth?: (acc: AccountView, mode: AddTabMode) => void;
  onSwitch: (id: string) => void;
  onRefreshOne: (id: string) => void;
  onToggleManage: () => void;
  reorderGrip?: ReactNode;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-card-actions">
      {boundAgents.length > 0 && (
        <span
          className="acct-bound-group"
          title={L(
            `独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`,
            `Dedicated members: ${boundAgents.map((a) => a.displayName || a.name).join(", ")}`,
          )}
        >
          <span className="acct-ava-stack">
            {boundAgents.map((ag) => (
              <span
                key={ag.id}
                className="acct-ava-item"
                title={L(`独立绑定：${ag.displayName || ag.name}`, `Dedicated: ${ag.displayName || ag.name}`)}
              >
                <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
              </span>
            ))}
          </span>
        </span>
      )}
      {acc.lapsed && onReauth ? (
        <button
          type="button"
          className="btn primary btn-sm"
          onClick={() => onReauth(acc, acc.authKind === "setup_token" || acc.authKind === "api_key" ? "token" : "oauth")}
        >
          {L("重登", "Re-auth")}
        </button>
      ) : !acc.lapsed && !acc.active ? (
        <button type="button" className="btn primary btn-sm" disabled={busySwitchId !== ""} onClick={() => onSwitch(acc.id)}>
          {busySwitchId === acc.id ? L("切换中...", "Switching...") : L("设为当前", "Set active")}
        </button>
      ) : null}

      {!acc.lapsed && (
        <button
          type="button"
          className="icon-btn acct-card-icon-btn"
          title={L("刷新此号状态", "Refresh account status")}
          disabled={refreshing}
          onClick={() => onRefreshOne(acc.id)}
        >
          <RefreshSpinner active={refreshing} size={12} />
        </button>
      )}

      <button
        type="button"
        className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
        title={L("备注、可用池与移除", "Label, auto-switch pool & remove")}
        aria-expanded={expanded}
        onClick={onToggleManage}
      >
        <SlidersHorizontal size={13} />
      </button>
      {reorderGrip}
    </div>
  );
}

function AccountCardQuotaSection({
  acc, cap, canFold, isOpen, refreshing, sourceText, onToggleFold, onRefreshOne, onOpenTrend,
}: {
  acc: AccountView;
  cap: AdapterAccountCapability;
  canFold: boolean;
  isOpen: boolean;
  refreshing: boolean;
  sourceText: string;
  onToggleFold: () => void;
  onRefreshOne: (id: string) => void;
  onOpenTrend?: (id: string) => void;
}) {
  const { L } = useI18n();
  if (acc.lapsed) return null;
  const stale = canFold && !!acc.quota?.error;
  return (
    <>
      {stale && (
        <div className="acct-quota-hint">
          {L("以下为上次记录", "Showing previous values")}
          {acc.quota?.readAt && ` · ${fmtDateShort(acc.quota.readAt)} ${quotaTime(acc.quota.readAt)}`}
          {!refreshing && isOpen && <div>{acc.quota?.error}</div>}
        </div>
      )}
      {acc.quota?.windows && acc.quota.windows.length > 0 ? (
        isOpen ? (
          <QuotaDetails windows={acc.quota.windows} compact />
        ) : (
          <div onClick={onToggleFold}>
            <QuotaSummary windows={acc.quota.windows} />
          </div>
        )
      ) : acc.quota?.error ? (
        <div className="acct-quota-hint is-err">{acc.quota.error}</div>
      ) : refreshing ? (
        <div className="acct-quota-hint">{L("正在查询最新状态...", "Checking latest status...")}</div>
      ) : (
        <div className="acct-quota-hint">{cap.supportsQuota ? L("暂无缓存", "No cached quota") : sourceText}</div>
      )}
      {cap.supportsQuota && (
        <div className="acct-quota-footer">
          {!acc.quota?.error && acc.quota?.readAt && (
            <span>
              {L("更新于 ", "Updated ")}
              {quotaTime(acc.quota.readAt)}
            </span>
          )}
          {refreshing ? (
            L("更新中…", "Updating…")
          ) : (
            acc.quota?.error && (
              <button type="button" onClick={() => onRefreshOne(acc.id)}>
                {L("重试", "Retry")}
              </button>
            )
          )}
          {canFold && onOpenTrend && (
            <button type="button" className="acct-trend-link" onClick={() => onOpenTrend(acc.id)}>
              {L("用量趋势", "Usage trend")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function AccountCard({
  acc, cap, boundAgents, canFold, isOpen, expanded, busySwitchId, refreshing,
  onToggleFold, onToggleManage, onCloseManage, onSwitch, onRefreshOne, onReauth,
  onOpenTrend, onCommitAlias, onToggleInPool, onDelete, reorderGrip,
}: AccountCardProps) {
  const { L } = useI18n();
  const sourceText = `${fmtSourceLabel(acc, cap.label)}${
    acc.until ? L(` · 到期 ${fmtDateShort(acc.until)}`, ` · Expires ${fmtDateShort(acc.until)}`) : ""
  }`;

  return (
    <div id={"account-" + acc.id} className="acct-card">
      <div className="acct-card-main">
        <div className="acct-card-top">
          <AccountCardIdentity acc={acc} cap={cap} canFold={canFold} isOpen={isOpen} onToggleFold={onToggleFold} />
          <AccountCardActions
            acc={acc} boundAgents={boundAgents} busySwitchId={busySwitchId}
            refreshing={refreshing} expanded={expanded} onReauth={onReauth}
            onSwitch={onSwitch} onRefreshOne={onRefreshOne} onToggleManage={onToggleManage}
            reorderGrip={reorderGrip}
          />
        </div>

        <AccountCardQuotaSection
          acc={acc} cap={cap} canFold={canFold} isOpen={isOpen} refreshing={refreshing}
          sourceText={sourceText} onToggleFold={onToggleFold} onRefreshOne={onRefreshOne} onOpenTrend={onOpenTrend}
        />
      </div>

      {expanded && (
        <AccountManageDrawer
          acc={acc} cap={cap} sourceText={sourceText} canFold={canFold}
          onClose={onCloseManage} onCommitAlias={onCommitAlias} onToggleInPool={onToggleInPool} onDelete={onDelete}
        />
      )}
    </div>
  );
}
