import { Download, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AccountView, AccountsSnapshot, AdapterAccountCapability, Agent } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { focusQuotaCard } from "../../lib/quotaDisplay";
import { usePointerReorder } from "../../lib/usePointerReorder";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { AccountCard } from "./AccountCard";
import { AccountReorderRow } from "./AccountReorderRow";
import { AccountManageDrawer } from "./AccountManageDrawer";
import { canAddAccount, fmtDateShort, fmtSourceLabel, type AddTabMode } from "./accountUtils";

export interface PlatformAccountsWorkspaceProps {
  snap: AccountsSnapshot | null;
  cap: AdapterAccountCapability;
  platformAccounts: AccountView[];
  previousLogins: AccountView[];
  agents: Agent[];
  initialFocusAccountId?: string;
  switchTick: number;
  busySwitchId: string;
  busyRefreshAll: boolean;
  busyRefreshIds: Set<string>;
  busyRediscover: boolean;
  busyImport: boolean;
  onOpenAdd: (adapterId: string, mode?: AddTabMode, alias?: string) => void;
  onToggleAutoSwitch: (adapter: string) => void;
  onRediscoverLive: (adapter: string) => void;
  onImportMagpie: () => void;
  onSwitch: (id: string) => void;
  onRefreshOne: (id: string) => void;
  onOpenTrend?: (id: string) => void;
  onCommitAlias: (acc: AccountView, nextAlias: string) => Promise<boolean>;
  onToggleInPool: (acc: AccountView) => Promise<void>;
  onDelete: (acc: AccountView) => Promise<boolean>;
  busyReorder?: boolean;
  onReorder?: (ids: string[]) => void;
}

function PlatformAccountsHeader({
  cap, accountCount, foldableCount, allOpen, followingAgents, autoSwitchOn,
  onToggleFoldAll, onOpenAdd, onToggleAutoSwitch,
}: {
  cap: AdapterAccountCapability;
  accountCount: number;
  foldableCount: number;
  allOpen: boolean;
  followingAgents: Agent[];
  autoSwitchOn: boolean;
  onToggleFoldAll: () => void;
  onOpenAdd: () => void;
  onToggleAutoSwitch: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-plat-head">
      <div className="acct-plat-top">
        <div className="acct-plat-id">
          <div className="acct-plat-icon">
            <HarnessGlyph adapter={cap.id} size={19} />
          </div>
          <div className="acct-plat-txt">
            <div className="acct-plat-title">{cap.label}</div>
            <div className="acct-plat-sub">
              {accountCount > 0
                ? L(`共 ${accountCount} 个账号`, `${accountCount} account(s)`)
                : L("未配置账号", "No accounts configured")}
            </div>
          </div>
        </div>
        {foldableCount > 0 && (
          <button type="button" className="acct-fold-all" onClick={onToggleFoldAll}>
            {allOpen ? L("全部收起", "Collapse all") : L("全部展开", "Expand all")}
          </button>
        )}
        {canAddAccount(cap) && (
          <button type="button" className="btn btn-sm" onClick={onOpenAdd}>
            <Plus size={12} />
            <span>{L("添加账号", "Add account")}</span>
          </button>
        )}
      </div>

      {accountCount > 0 && (
        <div className="acct-plat-policy">
          <div className="acct-plat-policy-left">
            <span
              className="acct-plat-policy-lbl"
              title={L(
                "未独立绑定账号的成员将自动跟随本机当前账号",
                "Members without a dedicated account follow the active local account",
              )}
            >
              {L("跟随当前", "Following active")}
            </span>
            {followingAgents.length > 0 ? (
              <span className="acct-ava-stack">
                {followingAgents.map((ag) => (
                  <span key={ag.id} className="acct-ava-item" title={ag.displayName || ag.name}>
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                  </span>
                ))}
              </span>
            ) : (
              <span className="acct-muted-val">{L("均已独立绑号", "All bound individually")}</span>
            )}
          </div>

          {cap.supportsAutoSwitch ? (
            <div className="acct-plat-policy-right">
              <span
                className="acct-plat-policy-lbl"
                title={L(
                  "额度耗尽时，优先切到同模型池中长期额度最早重置的可用账号。重置时间相近或均无周期时按列表顺序。",
                  "On exhaustion, prefer the earliest long-term reset in the same model pool. Similar or missing resets use list order.",
                )}
              >
                {L("耗尽自动切", "Auto-switch")}
              </span>
              <button
                type="button"
                role="switch"
                aria-label={L(`${cap.label} 耗尽自动切换`, `${cap.label} auto-switch on exhaustion`)}
                aria-checked={autoSwitchOn}
                className={`toggle-switch${autoSwitchOn ? " is-on" : ""}`}
                onClick={onToggleAutoSwitch}
              />
            </div>
          ) : (
            <span className="acct-muted-val">{L("手动切号", "Manual switch")}</span>
          )}
        </div>
      )}
    </div>
  );
}

