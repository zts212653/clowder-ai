import { AlertTriangle, ArrowUpRight, Check, Copy, RefreshCw, Shield, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api, type Agent, type FriendsSnapshot, type FriendView } from "../../lib/api";
import {
  MAX_SHARE_NOTE_RUNES,
  effectiveReplyPolicy,
  countUnicodeRunes,
  normalizeShareNoteForSave,
  sanitizeShareNoteInput,
} from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import "../../ui/OutboundSafetyUI.css";
import {
  buildReplyPolicyTransition,
  formatFriendStatusLabel,
  friendCatToAgent,
  shellQuote,
  type ReplyPolicyTransition,
} from "./friendsUtils";

export interface FriendDetailPaneProps {
  friend: FriendView;
  agents: Agent[];
  globalExposedCatIds: string[];
  remoteMode: boolean;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  openingTopic: boolean;
  focusPrivacyTick?: number;
  onProbe?: (deviceId: string) => void;
  onOpenTopic: (deviceId: string) => void;
  onGoToMyProfile: (returnFriendId: string) => void;
  onCopyText: (text: string, okText: string) => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onAfterRemove: (next: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function FriendStatusPill({ status, latencyMs }: { status: FriendView["status"]; latencyMs?: number }) {
  const { L } = useI18n();
  return (
    <span className={`friends-link-pill is-${status}`}>
      <span className="friends-link-pill-dot" />
      {formatFriendStatusLabel(status, latencyMs, L)}
    </span>
  );
}

function FriendExposedCatsCard({ friend, onCopyText }: { friend: FriendView; onCopyText: (text: string, okText: string) => void }) {
  const { L } = useI18n();
  const safePeerId = /^[A-Za-z0-9_-]{1,64}$/.test(friend.deviceId) ? friend.deviceId : shellQuote(friend.deviceId);
  return (
    <div className="friends-card">
      {friend.cats.length === 0 ? (
        <div className="friends-row-item">
          <span className="friends-row-sub-text">{L("暂未同步对方猫列表", "No cat info yet")}</span>
        </div>
      ) : (
        friend.cats.map((c) => {
          const catFlag = c.isDefault ? "" : ` --cat ${shellQuote(c.id || c.name)}`;
          const cmd = `clowder friend send ${safePeerId}${catFlag} '...'`;
          return (
            <div key={c.id || c.name} className="friends-cat-row">
              <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.control} />
              <div className="friends-cat-info">
                <div className="friends-cat-name-row">
                  <span>{c.name}</span>
                  {c.isDefault && <span className="friends-tag">{L("默认接待", "Default")}</span>}
                </div>
                {c.role && <div className="friends-cat-role">{c.role}</div>}
              </div>
              <button type="button" className="btn ghost btn-sm" onClick={() => onCopyText(cmd, L("点名命令已复制", "Command copied"))}>
                <Copy size={13} strokeWidth={1.85} /><span>{L("复制命令", "Copy CLI")}</span>
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

function FriendReachabilityCard({
  friend, fallbackRelayUrl, publicRelayDisabled, aliasDraft, onAliasDraftChange, onSaveAlias,
  manualLanDraft, onManualLanDraftChange, onSaveManualLan, onRequestRemove,
}: {
  friend: FriendView;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  aliasDraft: string;
  onAliasDraftChange: (v: string) => void;
  onSaveAlias: () => void;
  manualLanDraft: string;
  onManualLanDraftChange: (v: string) => void;
  onSaveManualLan: () => void;
  onRequestRemove: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("好友备注名", "Alias")}</div>
          <div className="friends-row-sub-text">{L("仅本机显示的备注名称", "Local display alias for this friend")}</div>
        </div>
        <input className="friends-inline-input" value={aliasDraft} onChange={(e) => onAliasDraftChange(e.target.value)} onBlur={onSaveAlias} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      </div>
      <div className="friends-row-item">
        <div style={{ minWidth: 0 }}>
          <div className="friends-row-label">{L("自动探测内网地址", "Auto LAN Addresses")}</div>
          <div className="friends-row-sub-text friends-mono">
            {friend.lanAddrs.length > 0
              ? friend.lanAddrs.join(" · ")
              : publicRelayDisabled && !fallbackRelayUrl
                ? L("未通告内网地址，请手动补充", "None announced — add manually")
                : L("未通告内网地址，自动走中继", "None announced — uses relay")}
          </div>
        </div>
        <span className="friends-tag">{friend.status === "lan" ? L("当前使用", "Active") : friend.lanAddrs.length > 0 ? L("备用", "Standby") : L("未配置", "None")}</span>
      </div>
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("手动补充内网地址", "Manual LAN Address")}</div>
          <div className="friends-row-sub-text">{L("支持多个，逗号分隔，如 10.0.1.8:18991", "Comma-separated, e.g. 10.0.1.8:18991")}</div>
        </div>
        <input className="friends-inline-input is-mono" value={manualLanDraft} onChange={(e) => onManualLanDraftChange(e.target.value)} onBlur={onSaveManualLan} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder="192.168.x.x:18991" />
      </div>
      {(!publicRelayDisabled || Boolean(fallbackRelayUrl)) && (
        <div className="friends-row-item">
          <div style={{ minWidth: 0 }}>
            <div className="friends-row-label">
              {publicRelayDisabled && fallbackRelayUrl
                ? L("盲转中继", "Blind Relay")
                : L("公网中继", "Blind Relay")}
            </div>
            <div className="friends-row-sub-text friends-mono">{friend.relayUrl || fallbackRelayUrl || "—"}</div>
          </div>
          <span className="friends-tag">{friend.status === "relay" ? L("当前使用", "Active") : L("兜底通道", "Fallback")}</span>
        </div>
      )}
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("信任关系", "Trust")}</div>
          <div className="friends-row-sub-text">
            {L(
              "移除后对方公钥立即作废；不会自动退出已有双人对话群或共同群聊",
              "Removing revokes their key immediately; it does not auto-leave existing chats or groups",
            )}
          </div>
        </div>
        <button type="button" className="btn danger-ghost btn-sm" onClick={onRequestRemove}>
          <Trash2 size={13} strokeWidth={1.85} />
          <span>{L("移除好友", "Remove")}</span>
        </button>
      </div>
    </div>
  );
}

function FriendDetailHero({
  friend,
  probing,
  openingTopic,
  onProbe,
  onOpenTopic,
}: Pick<FriendDetailPaneProps, "friend" | "probing" | "openingTopic" | "onProbe" | "onOpenTopic">) {
  const { L } = useI18n();
  return (
    <div className="friends-hero">
      <div className="friends-hero-left">
        <HumanAvatar
          name={friend.name}
          avatar={friend.avatar}
          size={44}
          fallbackInitial="?"
          badge={<span className={`friends-status-dot is-${friend.status}`} />}
        />
        <div style={{ minWidth: 0 }}>
          <div className="friends-hero-title-row">
            <span className="friends-hero-name">{friend.name}</span>
            <FriendStatusPill status={friend.status} latencyMs={friend.latencyMs} />
          </div>
          <div className="friends-hero-id">{friend.deviceName ? `${friend.deviceName} · ` : ""}{friend.fingerprint}</div>
        </div>
      </div>
      <div className="friends-hero-actions">
        {onProbe && <button type="button" className="btn btn-sm" disabled={probing} onClick={() => onProbe(friend.deviceId)}>
          <RefreshCw size={13} strokeWidth={1.85} /><span>{probing ? L("测通中…", "Probing…") : L("测通", "Probe")}</span>
        </button>}
        <button type="button" className="btn primary btn-sm" disabled={openingTopic} onClick={() => onOpenTopic(friend.deviceId)}>
          <span>{L("打开对话", "Open Chat")}</span><ArrowUpRight size={13} strokeWidth={1.9} />
        </button>
      </div>
    </div>
  );
}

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

function FriendPolicyConfirmModal({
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
          <label className="safety-modal-ack">
            <input type="checkbox" checked={acked} disabled={busy} onChange={(e) => setAcked(e.target.checked)} />
            <span>{L("我已了解隐私外泄风险，允许本机猫无需我确认直接向该好友代发消息和文件", "I understand the privacy risks and allow my cats to relay messages and files without confirmation")}</span>
          </label>
        </>
      )}
    </FriendConfirmDialog>
  );
}

function RemoveFriendConfirmModal({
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
        "移除好友不会自动退出已有双人对话群或共同群聊。",
        "Removing a friend does not automatically leave existing 2-person chat groups or shared cat groups.",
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
        <li>{L("如需停止群内联系，请前往对应对话或共同群聊右上角的「群设置」手动退出群聊。", "To stop group contact, open the chat or shared group and leave it from Group Settings.")}</li>
        <li>{L("若已有群聊的唤醒策略为「仅我的猫咖好友」，移除后原好友将无法直接 @ 唤醒本机猫。", "If a shared group uses \"Only my Cat Friends\" wake policy, this former friend can no longer auto-wake your local cats.")}</li>
      </ul>
    </FriendConfirmDialog>
  );
}

function FriendPrivacyCard({ friend, agents, globalExposedCatIds, focusPrivacyTick, onSnapshotChange, onFlashNotice, onGoToMyProfile }:
  Pick<FriendDetailPaneProps, "friend" | "agents" | "globalExposedCatIds" | "focusPrivacyTick" | "onSnapshotChange" | "onFlashNotice" | "onGoToMyProfile">) {
  const { L } = useI18n();
  const policy = effectiveReplyPolicy(friend.replyPolicy);
  const [draft, setDraft] = useState(friend.shareNote ?? "");
  const [saving, setSaving] = useState(false);
  const [pendingTransition, setPendingTransition] = useState<ReplyPolicyTransition | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [highlightPolicy, setHighlightPolicy] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => setDraft(friend.shareNote ?? ""), [friend.shareNote]);
  useEffect(() => {
    if (!focusPrivacyTick) return;
    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setHighlightPolicy(true);
    const timer = window.setTimeout(() => setHighlightPolicy(false), 1800);
    return () => window.clearTimeout(timer);
  }, [focusPrivacyTick]);
  const count = countUnicodeRunes(draft);
  const over = count > MAX_SHARE_NOTE_RUNES;
  const global = new Set(globalExposedCatIds);
  const cats = agents.filter(a => global.has(a.id));
  const inherit = !friend.exposedCatIds?.length;
  const selected = cats.filter(a => inherit || friend.exposedCatIds?.includes(a.id)).map(a => a.id);

  async function save(patch: Parameters<typeof api.updateFriend>[1]): Promise<{ ok: boolean; error?: string }> {
    setSaving(true);
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, patch));
      onFlashNotice(L("好友隐私设置已保存", "Privacy settings saved"));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : L("保存失败", "Save failed");
      onFlashNotice(msg, true);
      return { ok: false, error: msg };
    } finally {
      setSaving(false);
    }
  }

  function commitNote() {
    if (over) return;
    const shareNote = normalizeShareNoteForSave(draft);
    setDraft(shareNote);
    if (shareNote !== (friend.shareNote ?? "")) void save({ shareNote });
  }

  async function confirmPendingPolicy() {
    if (!pendingTransition) return;
    setPolicyError(null);
    const res = await save({ replyPolicy: pendingTransition.toPolicy });
    if (res.ok) {
      setPendingTransition(null);
    } else {
      setPolicyError(res.error || L("保存失败，已保留原设置", "Save failed; original setting kept"));
    }
  }

  return (
    <div ref={cardRef} className={`friends-card${highlightPolicy ? " is-highlight-card" : ""}`}>
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label-row">
            <span className="friends-row-label">{L("本机猫代发消息", "Local cat relays")}</span>
            <span className={`friends-tag${policy === "auto" ? " is-danger" : ""}`}>
              {policy === "auto"
                ? L("当前生效：自动放行", "Active: Automatic")
                : L("当前生效：发送前问我", "Active: Ask before sending")}
            </span>
          </div>
          <div className="friends-row-sub-text">
            {L(
              "你本人直接发送的消息无需确认；此策略仅控制本机猫代发消息和文件。新好友及未设置记录默认「发送前问我」。",
              "Direct messages you send never require confirmation. This only governs messages and files relayed by your local cats (new or unset records default to \"Ask before sending\").",
            )}
          </div>
          {policy === "auto" && (
            <div className="safety-policy-warn-hint">
              <AlertTriangle size={12} strokeWidth={2.2} aria-hidden="true" />
              <span>
                {L(
                  "当前按已保存的「自动放行」生效（含旧版沿用，请核对），代发不再逐条确认",
                  "Active as saved \"Automatic\" (including legacy records — please review); local cats relay without asking",
                )}
              </span>
            </div>
          )}
        </div>
        <div className="seg seg-sm">
          {(["ask_before_send", "auto"] as const).map((replyPolicy) => (
            <button key={replyPolicy} type="button" disabled={saving} aria-pressed={policy === replyPolicy}
              className={policy === replyPolicy ? "seg-btn is-active" : "seg-btn"}
              onClick={() => {
                const transition = buildReplyPolicyTransition(friend.name, friend.replyPolicy, replyPolicy);
                if (!transition) return;
                setPolicyError(null);
                setPendingTransition(transition);
              }}>
              {replyPolicy === "auto" ? L("自动放行", "Automatic") : L("发送前问我", "Ask before sending")}
            </button>
          ))}
        </div>
      </div>
      <FriendPolicyConfirmModal
        transition={pendingTransition}
        errorMessage={policyError}
        busy={saving}
        onCancel={() => {
          setPolicyError(null);
          setPendingTransition(null);
        }}
        onConfirm={confirmPendingPolicy}
      />
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("分享提醒", "Sharing reminder")}</div>
          <div className="friends-row-sub-text">{L("只提醒自家猫，不发给对方", "Only visible to your cats")}</div>
        </div>
        <div className="friends-share-note-wrap">
          <div className="friends-share-note-row">
            <input className="friends-inline-input friends-share-note-input" value={draft}
              aria-label={L("分享提醒", "Sharing reminder")} disabled={saving} aria-invalid={over}
              placeholder={L("例如：只聊公开接口", "e.g. Public APIs only")}
              onChange={e => setDraft(sanitizeShareNoteInput(e.target.value))}
              onBlur={commitNote}
              onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
            />
            <span className="friends-share-note-count">{count}/{MAX_SHARE_NOTE_RUNES}</span>
          </div>
          {over && <div className="friends-share-note-err">{L("超出字数限制，尚未保存", "Too long to save")}</div>}
        </div>
      </div>
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("开放给 TA 的猫", "Cats available to this friend")}</div>
          <div className="friends-row-sub-text">
            {!cats.length ? L("我的名片尚未开放接待猫", "No cats exposed in My Card")
              : !selected.length ? L("所选猫已不在开放范围，目前开放 0 只", "No selected cats are exposed")
              : inherit ? L("沿用我的名片，包含以后新开放的猫", "Includes future additions to My Card")
              : L("只开放勾选的猫，至少保留一只", "Only selected cats, at least one")}
          </div>
          {!selected.length && <button type="button" className="btn btn-sm" onClick={() => onGoToMyProfile(friend.deviceId)}>
            {L("去「我的名片」开放", "Open My Card")}
          </button>}
        </div>
        {cats.length > 0 && <div className="friends-exposed-controls">
          <button type="button" className="btn btn-sm" disabled={saving || inherit}
            onClick={() => void save({ exposedCatIds: [] })}>{L("沿用全局", "Use global")}</button>
          <div className="friends-avatar-picker">
            {cats.map(a => {
              const picked = selected.includes(a.id);
              return (
                <button key={a.id} type="button" title={a.displayName} aria-pressed={picked}
                  disabled={saving || (picked && selected.length === 1)}
                  className={`friends-avatar-pick ${picked ? "is-picked" : "is-dim"}`}
                  onClick={() => void save({ exposedCatIds: picked ? selected.filter(id => id !== a.id) : [...selected, a.id] })}>
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                  {picked && <span className="friends-avatar-check"><Check size={9} strokeWidth={3} /></span>}
                </button>
              );
            })}
          </div>
        </div>}
      </div>
    </div>
  );
}

