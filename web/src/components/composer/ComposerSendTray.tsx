import { Clock, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  canRetryRecovery,
  formatDraftSummary,
  getSendingTrayRemainingDelayMs,
  type SendRecoveryKind,
  type SendRecoveryState,
  type TopicDraft,
} from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";

interface ComposerSendTrayProps {
  sending: boolean;
  sendingStartedAt?: number | null;
  pendingDraft: TopicDraft | null;
  recovery: SendRecoveryState | null;
  hasCurrentDraft: boolean;
  hasOnDirectSend?: boolean;
  onRestore: () => void;
  onRetry?: (draft: TopicDraft) => void;
  onCheckUnknown?: () => Promise<boolean>;
  onDismiss: () => void;
}

function SendStatusSummaryButton({
  summary,
  expanded,
  onToggle,
}: {
  summary: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (!summary) return <span className="composer-send-spacer" />;
  return (
    <button
      type="button"
      className="composer-send-summary"
      title={summary}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {summary}
    </button>
  );
}

function SendRecoveryActions({
  canRetry,
  hasCurrentDraft,
  recoveryDraft,
  copyLabel,
  onRetry,
  onRestore,
  onCopy,
  onDismiss,
}: {
  canRetry: boolean;
  hasCurrentDraft: boolean;
  recoveryDraft: TopicDraft;
  copyLabel: "idle" | "ok" | "fallback";
  onRetry?: (draft: TopicDraft) => void;
  onRestore: () => void;
  onCopy: () => void;
  onDismiss: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="composer-send-strip is-actions">
      {canRetry && (
        <button type="button" className="composer-send-act" onClick={() => onRetry?.(recoveryDraft)}>
          {L("重试", "Retry")}
        </button>
      )}
      <button type="button" className="composer-send-act" onClick={onRestore}>
        {hasCurrentDraft ? L("追加上条草稿", "Append previous draft") : L("恢复草稿", "Restore draft")}
      </button>
      {recoveryDraft.text && (
        <button type="button" className="composer-send-act" onClick={onCopy}>
          {copyLabel === "ok"
            ? L("已复制", "Copied")
            : copyLabel === "fallback"
              ? L("请手动复制", "Select to copy")
              : L("复制", "Copy")}
        </button>
      )}
      <button type="button" className="composer-send-act" onClick={onDismiss}>
        {L("关闭", "Close")}
      </button>
    </div>
  );
}

function SendRecoveryPrimaryStrip({
  kind,
  recovery,
  recoverySummary,
  recoveryDraft,
  expanded,
  checkingUnknown,
  onToggleExpand,
  onCheckUnknown,
  onDismiss,
}: {
  kind: SendRecoveryKind | undefined;
  recovery: SendRecoveryState;
  recoverySummary: string;
  recoveryDraft: TopicDraft | undefined;
  expanded: boolean;
  checkingUnknown: boolean;
  onToggleExpand: () => void;
  onCheckUnknown: () => void;
  onDismiss: () => void;
}) {
  const { L } = useI18n();
  if (kind === "saved") {
    return (
      <div className="composer-send-strip">
        <b className="composer-send-label is-warn composer-send-grow" title={recovery.message}>
          {L("消息已保存，成员未接单。无需重发", "Message saved, member didn't accept. No need to resend")}
        </b>
        {!recoveryDraft && (
          <button type="button" className="composer-send-act" onClick={onDismiss}>
            {L("知道了", "Got it")}
          </button>
        )}
      </div>
    );
  }
  if (kind === "unknown") {
    return (
      <div className="composer-send-strip">
        <b className="composer-send-label is-warn">{L("待确认，先别重发", "Unconfirmed — don't resend")}</b>
        <SendStatusSummaryButton summary={recoverySummary} expanded={expanded} onToggle={onToggleExpand} />
        <button
          type="button"
          className="composer-send-act"
          disabled={checkingUnknown}
          onClick={onCheckUnknown}
        >
          {checkingUnknown
            ? L("核对中…", "Checking…")
            : L("核对消息和队列", "Check messages & queue")}
        </button>
      </div>
    );
  }
  if (kind === "notice") {
    return (
      <div className="composer-send-strip">
        <span className="composer-send-summary is-static" title={recovery.message}>
          {recovery.message}
        </span>
        {!recoveryDraft && (
          <button type="button" className="composer-send-close" aria-label={L("关闭", "Dismiss")} onClick={onDismiss}>
            <X size={13} />
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="composer-send-strip">
      <b className="composer-send-label is-bad">{L("发送失败", "Send failed")}</b>
      <SendStatusSummaryButton summary={recoverySummary} expanded={expanded} onToggle={onToggleExpand} />
      {!recoveryDraft && (
        <>
          <span className="composer-send-hint">{L("已恢复草稿", "Draft restored")}</span>
          <button type="button" className="composer-send-close" aria-label={L("关闭", "Dismiss")} onClick={onDismiss}>
            <X size={13} />
          </button>
        </>
      )}
    </div>
  );
}

export function ComposerSendTray({
  sending,
  sendingStartedAt = null,
  pendingDraft,
  recovery,
  hasCurrentDraft,
  hasOnDirectSend = false,
  onRestore,
  onRetry,
  onCheckUnknown,
  onDismiss,
}: ComposerSendTrayProps) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [checkingUnknown, setCheckingUnknown] = useState(false);
  const [checkedUnknown, setCheckedUnknown] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [copyLabel, setCopyLabel] = useState<"idle" | "ok" | "fallback">("idle");
  const [revealedToken, setRevealedToken] = useState<number | null>(null);
  const sendingToken = sending ? (sendingStartedAt ?? -1) : null;

  const recoveryKey = recovery ? `${recovery.kind ?? ""}:${recovery.message}` : "";
  useEffect(() => {
    setExpanded(false);
    setCheckingUnknown(false);
    setCheckedUnknown(false);
    setCheckFailed(false);
    setCopyLabel("idle");
  }, [sending, recoveryKey]);

  useEffect(() => {
    if (sendingToken === null) {
      setRevealedToken(null);
      return;
    }
    const remaining = getSendingTrayRemainingDelayMs({
      sending,
      sendingStartedAt,
      recovery,
    });
    if (remaining <= 0) {
      setRevealedToken(sendingToken);
      return;
    }
    const timer = window.setTimeout(() => setRevealedToken(sendingToken), remaining);
    return () => window.clearTimeout(timer);
  }, [sending, sendingStartedAt, sendingToken, recovery]);

  const showSending =
    sending && (Boolean(recovery) || (sendingToken !== null && revealedToken === sendingToken));
  if (!showSending && !recovery) return null;

  const pendingSummary = showSending ? formatDraftSummary(pendingDraft) : "";
  const recoveryDraft = recovery?.draft;
  const recoverySummary = formatDraftSummary(recovery?.summaryDraft ?? recoveryDraft);
  const kind = recovery?.kind ?? (recovery ? "fail" : undefined);
  const canRetry = Boolean(
    onRetry && canRetryRecovery(recovery, { sending, hasOnDirectSend }),
  );
  const handleCopy = async () => {
    const text = recoveryDraft?.text ?? "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyLabel("ok");
    } catch {
      setCopyLabel("fallback");
      setExpanded(true);
    }
  };
  const handleCheckUnknown = async () => {
    if (checkingUnknown) return;
    if (!onCheckUnknown) {
      setCheckedUnknown(true);
      setCheckFailed(false);
      return;
    }
    setCheckingUnknown(true);
    setCheckFailed(false);
    try {
      const ok = await onCheckUnknown();
      setCheckedUnknown(true);
      setCheckFailed(!ok);
    } catch {
      setCheckedUnknown(true);
      setCheckFailed(true);
    } finally {
      setCheckingUnknown(false);
    }
  };
  const showActions =
    !sending &&
    recovery &&
    recoveryDraft &&
    (kind === "fail" || kind === "saved" || kind === "notice" || (kind === "unknown" && checkedUnknown));
  const showFailureReason = !sending && recovery && kind === "fail" && Boolean(recovery.message);
  const showSavedDetail = !sending && recovery && kind === "saved" && Boolean(recovery.message);

  return (
    <div className="composer-send-tray" role="status" aria-live="polite">
      {showSending && (
        <div className="composer-send-strip">
          <Clock size={14} className="composer-send-ico is-sending" aria-hidden="true" />
          <b className="composer-send-label is-sending">{L("正在发送", "Sending")}</b>
          <SendStatusSummaryButton summary={pendingSummary} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
        </div>
      )}
      {!sending && recovery && (
        <SendRecoveryPrimaryStrip
          kind={kind}
          recovery={recovery}
          recoverySummary={recoverySummary}
          recoveryDraft={recoveryDraft}
          expanded={expanded}
          checkingUnknown={checkingUnknown}
          onToggleExpand={() => setExpanded((v) => !v)}
          onCheckUnknown={() => void handleCheckUnknown()}
          onDismiss={onDismiss}
        />
      )}
      {showFailureReason && (
        <div className="composer-send-detail is-bad">{recovery.message}</div>
      )}
      {showSavedDetail && (
        <div className="composer-send-detail">{recovery.message}</div>
      )}
      {expanded && (pendingSummary || recoverySummary) && (
        <div className="composer-send-detail">{sending ? pendingSummary : recoverySummary}</div>
      )}
      {!sending && recovery && kind === "unknown" && checkedUnknown && (
        <div className={`composer-send-detail${checkFailed ? " is-bad" : ""}`}>
          {checkFailed
            ? L(
                "刷新消息或队列失败，请稍后再试或手动刷新后再决定是否恢复。",
                "Failed to refresh messages or the queue. Try again or refresh before restoring.",
              )
            : L(
                "已刷新最近消息和队列。若仍未看到这条，可能仍在送达，请确认后再决定是否恢复。",
                "Refreshed recent messages and queue. If it isn't visible yet, it may still be arriving. Check before restoring.",
              )}
        </div>
      )}
      {showActions && (
        <SendRecoveryActions
          canRetry={canRetry}
          hasCurrentDraft={hasCurrentDraft}
          recoveryDraft={recoveryDraft}
          copyLabel={copyLabel}
          onRetry={onRetry}
          onRestore={onRestore}
          onCopy={() => void handleCopy()}
          onDismiss={onDismiss}
        />
      )}
    </div>
  );
}