function PlatformAccountsEmpty({
  cap, snap, busyRediscover, busyImport,
  onRediscoverLive, onOpenAdd, onImportMagpie,
}: {
  cap: AdapterAccountCapability;
  snap: AccountsSnapshot | null;
  busyRediscover: boolean;
  busyImport: boolean;
  onRediscoverLive: () => void;
  onOpenAdd: () => void;
  onImportMagpie: () => void;
}) {
  const { L } = useI18n();
  const hasDismissed = (snap?.dismissedLive?.[cap.id] ?? 0) > 0;
  const tokenOnly = cap.canTokenAdd && !cap.canOAuthAdd;
  const pluginHint = cap.source === "plugin" && cap.manualAddHint;
  return (
    <div className="empty-stage">
      <div className="empty-stage-ico">
        <HarnessGlyph adapter={cap.id} size={22} />
      </div>
      <div className="empty-stage-title">
        {hasDismissed
          ? L(`${cap.label} 暂未在猫咖启用`, `${cap.label} is not enabled in Clowder`)
          : tokenOnly
            ? L(`${cap.label} 尚未添加账号`, `No ${cap.label} accounts added`)
            : L(`${cap.label} 尚未登录`, `${cap.label} is not signed in`)}
      </div>
      <div className="empty-stage-desc">
        {hasDismissed
          ? L(
              "检测到本机已有凭据（此前已从猫咖移除），可以重新导入。",
              "Local credentials were detected (previously removed from Clowder). You can re-import them here.",
            )
          : pluginHint || L(
              "添加账号后，猫咖将记住凭据，支持多号额度比对与单持有者原子切号。",
              "Add accounts to store credentials, compare quotas, and switch accounts atomically.",
            )}
      </div>
      <div className="empty-stage-actions">
        {hasDismissed && (
          <button type="button" className="btn primary" disabled={busyRediscover} onClick={onRediscoverLive}>
            {busyRediscover ? <WorkingIndicator tone="inherit" size={13} /> : <Download size={13} />}
            <span>{L("重新导入本机账号", "Re-import local account")}</span>
          </button>
        )}
        {canAddAccount(cap) && (
          <button type="button" className={hasDismissed ? "btn" : "btn primary"} onClick={onOpenAdd}>
            <Plus size={13} />
            <span>{L(`添加 ${cap.label} 账号`, `Add ${cap.label} account`)}</span>
          </button>
        )}
        {cap.source !== "plugin" && snap?.magpieAvailable && (
          <button type="button" className="btn" disabled={busyImport} onClick={onImportMagpie}>
            <Download size={13} />
            <span>{L("从 Magpie 导入", "Import from Magpie")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function PlatformAccountsListBody({
  snap, cap, platformAccounts, previousLogins, boundAgentsByAccount,
  busySwitchId, busyRefreshAll, busyRefreshIds, busyRediscover,
  canFold, isOpen, managedAccId,
  onRediscoverLive, onToggleFold, onToggleManage, onCloseManage,
  onSwitch, onRefreshOne, onOpenAdd, onOpenTrend, onCommitAlias, onToggleInPool, onDelete, busyReorder = false, onReorder,
}: {
  snap: AccountsSnapshot | null;
  cap: AdapterAccountCapability;
  platformAccounts: AccountView[];
  previousLogins: AccountView[];
  boundAgentsByAccount: Map<string, Agent[]>;
  busySwitchId: string;
  busyRefreshAll: boolean;
  busyRefreshIds: Set<string>;
  busyRediscover: boolean;
  canFold: (a: AccountView) => boolean;
  isOpen: (a: AccountView) => boolean;
  managedAccId: string;
  onRediscoverLive: (adapter: string) => void;
  onToggleFold: (id: string, nextOpen: boolean) => void;
  onToggleManage: (id: string) => void;
  onCloseManage: () => void;
  onSwitch: (id: string) => void;
  onRefreshOne: (id: string) => void;
  onOpenAdd: (adapterId: string, mode?: AddTabMode, alias?: string) => void;
  onOpenTrend?: (id: string) => void;
  onCommitAlias: (acc: AccountView, nextAlias: string) => Promise<boolean>;
  onToggleInPool: (acc: AccountView) => Promise<void>;
  onDelete: (acc: AccountView) => Promise<boolean>;
  busyReorder?: boolean;
  onReorder?: (ids: string[]) => void;
}) {
  const { L } = useI18n();
  const itemIds = useMemo(() => platformAccounts.map((a) => a.id), [platformAccounts]);
  const lockedPrefixCount = platformAccounts[0]?.active ? 1 : 0;
  const canSort = Boolean(onReorder) && platformAccounts.length - lockedPrefixCount >= 2;
  const drag = usePointerReorder({
    itemIds,
    rowSelector: "[data-acct-row-id]",
    lockedPrefixCount,
    disabled: !canSort || busySwitchId !== "" || busyReorder,
    onCommit: (nextIds) => onReorder?.(nextIds),
  });
  const gripTip = L("拖动排序 · Alt + ↑ / ↓ 微调 · Esc 取消", "Drag to reorder · Alt + ↑ / ↓ · Esc to cancel");

  return (
    <div ref={drag.listRef} className="acct-body">
      {(snap?.dismissedLive?.[cap.id] ?? 0) > 0 && (
        <div className="acct-dismissed-bar">
          <span>
            {L(
              `检测到 ${snap?.dismissedLive?.[cap.id]} 个已从猫咖移除的本机登录凭据`,
              `Detected ${snap?.dismissedLive?.[cap.id]} local credential(s) previously removed from Clowder`,
            )}
          </span>
          <button type="button" className="btn btn-sm" disabled={busyRediscover} onClick={() => onRediscoverLive(cap.id)}>
            {busyRediscover ? <WorkingIndicator tone="inherit" size={12} /> : <Download size={12} />}
            <span>{L("重新导入", "Re-import")}</span>
          </button>
        </div>
      )}

      {canSort && (
        <div className="acct-reorder-hint">
          {L(
            "自动切号优先选长期额度最早重置的可用账号。重置时间相近、均无周期或删除当前账号时，按列表顺序选择。",
            "Auto-switch prefers the earliest long-term reset. Similar or missing resets and removal of the active account use list order.",
          )}
        </div>
      )}

      {platformAccounts.map((acc, idx) => {
        const open = isOpen(acc);
        return (
          <AccountReorderRow
            key={acc.id}
            rowAttr="data-acct-row-id"
            id={acc.id}
            label={acc.alias}
            index={idx}
            totalCount={platformAccounts.length}
            locked={idx < lockedPrefixCount}
            canSort={canSort}
            busyReorder={busyReorder}
            gripTip={gripTip}
            drag={drag}
          >
            {(grip) => (
              <AccountCard
                acc={acc}
                cap={cap}
                boundAgents={boundAgentsByAccount.get(acc.id) ?? []}
                canFold={canFold(acc)}
                isOpen={open}
                expanded={managedAccId === acc.id}
                busySwitchId={busySwitchId}
                refreshing={busyRefreshAll || busyRefreshIds.has(acc.id)}
                onToggleFold={() => onToggleFold(acc.id, !open)}
                onToggleManage={() => onToggleManage(acc.id)}
                onCloseManage={onCloseManage}
                onSwitch={onSwitch}
                onRefreshOne={onRefreshOne}
                onReauth={canAddAccount(cap) ? (account, mode) =>
                  onOpenAdd(account.adapter, mode, account.alias === account.user ? "" : account.alias) : undefined}
                onOpenTrend={onOpenTrend}
                onCommitAlias={onCommitAlias}
                onToggleInPool={onToggleInPool}
                onDelete={onDelete}
                reorderGrip={grip}
              />
            )}
          </AccountReorderRow>
        );
      })}
      {previousLogins.length > 0 && (
        <details key={cap.id} className="acct-previous">
          <summary>{L(`当前账号的旧登录记录（${previousLogins.length}）`, `Previous logins for the active account (${previousLogins.length})`)}</summary>
          {previousLogins.map(acc => (
            <div key={acc.id} id={"account-" + acc.id} className="acct-previous-row">
              <span>{fmtDateShort(acc.seenAt)} · {acc.alias}</span>
              <button type="button" className="btn btn-sm" onClick={() => onToggleManage(acc.id)}>
                {L("管理", "Manage")}
              </button>
              {managedAccId === acc.id && (
                <AccountManageDrawer
                  acc={acc} cap={cap} sourceText={fmtSourceLabel(acc, cap.label)} canFold={false}
                  onClose={onCloseManage} onCommitAlias={onCommitAlias} onToggleInPool={onToggleInPool} onDelete={onDelete}
                />
              )}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

export function PlatformAccountsWorkspace({
  snap, cap, platformAccounts, previousLogins, agents, initialFocusAccountId, switchTick,
  busySwitchId, busyRefreshAll, busyRefreshIds, busyRediscover, busyImport,
  onOpenAdd, onToggleAutoSwitch, onRediscoverLive, onImportMagpie,
  onSwitch, onRefreshOne, onOpenTrend, onCommitAlias, onToggleInPool, onDelete, busyReorder = false, onReorder,
}: PlatformAccountsWorkspaceProps) {
  const [openQuotas, setOpenQuotas] = useState<Record<string, boolean>>({});
  const [managedAccId, setManagedAccId] = useState<string>("");

  const prevSwitchTickRef = useRef(switchTick);
  useEffect(() => {
    if (prevSwitchTickRef.current === switchTick) return;
    prevSwitchTickRef.current = switchTick;
    setOpenQuotas({});
  }, [switchTick]);

  const prevAdapterRef = useRef(cap.id);
  useEffect(() => {
    if (prevAdapterRef.current === cap.id) return;
    prevAdapterRef.current = cap.id;
    setManagedAccId("");
  }, [cap.id]);

  const focusIdRef = useRef(initialFocusAccountId ?? "");
  useEffect(() => {
    if (!focusIdRef.current) return;
    const target = "account-" + focusIdRef.current;
    const history = document.getElementById(target)?.closest("details");
    if (history) history.open = true;
    if (focusQuotaCard(target)) {
      focusIdRef.current = "";
    }
  }, [platformAccounts]);

  const followingAgents = useMemo(
    () => agents.filter((a) => a.adapter === cap.id && a.available && !(a.accountId ?? "").trim()),
    [agents, cap.id],
  );

  const boundAgentsByAccount = useMemo(() => {
    const m = new Map<string, Agent[]>();
    for (const ag of agents) {
      const aid = (ag.accountId ?? "").trim();
      if (ag.adapter === cap.id && ag.available && aid) {
        const list = m.get(aid);
        if (list) list.push(ag);
        else m.set(aid, [ag]);
      }
    }
    return m;
  }, [agents, cap.id]);

  const canFold = (a: AccountView) => !a.lapsed && !!a.quota?.windows?.length;
  const isOpen = (a: AccountView) => openQuotas[a.id] ?? a.active;
  const foldable = platformAccounts.filter(canFold);
  const allOpen = foldable.every(isOpen);

  return (
    <>
      <PlatformAccountsHeader
        cap={cap}
        accountCount={platformAccounts.length}
        foldableCount={foldable.length}
        allOpen={allOpen}
        followingAgents={followingAgents}
        autoSwitchOn={Boolean(snap?.autoSwitch?.[cap.id])}
        onToggleFoldAll={() => setOpenQuotas(Object.fromEntries(foldable.map((a) => [a.id, !allOpen])))}
        onOpenAdd={() => onOpenAdd(cap.id)}
        onToggleAutoSwitch={() => onToggleAutoSwitch(cap.id)}
      />

      {platformAccounts.length === 0 ? (
        <PlatformAccountsEmpty
          cap={cap} snap={snap}
          busyRediscover={busyRediscover} busyImport={busyImport}
          onRediscoverLive={() => onRediscoverLive(cap.id)}
          onOpenAdd={() => onOpenAdd(cap.id)} onImportMagpie={onImportMagpie}
        />
      ) : (
        <PlatformAccountsListBody
          snap={snap} cap={cap} platformAccounts={platformAccounts} previousLogins={previousLogins}
          boundAgentsByAccount={boundAgentsByAccount}
          busySwitchId={busySwitchId} busyRefreshAll={busyRefreshAll}
          busyRefreshIds={busyRefreshIds} busyRediscover={busyRediscover}
          canFold={canFold} isOpen={isOpen} managedAccId={managedAccId}
          onRediscoverLive={onRediscoverLive}
          onToggleFold={(id, nextOpen) => setOpenQuotas((prev) => ({ ...prev, [id]: nextOpen }))}
          onToggleManage={(id) => setManagedAccId((prev) => (prev === id ? "" : id))}
          onCloseManage={() => setManagedAccId("")}
          onSwitch={onSwitch} onRefreshOne={onRefreshOne} onOpenAdd={onOpenAdd}
          onOpenTrend={onOpenTrend} onCommitAlias={onCommitAlias}
          onToggleInPool={onToggleInPool} onDelete={onDelete} busyReorder={busyReorder} onReorder={onReorder}
        />
      )}
    </>
  );
}
