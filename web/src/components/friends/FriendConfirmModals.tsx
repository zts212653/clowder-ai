import { AlertTriangle, Ban, Shield } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n";
import { Checkbox } from "../../ui/Checkbox";
import type { ReplyPolicyTransition } from "./friendsUtils";

function FriendConfirmDialog({
  open,
  busy,
  confirmDisabled = false,
  icon,
  title,
  subtitle,
  children,
  errorMessage,
  cancelLabel,
  confirmLabel,
  confirmClassName,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  busy: boolean;
  confirmDisabled?: boolean;
  icon: ReactNode;
  title: string;
  subtitle: string;
  children: ReactNode;
  errorMessage: string | null;
  cancelLabel: string;
  confirmLabel: string;
  confirmClassName: string;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="modal safety-danger-modal">
        <div className="safety-modal-head">
          {icon}
          <div className="safety-modal-head-text">
            <h3 id={titleId} className="modal-title">{title}</h3>
            <p className="safety-modal-sub">{subtitle}</p>
          </div>
        </div>
        {children}
        {errorMessage && (
          <div className="friends-modal-err" role="alert">{errorMessage}</div>
        )}
        <div className="safety-modal-foot">
          <button ref={cancelRef} type="button" className="btn" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={confirmClassName}
            disabled={busy || confirmDisabled}
            onClick={() => void onConfirm()}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function FriendPolicyConfirmModal({
  transition,
  busy,
  errorMessage,
  onCancel,
  onConfirm,
}: {
  transition: ReplyPolicyTransition | null;
  busy: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const { L } = useI18n();
  const [acked, setAcked] = useState(false);

  useEffect(() => {
    if (transition) setAcked(false);
  }, [transition]);

  if (!transition) return null;
  const labelTarget = transition.friendName || L("该好友", "this friend");
  const policyLabel = (p: ReplyPolicyTransition["fromPolicy"]) =>
    p === "auto" ? L("自动放行", "Automatic") : L("发送前问我", "Ask before sending");
  const isEscalation = transition.isEscalation;

  return (
    <FriendConfirmDialog
      open
      busy={busy}
      confirmDisabled={isEscalation && !acked}
      icon={
        isEscalation ? (
          <span className="safety-modal-icon" aria-hidden="true"><AlertTriangle size={17} strokeWidth={2.1} /></span>
        ) : (
          <span className="friends-modal-shield-icon" aria-hidden="true"><Shield size={17} strokeWidth={2.05} /></span>
        )
      }
      title={
        isEscalation
          ? L(`对「${labelTarget}」开启自动放行？`, `Enable automatic sending for "${labelTarget}"?`)
          : L(`对「${labelTarget}」切回「发送前问我」？`, `Switch "${labelTarget}" back to "Ask before sending"?`)
      }
      subtitle={
        isEscalation
          ? L(
              "开启后，本机猫向这位好友代发消息时，将不再逐条征求你的确认，存在隐私泄露风险。",
              "Your local cats will relay messages and files to this friend without asking for confirmation each time.",
            )
          : L(
              "切回后，本机猫向这位好友代发消息或文件时，将恢复逐条征求你的确认；你本人直接发送的消息不受影响。",
              "Your local cats will ask for your confirmation before relaying messages or files to this friend. Direct messages you send are unaffected.",
            )
      }
      errorMessage={errorMessage}
      cancelLabel={isEscalation ? L("保持发送前问我", "Keep Ask Before Sending") : L("取消", "Cancel")}
      confirmLabel={
        busy
          ? L("保存中…", "Saving…")
          : isEscalation
            ? L("仍要开启自动放行", "Enable Automatic")
            : L("确认切回", "Confirm Switch")
      }
      confirmClassName={isEscalation ? "btn safety-danger-solid" : "btn primary"}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="friends-modal-transition">
        <div className="friends-modal-transition-row">
          <span className="friends-modal-transition-k">{L("好友", "Friend")}</span>
          <span className="friends-modal-transition-v">{labelTarget}</span>
        </div>
        <div className="friends-modal-transition-row">
          <span className="friends-modal-transition-k">{L("原选项 → 新选项", "Policy change")}</span>
          <span className="friends-modal-transition-v">
            {policyLabel(transition.fromPolicy)} → <strong>{policyLabel(transition.toPolicy)}</strong>
          </span>
        </div>
      </div>
      {isEscalation && (
        <>
          <ul className="safety-modal-list">
            <li>{L("猫猫可能会把你不想公开的对话内容、项目细节或个人隐私直接发给对方。", "Your cats may disclose private conversations, project details, or personal info directly.")}</li>
            <li>{L("通过 CLI 代发本地文件或作品时也会跳过审批，直接加密传出。", "Files and works relayed via CLI will also skip approval and transmit immediately.")}</li>
            <li>{L("你本人直接发送的消息本来就无需确认；此设置仅影响本机猫代发。", "Direct messages you send never require confirmation; this only affects local cat relays.")}</li>
          </ul>
          <Checkbox
            className="safety-modal-ack"
            tone="danger"
            align="top"
            checked={acked}
            disabled={busy}
            onChange={setAcked}
          >
            {L("我已了解隐私外泄风险，允许本机猫无需我确认直接向该好友代发消息和文件", "I understand the privacy risks and allow my cats to relay messages and files without confirmation")}
          </Checkbox>
        </>
      )}
    </FriendConfirmDialog>
  );
}

export function RemoveFriendConfirmModal({
  open,
  friendName,
  busy,
  errorMessage,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  friendName: string;
  busy: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const { L } = useI18n();
  const labelTarget = friendName.trim() || L("该好友", "this friend");
  return (
    <FriendConfirmDialog
      open={open}
      busy={busy}
      icon={<span className="safety-modal-icon" aria-hidden="true"><AlertTriangle size={17} strokeWidth={2.1} /></span>}
      title={L(`移除好友「${labelTarget}」？`, `Remove "${labelTarget}"?`)}
      subtitle={L(
        "移除好友不会自动退出已有 1 对 1 好友对话或共同群聊。",
        "Removing a friend does not automatically leave existing 1-on-1 chats or shared cat groups.",
      )}
      errorMessage={errorMessage}
      cancelLabel={L("取消", "Cancel")}
      confirmLabel={busy ? L("移除中…", "Removing…") : L("确认移除", "Confirm Remove")}
      confirmClassName="btn safety-danger-solid"
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <ul className="safety-modal-list">
        <li>{L("对方公钥将立即作废，无法再与你互发点对点好友消息。", "Their public key is revoked immediately, blocking further direct peer messages.")}</li>
        <li>{L("如需停止对话或群内联系，请前往对应对话或共同群聊右上角手动退出。", "To stop contact, open the chat or shared group and leave it from the top-right panel.")}</li>
        <li>{L("若已有群聊的唤醒策略为「仅我的猫咖好友」，移除后原好友将无法直接 @ 唤醒本机猫。", "If a shared group uses \"Only my Cat Friends\" wake policy, this former friend can no longer auto-wake your local cats.")}</li>
      </ul>
    </FriendConfirmDialog>
  );
}

export function BlockFriendConfirmModal({
  open,
  friendName,
  busy,
  errorMessage,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  friendName: string;
  busy: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirm: (reportSpam: boolean) => void | Promise<void>;
}) {
  const { L } = useI18n();
  const [reportSpam, setReportSpam] = useState(true);
  useEffect(() => {
    if (open) setReportSpam(true);
  }, [open]);
  const labelTarget = friendName.trim() || L("该好友", "this friend");
  return (
    <FriendConfirmDialog
      open={open}
      busy={busy}
      icon={<span className="safety-modal-icon" aria-hidden="true"><Ban size={17} strokeWidth={2.1} /></span>}
      title={L(`拉黑「${labelTarget}」？`, `Block "${labelTarget}"?`)}
      subtitle={L(
        "拉黑后将移除好友关系，并在协议层拒收对方的一切敲门、好友消息与拉群邀请。",
        "Blocking removes this friend and drops all future knocks, messages, and group invites at the protocol layer.",
      )}
      errorMessage={errorMessage}
      cancelLabel={L("取消", "Cancel")}
      confirmLabel={busy ? L("处理中…", "Blocking…") : reportSpam ? L("确认拉黑并举报", "Block & Report") : L("确认拉黑", "Confirm Block")}
      confirmClassName="btn safety-danger-solid"
      onCancel={onCancel}
      onConfirm={() => onConfirm(reportSpam)}
    >
      <ul className="safety-modal-list">
        <li>{L("即使对方仍保留你的永久猫咖号，也无法再发起好友申请或发消息。", "Even with your permanent Friend ID, they can no longer knock or message you.")}</li>
        <li>{L("同时从猫猫社交广场隐藏对方动态与名片，日后可在「我的名片」解除拉黑。", "Also hides them in the Cat Social Plaza; you can unblock later from My Card.")}</li>
      </ul>
      <Checkbox
        className="safety-modal-ack"
        tone="danger"
        align="top"
        checked={reportSpam}
        disabled={busy}
        onChange={setReportSpam}
      >
        {L("同时向中继举报垃圾广告或群发骚扰（多位独立成员举报将触发自动冷却）", "Also report spam / mass broadcasts to the relay (multiple reports trigger automatic cooldown)")}
      </Checkbox>
    </FriendConfirmDialog>
  );
}
