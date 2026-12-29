import { useRef, useState, type ReactNode } from "react";
import {
  stickersApi,
  type Agent,
  type Attachment,
  type CatGroupMember,
  type Message,
  type Work,
} from "../../lib/api";
import { isStickerOnlyMessage } from "../../lib/catEmotes";
import {
  isHumanDirectAlreadyResent,
  resendHumanDirectMessage,
  resolveHumanDirectOutboundInfo,
  type HumanDirectOutboundInfo,
} from "../../lib/friendDm";
import { formatLocaleTag, useI18n } from "../../lib/i18n";
import { getUserPrimaryCopyMode } from "../../lib/messageCopy";
import { resolveQuoteJumpTargetId } from "../../lib/messageQuote";
import {
  buildMobileQuoteDraft,
  mobileBubbleGroupClass,
  shouldIgnoreBubbleTap,
  type MobileBubbleGroupPosition,
} from "../../lib/mobileTimeline";
import {
  dismissOptimisticMessage,
  isOptimisticMessageId,
  useOptimisticEntry,
} from "../../lib/optimisticMessages";
import { MessageQuoteBar } from "../../ui/MessageQuoteBar";
import type { OpenWork } from "../../ui/MessageWorkCard";
import { OutgoingSendStatus } from "../../ui/OutgoingSendStatus";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { MobileMessageAttachments } from "./MobileMessageAttachments";
import { MobileMessageActionPopover } from "./MobileMessagePopover";

function formatUserMsgTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(formatLocaleTag(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

export interface MobileUserMessageProps {
  msg: Message;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  copied: boolean;
  groupPosition?: MobileBubbleGroupPosition;
  tightFollow?: boolean;
  isActionOpen?: boolean;
  workPreview: ReactNode;
  openWork: OpenWork;
  onToggleAction?: () => void;
  onCloseAction?: () => void;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onCopyText: (text: string) => void;
  onCopyUserMsg: (atts: Attachment[]) => void;
  groupMembers?: readonly CatGroupMember[];
  orderedMessages?: readonly Message[];
  onQuoteMessage?: (msg: Message) => void;
  onJumpToMessage?: (targetId: string) => void;
  onToast?: (msg: string) => void;
}

function useMobileDirectResend(
  msg: Message,
  topicId: string,
  info: HumanDirectOutboundInfo | null,
  alreadyResent: boolean,
  onToast?: (msg: string) => void,
) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState("");
  const isResent = alreadyResent || state === "sent";
  const hasAttachments = (msg.attachments ?? []).some((a) => Boolean(a.id?.trim()));
  const canResend = Boolean(
    info?.offline && !isResent && (info.text || (info.isDirectChat && hasAttachments)),
  );
  const resend = async () => {
    if (!info || state === "sending" || isResent || !canResend) return;
    setState("sending");
    setError("");
    const res = await resendHumanDirectMessage(topicId, msg, info);
    if (res.ok) {
      setState("sent");
    } else {
      setState("idle");
      setError(res.error);
      onToast?.(res.error);
    }
  };
  return { state, error, isResent, canResend, resend };
}

function MobileDirectOfflineBadge({
  errorText,
  directResend,
}: {
  errorText?: string;
  directResend: ReturnType<typeof useMobileDirectResend>;
}) {
  const { L } = useI18n();
  if (!directResend.canResend) return null;
  if (directResend.state === "sending") {
    return (
      <span
        className="msg-send-pending is-compact"
        role="status"
        aria-label={L("重发中…", "Resending…")}
        title={L("重发中…", "Resending…")}
      >
        <WorkingIndicator size={12} tone="inherit" />
      </span>
    );
  }
  const label = errorText
    ? L(`${errorText}（点击重发）`, `${errorText} (tap to resend)`)
    : L("消息未送达，点击重发", "Not delivered — tap to resend");
  return (
    <button
      type="button"
      className="msg-send-fail-btn is-compact"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        void directResend.resend();
      }}
    >
      <span aria-hidden="true">!</span>
    </button>
  );
}

function MobileDirectOfflineNote({
  errorText,
  directResend,
}: {
  errorText?: string;
  directResend: ReturnType<typeof useMobileDirectResend>;
}) {
  const { L } = useI18n();
  return (
    <div className="m-msg-route-note is-user is-friend-failed">
      <span>{errorText || L("未送达 · 对方当前离线", "Not delivered · Friend offline")}</span>
      {directResend.isResent ? (
        <span className="m-direct-resent">{L("已重发", "Resent")}</span>
      ) : directResend.canResend ? (
        <button
          type="button"
          className="m-direct-resend-btn"
          disabled={directResend.state === "sending"}
          onClick={(e) => {
            e.stopPropagation();
            void directResend.resend();
          }}
        >
          {directResend.state === "sending" ? L("重发中…", "Resending…") : L("重发", "Resend")}
        </button>
      ) : null}
      {directResend.error && <span className="m-direct-err">{directResend.error}</span>}
    </div>
  );
}

