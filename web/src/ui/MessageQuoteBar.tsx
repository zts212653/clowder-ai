import { CornerUpLeft, FileText, Image as ImageIcon, Smile, X } from "lucide-react";
import type { CatGroupMember, MessageQuote } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { resolveQuoteDisplay } from "../lib/messageQuote";
import "./MessageQuoteBar.css";

interface MessageQuoteBarProps {
  variant: "composer" | "message";
  quote: MessageQuote;
  groupMembers?: readonly CatGroupMember[];
  align?: "left" | "right";
  compact?: boolean;
  onJump?: () => void;
  onClear?: () => void;
}

function QuoteAttIcon({ attKind }: { attKind: MessageQuote["attKind"] }) {
  if (attKind === "image") return <ImageIcon size={11.5} className="msg-quote-att-ico" aria-hidden="true" />;
  if (attKind === "sticker") return <Smile size={11.5} className="msg-quote-att-ico" aria-hidden="true" />;
  if (attKind === "file") return <FileText size={11.5} className="msg-quote-att-ico" aria-hidden="true" />;
  return null;
}

export function MessageQuoteBar({
  variant,
  quote,
  groupMembers,
  align = "left",
  compact = false,
  onJump,
  onClear,
}: MessageQuoteBarProps) {
  const { L, resolvedLocale } = useI18n();
  const { senderLabel, previewText, attKind } = resolveQuoteDisplay(
    quote,
    groupMembers,
    resolvedLocale,
  );
  const colon = L("：", ": ");

  if (variant === "composer") {
    return (
      <div className={`composer-quote-bar${compact ? " is-compact" : ""}`} role="status">
        <CornerUpLeft size={12.5} className="composer-quote-ico" aria-hidden="true" />
        <span className="composer-quote-body" title={`${senderLabel}${colon}${previewText}`}>
          <span className="composer-quote-prefix">{L("引用", "Replying to")}</span>
          <span className="composer-quote-sender">{senderLabel}</span>
          <QuoteAttIcon attKind={attKind} />
          <span className="composer-quote-snippet">{previewText}</span>
        </span>
        {onClear && (
          <button
            type="button"
            className="composer-quote-clear"
            title={L("取消引用 (Esc)", "Cancel quote (Esc)")}
            aria-label={L("取消引用", "Cancel quote")}
            onClick={onClear}
          >
            <X size={12.5} />
          </button>
        )}
      </div>
    );
  }

  const cls = [
    "msg-quote-ref",
    align === "right" ? "is-right" : "",
    compact ? "is-compact" : "",
    onJump ? "is-jumpable" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const inner = (
    <>
      <CornerUpLeft size={11.5} className="msg-quote-ico" aria-hidden="true" />
      <span className="msg-quote-sender">{senderLabel}</span>
      <QuoteAttIcon attKind={attKind} />
      <span className="msg-quote-snippet">{previewText}</span>
    </>
  );

  if (onJump) {
    return (
      <button
        type="button"
        className={cls}
        title={L(`点击定位原消息：${senderLabel}${colon}${previewText}`, `Jump to quoted message: ${senderLabel}${colon}${previewText}`)}
        onClick={(e) => {
          e.stopPropagation();
          onJump();
        }}
      >
        {inner}
      </button>
    );
  }

  return (
    <div className={cls} title={`${senderLabel}${colon}${previewText}`}>
      {inner}
    </div>
  );
}
