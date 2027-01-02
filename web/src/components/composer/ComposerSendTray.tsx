import { X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  formatDraftSummary,
  type SendRecovery,
  type SendRecoveryKind,
  type TopicDraft,
} from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import "./ComposerSendTray.css";

interface ComposerSendTrayProps {
  recovery: SendRecovery | null;
  hasCurrentDraft: boolean;
  onRestore: () => void;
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

function SendRecoveryPrimaryStrip({
  kind,
  recovery,
  recoverySummary,
  recoveryDraft,
  expanded,
  onToggleExpand,
  onDismiss,
}: {
  kind: SendRecoveryKind;
  recovery: SendRecovery;
  recoverySummary: string;
  recoveryDraft: TopicDraft | undefined;
  expanded: boolean;
  onToggleExpand: () => void;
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
  recovery,
  hasCurrentDraft,
  onRestore,
  onDismiss,
}: ComposerSendTrayProps) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copyLabel, setCopyLabel] = useState<"idle" | "ok" | "fallback">("idle");

  const recoveryKey = recovery ? `${recovery.kind}:${recovery.message}` : "";
  useEffect(() => {
    setExpanded(false);
    setCopyLabel("idle");
  }, [recoveryKey]);

  if (!recovery) return null;

  const recoveryDraft = recovery.draft;
  const recoverySummary = formatDraftSummary(recoveryDraft);
  const showDetail = (recovery.kind === "fail" || recovery.kind === "saved") && Boolean(recovery.message);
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

  return (
    <div className="composer-send-tray" role="status" aria-live="polite">
      <SendRecoveryPrimaryStrip
        kind={recovery.kind}
        recovery={recovery}
        recoverySummary={recoverySummary}
        recoveryDraft={recoveryDraft}
        expanded={expanded}
        onToggleExpand={() => setExpanded((v) => !v)}
        onDismiss={onDismiss}
      />
      {showDetail && (
        <div className={`composer-send-detail${recovery.kind === "fail" ? " is-bad" : ""}`}>
          {recovery.message}
        </div>
      )}
      {expanded && recoverySummary && (
        <div className="composer-send-detail">{recoverySummary}</div>
      )}
      {recoveryDraft && (
        <div className="composer-send-strip is-actions">
          <button type="button" className="composer-send-act" onClick={onRestore}>
            {hasCurrentDraft ? L("追加上条草稿", "Append previous draft") : L("恢复草稿", "Restore draft")}
          </button>
          {recoveryDraft.text && (
            <button type="button" className="composer-send-act" onClick={() => void handleCopy()}>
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
      )}
    </div>
  );
}
