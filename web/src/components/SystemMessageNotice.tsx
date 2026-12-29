import { AlertCircle, ArrowUpRight, Check, Info, MinusCircle } from "lucide-react";
import { useI18n } from "../lib/i18n";
import {
  isLongSystemMessage,
  parseApprovalReceipt,
  type ApprovalReceiptStatus,
} from "../lib/systemMessage";
import "./SystemMessageNotice.css";

export interface SystemMessageNoticeProps {
  content: string;
  triggerMessageId?: string;
  mobile?: boolean;
  onJumpToMessage?: (targetId: string) => void;
}

function receiptStatusLabel(
  status: ApprovalReceiptStatus,
  L: (zh: string, en: string) => string,
): string {
  switch (status) {
    case "decided":
      return L("已拍板", "Decided");
    case "responded":
      return L("已回复", "Responded");
    case "skipped":
      return L("已跳过", "Skipped");
    case "approved":
      return L("已批准", "Approved");
    case "failed":
      return L("执行失败", "Execution failed");
    case "rejected":
      return L("已拒绝", "Rejected");
    default:
      return L("审批回执", "Approval");
  }
}

export function SystemMessageNotice({
  content,
  triggerMessageId,
  mobile = false,
  onJumpToMessage,
}: SystemMessageNoticeProps) {
  const { L } = useI18n();
  const parsed = parseApprovalReceipt(content);
  const targetId = triggerMessageId?.trim();
  const canJump = Boolean(targetId && onJumpToMessage);
  const jumpButton = canJump ? (
    <button
      type="button"
      className="sys-jump-btn"
      onClick={() => onJumpToMessage!(targetId!)}
    >
      <span>{L("原卡", "Card")}</span>
      <ArrowUpRight size={11} aria-hidden="true" />
    </button>
  ) : null;

  if (parsed) {
    const statusLabel = receiptStatusLabel(parsed.status, L);
    if (parsed.status === "failed") {
      return (
        <div className={`sys-notice is-err${mobile ? " is-mobile" : ""}`} role="status">
          <AlertCircle className="sys-ico is-err" size={13} aria-hidden="true" />
          <div className="sys-notice-body">
            <div className="sys-notice-title">
              <span>{parsed.primary}</span>
              <span className="sys-notice-status"> · {statusLabel}</span>
            </div>
            {parsed.detail && <div className="sys-notice-err">{parsed.detail}</div>}
          </div>
          {jumpButton}
        </div>
      );
    }

    const detailPrefix =
      parsed.detailKind === "note"
        ? L("附言：", "Note: ")
        : parsed.detailKind === "reason"
          ? L("原因：", "Reason: ")
          : "";
    const secondaryText = parsed.detail ? `${detailPrefix}${parsed.detail}` : parsed.context;
    const isMuted = parsed.status === "skipped" || parsed.status === "rejected";
    const isMultiline = parsed.primary.includes("\n") || Boolean(secondaryText?.includes("\n"));

    return (
      <div className={`sys-anchor${mobile ? " is-mobile" : ""}${isMultiline ? " is-multiline" : ""}`}>
        <div className="sys-anchor-inner">
          {isMuted ? (
            <MinusCircle className="sys-ico is-muted" size={12.5} aria-hidden="true" />
          ) : (
            <Check className="sys-ico is-ok" size={12.5} aria-hidden="true" />
          )}
          <span className="sys-anchor-text">
            <span className="sys-anchor-verb">{statusLabel}</span>
            {parsed.primary && (
              <>
                {" "}
                <strong className="sys-anchor-primary">{parsed.primary}</strong>
              </>
            )}
            {secondaryText && <span className="sys-anchor-sub"> · {secondaryText}</span>}
            {jumpButton}
          </span>
        </div>
      </div>
    );
  }

  if (isLongSystemMessage(content)) {
    return (
      <div className={`sys-notice${mobile ? " is-mobile" : ""}`}>
        <Info className="sys-ico is-muted" size={13} aria-hidden="true" />
        <span className="sys-notice-text">{content}</span>
      </div>
    );
  }

  return <div className="sys-short">{content}</div>;
}
