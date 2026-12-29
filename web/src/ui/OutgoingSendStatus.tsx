import { useEffect, useState } from "react";
import { useI18n } from "../lib/i18n";
import {
  PENDING_SPINNER_DELAY_MS,
  retryOptimisticMessage,
  useOptimisticEntry,
} from "../lib/optimisticMessages";
import { WorkingIndicator } from "./WorkingIndicator";
import "./OutgoingSendStatus.css";

export function OutgoingSendStatus({
  messageId,
  compact = false,
}: {
  messageId: string;
  compact?: boolean;
}) {
  const { L } = useI18n();
  const entry = useOptimisticEntry(messageId);
  const isSending = entry?.status === "sending";
  const startedAt = entry?.startedAt ?? 0;

  const [showSpinner, setShowSpinner] = useState(
    () => Boolean(isSending && Date.now() - startedAt >= PENDING_SPINNER_DELAY_MS),
  );

  useEffect(() => {
    if (!isSending) {
      setShowSpinner(false);
      return;
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= PENDING_SPINNER_DELAY_MS) {
      setShowSpinner(true);
      return;
    }
    setShowSpinner(false);
    const timer = window.setTimeout(() => setShowSpinner(true), PENDING_SPINNER_DELAY_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [isSending, startedAt]);

  if (!entry) return null;

  if (entry.status === "failed") {
    const label = entry.uncertain
      ? L(
          "发送结果未知，请先核对消息；点击核查并在未送达时重发",
          "Delivery uncertain — check messages; click to verify and retry if unsent",
        )
      : entry.error
        ? L(`${entry.error}（点击重发）`, `${entry.error} (click to retry)`)
        : L("发送失败，点击重发", "Failed to send — click to retry");
    return (
      <button
        type="button"
        className={`msg-send-fail-btn${compact ? " is-compact" : ""}`}
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          retryOptimisticMessage(entry.clientId);
        }}
      >
        <span aria-hidden="true">!</span>
      </button>
    );
  }

  if (!showSpinner) return null;

  return (
    <span
      className={`msg-send-pending${compact ? " is-compact" : ""}`}
      role="status"
      aria-label={L("发送中…", "Sending…")}
      title={L("发送中…", "Sending…")}
    >
      <WorkingIndicator size={compact ? 12 : 13} tone="inherit" />
    </span>
  );
}