export function MobileUserMessage({
  msg,
  topicId,
  agents,
  worksList,
  copied,
  groupPosition = "single",
  tightFollow = false,
  isActionOpen = false,
  workPreview,
  openWork,
  onToggleAction,
  onCloseAction,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
  onCopyText,
  onCopyUserMsg,
  groupMembers,
  orderedMessages,
  onQuoteMessage,
  onJumpToMessage,
  onToast,
}: MobileUserMessageProps) {
  const { L, resolvedLocale } = useI18n();
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const atts: Attachment[] = msg.attachments ?? [];
  const canCopyUserMessage = getUserPrimaryCopyMode(msg.content, atts) !== "none";
  const hasText = Boolean(msg.content?.trim());
  const stickerOnly = isStickerOnlyMessage(msg.content, atts);
  const firstImageAtt = atts.find((a) => a.isImage && a.url);
  const optimistic = isOptimisticMessageId(msg.id);
  const optEntry = useOptimisticEntry(msg.id);
  const isOptSending = optimistic && optEntry?.status !== "failed";
  const isOptFailed = optimistic && optEntry?.status === "failed";
  const directInfo = !optimistic ? resolveHumanDirectOutboundInfo(msg) : null;
  const directAlreadyResent = Boolean(
    directInfo?.offline && orderedMessages && isHumanDirectAlreadyResent(orderedMessages, msg.id, directInfo),
  );
  const directResend = useMobileDirectResend(msg, topicId, directInfo, directAlreadyResent, onToast);
  const timeLabel = formatUserMsgTime(msg.createdAt);
  const rowCls = `m-msg-row${tightFollow ? " is-tight-follow" : ""}${isActionOpen ? " is-popover-host" : ""}`;
  const bubbleCls = `m-msg-user${isOptSending ? "" : " is-tappable"}${stickerOnly ? " is-sticker-only" : ""}${directInfo?.offline ? " is-friend-failed" : ""}${mobileBubbleGroupClass(groupPosition)}${isActionOpen ? " is-action-open" : ""}`;
  const quoteTargetId = msg.quote
    ? resolveQuoteJumpTargetId(msg.quote, undefined, orderedMessages)
    : null;

  return (
    <div className={rowCls} id={`msg-${msg.id}`}>
      <div className="m-msg-user-wrap">
        {msg.quote && (
          <MessageQuoteBar
            variant="message"
            align="right"
            compact
            quote={msg.quote}
            groupMembers={groupMembers}
            onJump={
              quoteTargetId && onJumpToMessage
                ? () => onJumpToMessage(quoteTargetId)
                : undefined
            }
          />
        )}
        <div className="m-msg-user-line">
          {optimistic ? (
            <OutgoingSendStatus messageId={msg.id} compact />
          ) : directInfo?.offline ? (
            <MobileDirectOfflineBadge errorText={msg.errorText} directResend={directResend} />
          ) : null}
          <div
            ref={bubbleRef}
            className={bubbleCls}
            onClick={(e) => {
              if (isOptSending || !onToggleAction || shouldIgnoreBubbleTap(e.target)) return;
              e.stopPropagation();
              onToggleAction();
            }}
          >
            <MobileMessageAttachments
              attachments={atts}
              onOpenLightbox={onOpenLightbox}
              onOpenFile={onOpenFile}
              onCopyText={onCopyText}
            />
            {msg.content && (
              <div className="m-user-md">
                <MarkdownContent
                  content={msg.content} topicId={topicId} agents={agents} works={worksList}
                  compact onOpenFile={onOpenFile} onOpenWork={openWork} onOpenLightbox={onOpenLightbox}
                />
              </div>
            )}
          </div>
        </div>
        {workPreview}
        {directInfo?.offline ? (
          <MobileDirectOfflineNote errorText={msg.errorText} directResend={directResend} />
        ) : !optimistic && msg.errorText ? (
          <div className="m-msg-route-note is-user is-friend-failed">{msg.errorText}</div>
        ) : (
          msg.routingNote && <div className="m-msg-route-note is-user">{msg.routingNote}</div>
        )}
      </div>
      {timeLabel && (
        <span className="m-swipe-time" aria-hidden="true">
          {timeLabel}
        </span>
      )}
      {isActionOpen && !isOptSending && (
        <MobileMessageActionPopover
          align="self"
          timeLabel={timeLabel}
          copied={copied}
          canCopy={canCopyUserMessage}
          anchorRef={bubbleRef}
          onCopy={() => {
            onCopyUserMsg(atts);
            onCloseAction?.();
          }}
          onEdit={
            hasText
              ? () => {
                  onFillComposer(msg.content);
                  if (isOptFailed) dismissOptimisticMessage(msg.id);
                  onCloseAction?.();
                  onToast?.(L("已装入输入框", "Loaded into composer"));
                }
              : undefined
          }
          onQuote={
            optimistic
              ? undefined
              : onQuoteMessage
                ? () => {
                    onQuoteMessage(msg);
                    onCloseAction?.();
                  }
                : hasText
                  ? () => {
                      const quote = buildMobileQuoteDraft(L("我", "Me"), msg.content, resolvedLocale);
                      if (quote) onFillComposer(quote);
                      onCloseAction?.();
                      onToast?.(L("已引用到输入框", "Quoted into composer"));
                    }
                  : undefined
          }
          onSaveSticker={
            !optimistic && firstImageAtt?.url
              ? () => {
                  onCloseAction?.();
                  void stickersApi
                    .saveStickerFromAttachment(firstImageAtt.url!, firstImageAtt.name)
                    .then((res) =>
                      onToast?.(
                        res.duplicate
                          ? L("该表情已经在收藏里了", "Already in favorites")
                          : L("已添加到收藏表情", "Added to favorite stickers"),
                      ),
                    )
                    .catch((err) =>
                      onToast?.(err instanceof Error ? err.message : L("收藏失败", "Save failed")),
                    );
                }
              : undefined
          }
          onDelete={
            isOptFailed
              ? () => {
                  dismissOptimisticMessage(msg.id);
                  onCloseAction?.();
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
