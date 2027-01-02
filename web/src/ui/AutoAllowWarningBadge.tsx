import { AlertTriangle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../lib/i18n";
import "./AutoAllowWarningBadge.css";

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
