import { Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AccountView, AdapterAccountCapability } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { QuotaDetails } from "./AccountQuotaBlocks";

export interface AccountManageDrawerProps {
  acc: AccountView;
  cap: AdapterAccountCapability;
  sourceText: string;
  canFold: boolean;
  onClose: () => void;
  onCommitAlias: (acc: AccountView, nextAlias: string) => Promise<boolean>;
  onToggleInPool: (acc: AccountView) => Promise<void>;
  onDelete: (acc: AccountView) => Promise<boolean>;
}

function useDrawerPaneAlignment(drawerRef: React.RefObject<HTMLDialogElement | null>, accId: string) {
  useEffect(() => {
    const dialog = drawerRef.current;
    const pane = dialog?.closest(".acct-main");
    if (!dialog || !pane) return;
    const align = () => {
      const { left, top, width, height } = pane.getBoundingClientRect();
      Object.assign(dialog.style, {
        left: left + "px",
        top: top + "px",
        width: width + "px",
        height: height + "px",
      });
    };
    align();
    const trigger = document.activeElement;
    dialog.showModal();
    const observer = new ResizeObserver(align);
    observer.observe(pane);
    window.addEventListener("resize", align);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", align);
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, [drawerRef, accId]);
}

function AccountRemoveFooter({
  confirmRemove, busyRemove, onAskRemove, onCancelRemove, onConfirmRemove,
}: {
  confirmRemove: boolean;
  busyRemove: boolean;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="acct-exp-foot">
      <span className="acct-exp-note">
        {L(
          "仅从猫咖保险库移除，不影响本机登录与远端订阅",
          "Removes from Clowder Vault only; does not affect local login or remote subscription",
        )}
      </span>
      {confirmRemove ? (
        <div className="acct-remove-confirm">
          <span>{L("确认移除？", "Confirm remove?")}</span>
          <button type="button" className="btn danger-fill btn-sm" disabled={busyRemove} onClick={onConfirmRemove}>
            {busyRemove ? L("移除中…", "Removing…") : L("移除", "Remove")}
          </button>
          <button type="button" className="btn ghost btn-sm" disabled={busyRemove} onClick={onCancelRemove}>
            {L("取消", "Cancel")}
          </button>
        </div>
      ) : (
        <button type="button" className="btn danger-ghost btn-sm" onClick={onAskRemove}>
          <Trash2 size={12} />
          <span>{L("移除", "Remove")}</span>
        </button>
      )}
    </div>
  );
}

function AccountDrawerFields({
  acc, cap, sourceText, canFold, aliasDraft, onChangeAlias, onBlurAlias, onToggleInPool,
}: {
  acc: AccountView;
  cap: AdapterAccountCapability;
  sourceText: string;
  canFold: boolean;
  aliasDraft: string;
  onChangeAlias: (v: string) => void;
  onBlurAlias: () => void;
  onToggleInPool: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="acct-exp-row">
        <span className="acct-exp-label">{L("账号备注", "Account label")}</span>
        <input
          className="acct-alias-input"
          aria-label={L("账号备注", "Account label")}
          value={aliasDraft}
          placeholder={acc.email || acc.user}
          onChange={(e) => onChangeAlias(e.target.value)}
          onBlur={onBlurAlias}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      </div>

      {cap.supportsAutoSwitch && (
        <div className="acct-exp-row">
          <span
            className="acct-exp-label"
            title={L(
              "取消勾选后，自动切换将跳过此账号（仍可手动设为当前）",
              "When off, auto-switch skips this account (you can still set it active manually)",
            )}
          >
            {L("参与自动切换可用池", "Include in auto-switch pool")}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={acc.inPool}
            aria-label={L("参与自动切换可用池", "Include in auto-switch pool")}
            className={`acct-toggle sm${acc.inPool ? " is-on" : ""}`}
            onClick={onToggleInPool}
          />
        </div>
      )}

      <div className="acct-exp-row">
        <span className="acct-exp-label">{L("凭据来源", "Source")}</span>
        <span className="acct-muted-val">{sourceText}</span>
      </div>

      {canFold && acc.quota && <QuotaDetails windows={acc.quota.windows} />}
    </>
  );
}

export function AccountManageDrawer({
  acc, cap, sourceText, canFold, onClose, onCommitAlias, onToggleInPool, onDelete,
}: AccountManageDrawerProps) {
  const { L } = useI18n();
  const drawerRef = useRef<HTMLDialogElement>(null);
  const [aliasDraft, setAliasDraft] = useState(acc.alias);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busyRemove, setBusyRemove] = useState(false);

  const syncedIdRef = useRef(acc.id);
  const syncedAliasRef = useRef(acc.alias);
  useEffect(() => {
    const switched = syncedIdRef.current !== acc.id;
    if (switched) {
      syncedIdRef.current = acc.id;
      setConfirmRemove(false);
    }
    if (switched || syncedAliasRef.current !== acc.alias) {
      syncedAliasRef.current = acc.alias;
      setAliasDraft(acc.alias);
    }
  }, [acc.id, acc.alias]);

  useDrawerPaneAlignment(drawerRef, acc.id);

  const handleBlurAlias = async () => {
    const trimmed = aliasDraft.trim();
    if (!trimmed || trimmed === acc.alias) {
      setAliasDraft(acc.alias);
      return;
    }
    const ok = await onCommitAlias(acc, trimmed);
    if (!ok) setAliasDraft(acc.alias);
  };

  const handleConfirmDelete = async () => {
    setBusyRemove(true);
    try {
      const ok = await onDelete(acc);
      setConfirmRemove(false);
      if (ok) onClose();
    } finally {
      setBusyRemove(false);
    }
  };

  return (
    <dialog
      ref={drawerRef}
      className="acct-drawer"
      aria-label={acc.alias}
      onKeyDown={(e) => { if (e.key === "Escape") e.stopPropagation(); }}
      onCancel={onClose}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="acct-drawer-panel">
        <div className="acct-exp-row">
          <strong className="acct-drawer-title" title={acc.alias}>{acc.alias}</strong>
          <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <AccountDrawerFields
          acc={acc}
          cap={cap}
          sourceText={sourceText}
          canFold={canFold}
          aliasDraft={aliasDraft}
          onChangeAlias={setAliasDraft}
          onBlurAlias={() => void handleBlurAlias()}
          onToggleInPool={() => void onToggleInPool(acc)}
        />
        <AccountRemoveFooter
          confirmRemove={confirmRemove}
          busyRemove={busyRemove}
          onAskRemove={() => setConfirmRemove(true)}
          onCancelRemove={() => setConfirmRemove(false)}
          onConfirmRemove={() => void handleConfirmDelete()}
        />
      </div>
    </dialog>
  );
}