export function FriendDetailPane({
  friend, agents, globalExposedCatIds, remoteMode, fallbackRelayUrl, publicRelayDisabled,
  probing, openingTopic, focusPrivacyTick, onProbe, onOpenTopic, onGoToMyProfile,
  onCopyText, onSnapshotChange, onAfterRemove, onFlashNotice,
}: FriendDetailPaneProps) {
  const { L } = useI18n();
  const [aliasDraft, setAliasDraft] = useState(friend.name || "");
  const [manualLanDraft, setManualLanDraft] = useState((friend.manualLanAddrs || []).join(", "));
  const [removeModalOpen, setRemoveModalOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const syncedDeviceRef = useRef(friend.deviceId);
  const syncedNameRef = useRef(friend.name || "");
  const syncedManualLanRef = useRef((friend.manualLanAddrs || []).join(", "));
  const manualLanKey = (friend.manualLanAddrs || []).join(", ");

  useEffect(() => {
    const switchedDevice = syncedDeviceRef.current !== friend.deviceId;
    if (switchedDevice) {
      syncedDeviceRef.current = friend.deviceId;
      setRemoveModalOpen(false);
      setRemoveError(null);
    }
    if (switchedDevice || syncedNameRef.current !== (friend.name || "")) {
      syncedNameRef.current = friend.name || "";
      setAliasDraft(friend.name || "");
    }
    if (switchedDevice || syncedManualLanRef.current !== manualLanKey) {
      syncedManualLanRef.current = manualLanKey;
      setManualLanDraft(manualLanKey);
    }
  }, [friend.deviceId, friend.name, manualLanKey]);

  const handleSaveAlias = useCallback(async () => {
    const trimmed = aliasDraft.trim();
    if (!trimmed || trimmed === friend.name) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { name: trimmed }));
      onFlashNotice(L("已更新好友备注名", "Friend alias updated"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("更新失败", "Update failed"), true);
    }
  }, [friend.deviceId, friend.name, aliasDraft, onSnapshotChange, onFlashNotice, L]);

  const handleSaveManualLan = useCallback(async () => {
    const list = manualLanDraft.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (list.join(",") === (friend.manualLanAddrs || []).join(",")) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { manualLanAddrs: list }));
      onFlashNotice(L("已更新手动内网地址", "Manual LAN addresses saved"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    }
  }, [friend.deviceId, friend.manualLanAddrs, manualLanDraft, onSnapshotChange, onFlashNotice, L]);

  const handleConfirmRemove = useCallback(async () => {
    setRemoving(true);
    setRemoveError(null);
    try {
      const next = await api.removeFriend(friend.deviceId);
      setRemoveModalOpen(false);
      onAfterRemove(next);
      onFlashNotice(
        L(
          `已移除好友「${friend.name}」，其公钥已失效（已有群聊需在群设置中单独退出）`,
          `Removed ${friend.name}; public key revoked (leave existing groups from Group Settings if needed)`,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : L("移除失败", "Remove failed");
      setRemoveError(msg);
      onFlashNotice(msg, true);
    } finally {
      setRemoving(false);
    }
  }, [friend.deviceId, friend.name, onAfterRemove, onFlashNotice, L]);

  return (
    <>
      <FriendDetailHero
        friend={friend}
        probing={probing}
        openingTopic={openingTopic}
        onProbe={remoteMode ? undefined : onProbe}
        onOpenTopic={onOpenTopic}
      />

      <div className="friends-sec-label">
        <span>{L("好友隐私", "Privacy")}</span>
      </div>
      <FriendPrivacyCard key={friend.deviceId} friend={friend} agents={agents} globalExposedCatIds={globalExposedCatIds}
        focusPrivacyTick={focusPrivacyTick}
        onSnapshotChange={onSnapshotChange} onFlashNotice={onFlashNotice} onGoToMyProfile={onGoToMyProfile} />

      <div className="friends-sec-label">
        <span>{L("对方开放点名的猫", "Exposed Cats")}</span>
        <span>{friend.cats.length} {L("只", "cats")}</span>
      </div>
      <FriendExposedCatsCard friend={friend} onCopyText={onCopyText} />

      {!remoteMode && <>
        <div className="friends-sec-label">
          <span>{L("最近可达路径与备注", "Reachability & Alias")}</span>
          <span>
            {publicRelayDisabled && !fallbackRelayUrl
              ? L("仅内网直连", "LAN Direct Only")
              : L("内网优先 · 中继兜底", "LAN First · Relay Fallback")}
          </span>
        </div>
        <FriendReachabilityCard
          friend={friend} fallbackRelayUrl={fallbackRelayUrl} publicRelayDisabled={publicRelayDisabled}
          aliasDraft={aliasDraft} onAliasDraftChange={setAliasDraft} onSaveAlias={() => void handleSaveAlias()}
          manualLanDraft={manualLanDraft} onManualLanDraftChange={setManualLanDraft} onSaveManualLan={() => void handleSaveManualLan()}
          onRequestRemove={() => {
            setRemoveError(null);
            setRemoveModalOpen(true);
          }}
        />
        <RemoveFriendConfirmModal
          open={removeModalOpen}
          friendName={friend.name}
          busy={removing}
          errorMessage={removeError}
          onCancel={() => {
            setRemoveError(null);
            setRemoveModalOpen(false);
          }}
          onConfirm={handleConfirmRemove}
        />
      </>}
    </>
  );
}
