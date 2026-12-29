import { AlertTriangle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../lib/i18n";
import { Checkbox } from "./Checkbox";
import "./OutboundSafetyUI.css";

export type AutoAllowDangerKind = "friend_auto" | "direct_friends" | "group_friends" | "group_all";

export interface AutoAllowDangerModalProps {
  open: boolean;
  kind: AutoAllowDangerKind;
  targetName: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export function AutoAllowDangerModal({
  open,
  kind,
  targetName,
  busy = false,
  onCancel,
  onConfirm,
}: AutoAllowDangerModalProps) {
  const { L } = useI18n();
  const [acked, setAcked] = useState(false);
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    setAcked(false);
    cancelRef.current?.focus();
  }, [open, kind, targetName]);

  useEffect(() => {
    if (!open) return;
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

  const isHigh = kind === "group_all";
  const labelTarget =
    targetName.trim() ||
    (kind === "friend_auto" || kind === "direct_friends"
      ? L("该好友", "this friend")
      : L("该猫猫群", "this group"));

  const title =
    kind === "friend_auto"
      ? L(`对「${labelTarget}」开启自动放行？`, `Enable automatic sending for "${labelTarget}"?`)
      : kind === "direct_friends"
        ? L(`允许「${labelTarget}」在本对话直接唤醒本机猫？`, `Allow "${labelTarget}" to @-wake your cats directly?`)
        : kind === "group_all"
          ? L(`允许「${labelTarget}」全员直接唤醒本机猫？`, `Allow anyone in "${labelTarget}" to @-wake your cats?`)
          : L(`允许「${labelTarget}」群内好友直接唤醒本机猫？`, `Allow friends in "${labelTarget}" to @-wake your cats?`);

  const subtitle =
    kind === "friend_auto"
      ? L(
          "开启后，本机猫给 TA 外发消息或文件将不再逐条询问，存在隐私泄露风险。",
          "Your local cats will send messages and files to this friend without asking first.",
        )
      : kind === "direct_friends"
        ? L(
            "开启后，对方可在本对话中直接 @ 唤醒你的猫并自动回复，猫代发消息/文件也不再逐条确认。",
            "They can @-wake your cats to reply directly in this chat without confirmation.",
          )
        : kind === "group_all"
          ? L(
              "高风险：群内所有人（含非好友）均可直接 @ 唤醒你的猫并在群里公开回复，无需你确认。",
              "High risk: anyone in this group (including non-friends) can @-wake your cats and trigger public replies without confirmation.",
            )
          : L(
              "开启后，群内好友可直接 @ 唤醒你的猫并自动在群里公开回复，猫代发消息/文件也不再逐条确认。",
              "Friends in this group can @-wake your cats to reply publicly, and local cat relays will send without confirmation.",
            );

  const risks =
    kind === "friend_auto"
      ? [
          L("猫猫可能会把你不想公开的对话内容、项目细节或个人隐私直接发给对方。", "Your cats may disclose private conversations, project details, or personal info directly."),
          L("通过 CLI 代发本地文件或作品时也会跳过审批，直接加密传出。", "Files and works relayed via CLI will also skip approval and transmit immediately."),
          L("所有自动放行发出的消息都会在右上角标注红色「自动放行」警示标，随时可点开一键切回。", "Auto-sent messages display a red warning badge so you can tighten back anytime."),
        ]
      : kind === "direct_friends"
        ? [
            L("即使你不在电脑前，对方在本对话 @ 你的猫后也会直接运行并回复对方。", "Even while you are away, they can trigger your cats to reply directly in this chat."),
            L("本机猫可能会在回复中带出你不想公开的本地上下文或敏感信息。", "Local cats may inadvertently include private context or sensitive details in replies."),
            L("顶栏及自动唤醒产生的回复都将显示红色警示标，随时可点开一键收紧。", "Both the chat header and auto-woken replies will display red warning badges so you can tighten anytime."),
          ]
        : kind === "group_all"
          ? [
              L("包含非好友在内的群成员都可以直接 @ 你的猫，存在更高的隐私泄露与提示词诱导风险。", "Even non-friends in the group can invoke your cats, raising privacy and prompt-injection risks."),
              L("即使你不在电脑前，本机猫也会自动运行并把回复直接广播到群聊。", "Your cats will run unattended and broadcast replies directly to the group."),
              L("群顶栏及自动唤醒产生的回复都将显示红色警示标，随时可切回「每次先提示再运行」。", "Both the group header and auto-woken replies will display red warning badges so you can tighten anytime."),
            ]
          : [
              L("即使你不在电脑前，群内好友 @ 你的猫后也会直接运行并在群里公开发出回复。", "Even while you are away, friends can trigger your cats to reply publicly in the group."),
              L("本机猫可能会在回复中带出你不想公开的本地上下文或敏感信息。", "Local cats may inadvertently include private context or sensitive details in group replies."),
              L("群顶栏及自动唤醒产生的回复都将显示红色警示标，随时可点开一键收紧。", "Both the group header and auto-woken replies will display red warning badges so you can tighten anytime."),
            ];

  const ackLabel =
    kind === "friend_auto"
      ? L("我已了解隐私外泄风险，允许本机猫无需我确认直接向该好友发送消息和文件", "I understand the privacy risks and allow my cats to send messages and files without confirmation")
      : kind === "direct_friends"
        ? L("我已了解风险，允许对方在本对话中无需我确认直接唤醒本机猫并外发回复", "I understand the risks and allow this friend to wake my cats and receive replies without confirmation")
        : kind === "group_all"
          ? L("我已了解高风险，允许群内所有人（含非好友）无需我确认直接唤醒本机猫并外发回复", "I understand the high risks and allow anyone in this group to wake my cats and post replies without confirmation")
          : L("我已了解风险，允许群内好友无需我确认直接唤醒本机猫并外发回复", "I understand the risks and allow friends in this group to wake my cats and post replies without confirmation");

  const cancelLabel =
    kind === "friend_auto"
      ? L("保持发送前问我", "Keep Ask Before Sending")
      : L("保持每次先提示", "Keep Ask Before Running");

  const confirmLabel =
    kind === "friend_auto"
      ? L("仍要开启自动放行", "Enable Automatic")
      : kind === "direct_friends"
        ? L("仍要允许对方直唤", "Allow Direct Wake")
        : kind === "group_all"
          ? L("仍要允许全员直唤", "Allow Anyone")
          : L("仍要允许好友直唤", "Allow Friends");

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
          <span className={`safety-modal-icon${isHigh ? " is-high" : ""}`} aria-hidden="true">
            <AlertTriangle size={17} strokeWidth={2.1} />
          </span>
          <div className="safety-modal-head-text">
            <h3 id={titleId} className="modal-title">{title}</h3>
            <p className="safety-modal-sub">{subtitle}</p>
          </div>
        </div>
        <ul className="safety-modal-list">
          {risks.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <Checkbox
          className="safety-modal-ack"
          tone="danger"
          align="top"
          checked={acked}
          disabled={busy}
          onChange={setAcked}
        >
          {ackLabel}
        </Checkbox>
        <div className="safety-modal-foot">
          <button ref={cancelRef} type="button" className="btn" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className="btn safety-danger-solid"
            disabled={busy || !acked}
            onClick={() => void onConfirm()}
          >
            {busy ? L("保存中…", "Saving…") : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface AutoAllowWarningBadgeProps {
  kind: "friend" | "direct" | "group";
  alreadyTightened?: boolean;
  onTighten?: () => Promise<void>;
  onOpenSettings?: () => void;
}

export function AutoAllowWarningBadge({
  kind,
  alreadyTightened = false,
  onTighten,
  onOpenSettings,
}: AutoAllowWarningBadgeProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const hoverTitle =
    kind === "friend"
      ? L(
          "该好友处于自动放行模式，此消息未经逐条确认发出 · 点击查看或一键收紧",
          "Sent automatically without per-message confirmation · click to inspect or tighten",
        )
      : kind === "direct"
        ? L(
            "由对方 @ 自动唤醒或自动放行直接发往本对话，未经确认 · 点击查看或一键收紧",
            "Sent in this chat via auto-allow without confirmation · click to inspect or tighten",
          )
        : L(
            "由外部 @ 自动唤醒或自动放行直接发往群聊，未经确认 · 点击查看或一键收紧",
            "Sent to this group via auto-allow without confirmation · click to inspect or tighten",
          );

  const handleTighten = async () => {
    if (!onTighten || busy) return;
    setBusy(true);
    setErrMsg("");
    try {
      await onTighten();
      setOpen(false);
    } catch (err) {
      setErrMsg(err instanceof Error && err.message.trim() ? err.message.trim() : L("切回失败，请重试", "Failed to update, please retry"));
    } finally {
      setBusy(false);
    }
  };

  const desc = alreadyTightened
    ? kind === "friend"
      ? L("该好友目前已切回「发送前问我」，此标记仅记录这条历史消息的发出方式。", "This friend is now set to \"Ask before sending\". This badge reflects how this past message was sent.")
      : kind === "direct"
        ? L("该对话目前已切回「每次先提示再运行」，此标记仅记录这条历史消息的发出方式。", "This chat is now set to \"Ask before running\". This badge reflects how this past reply was sent.")
        : L("该群目前已切回「每次先提示再运行」，此标记仅记录这条历史消息的发出方式。", "This group is now set to \"Ask before running\". This badge reflects how this past reply was sent.")
    : !onTighten
      ? kind === "friend"
        ? L("此消息在自动放行模式下未经确认发出，可在好友隐私设置中调整外发策略。", "Sent automatically without confirmation. You can adjust this in Friend Privacy settings.")
        : kind === "direct"
          ? L("此回复在自动放行模式下未经确认发出，可在对话设置中调整唤醒策略。", "Sent automatically without confirmation. You can adjust wake policy in chat settings.")
          : L("此群回复在自动放行模式下未经确认发出，可在猫猫群设置中调整唤醒策略。", "Sent automatically without confirmation. You can adjust group wake policy in group settings.")
      : kind === "friend"
        ? L("该好友当前允许本机猫自动外发消息与文件，可能外泄敏感信息。你可以立刻切回「发送前问我」。", "This friend currently allows automatic outbound relays. Switch back to \"Ask before sending\" anytime.")
        : kind === "direct"
          ? L("当前对话允许对方免确认直接唤醒本机猫或代发，可能外泄隐私上下文。你可以立刻切回「每次先提示再运行」。", "This chat currently allows auto-wake or auto-relay. Switch back to \"Ask before running\" anytime.")
          : L("当前猫猫群允许免确认自动唤醒或代发，可能外泄隐私上下文。你可以立刻切回「每次先提示再运行」。", "This group currently allows auto-wake or auto-relay. Switch back to \"Ask before running\" anytime.");

  return (
    <span ref={wrapRef} className="safety-badge-anchor">
      <button
        type="button"
        className="safety-warn-pill"
        title={hoverTitle}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setErrMsg("");
          setOpen((v) => !v);
        }}
      >
        <AlertTriangle size={11} strokeWidth={2.2} aria-hidden="true" />
        <span>{L("自动放行", "Auto-sent")}</span>
      </button>
      {open && (
        <div
          className="safety-badge-pop"
          role="dialog"
          aria-label={L("自动放行风险提示", "Auto-allow warning")}
        >
          <div className="safety-badge-pop-title">
            <AlertTriangle size={13} strokeWidth={2.2} aria-hidden="true" />
            <span>
              {kind === "friend"
                ? L("此消息未经确认自动发出", "Sent automatically without confirmation")
                : kind === "direct"
                  ? L("此对话回复未经确认自动发出", "Chat reply sent automatically")
                  : L("此群回复未经确认自动发出", "Group reply sent automatically")}
            </span>
          </div>
          <p className="safety-badge-pop-desc">{desc}</p>
          {errMsg && <div className="safety-badge-pop-err" role="alert">{errMsg}</div>}
          <div className="safety-badge-pop-foot">
            {onOpenSettings && (
              <button
                type="button"
                className="btn ghost btn-sm"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
              >
                {kind === "direct"
                  ? L("查看对话设置", "Chat Settings")
                  : L("查看群设置", "Group Settings")}
              </button>
            )}
            {!alreadyTightened && onTighten && (
              <button
                type="button"
                className="btn safety-danger-solid btn-sm"
                disabled={busy}
                onClick={() => void handleTighten()}
              >
                {busy
                  ? L("切换中…", "Updating…")
                  : kind === "friend"
                    ? L("切回发送前问我", "Switch to Ask First")
                    : L("切回每次先提示", "Switch to Ask First")}
              </button>
            )}
            {(alreadyTightened || !onTighten) && (
              <button type="button" className="btn btn-sm" onClick={() => setOpen(false)}>
                {L("知道了", "Got it")}
              </button>
            )}
          </div>
        </div>
      )}
    </span>
  );
}
