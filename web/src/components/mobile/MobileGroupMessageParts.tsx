import { useRef, type ReactNode } from "react";
import {
  isAutoAuthorizedGroupReply,
  stickersApi,
  type Agent,
  type CatGroupMember,
  type Message,
  type Work,
} from "../../lib/api";
import { isStickerOnlyMessage } from "../../lib/catEmotes";
import {
  formatGroupHumanMentionHandle,
  resolveGroupMemberOwnerTags,
} from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import {
  formatGroupCatByline,
  speakerContent,
  type TimelineSpeaker,
} from "../../lib/messagePresentation";
import { resolveQuoteJumpTargetId } from "../../lib/messageQuote";
import {
  buildMobileQuoteDraft,
  mobileBubbleGroupClass,
  shouldIgnoreBubbleTap,
  type MobileBubbleGroupPosition,
} from "../../lib/mobileTimeline";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { MessageQuoteBar } from "../../ui/MessageQuoteBar";
import type { OpenWork } from "../../ui/MessageWorkCard";
import { AutoAllowWarningBadge } from "../../ui/OutboundSafetyUI";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { MobileMessageAttachments, formatMsgTime } from "./MobileMessageParts";
import { MobileCatMessageFooter, MobileMessageActionPopover } from "./MobileMessagePopover";

export interface MobileGroupMessageProps {
  msg: Message;
  group: TimelineSpeaker;
  groupMembers?: readonly CatGroupMember[];
  orderedMessages?: readonly Message[];
  topicId: string;
  groupWakeTightened?: boolean;
  groupIsDirect?: boolean;
  onTightenGroupPolicy?: () => Promise<void>;
  agents: Agent[];
  worksList?: Work[];
  workPreview: ReactNode;
  openWork: OpenWork;
  copied: boolean;
  groupPosition?: MobileBubbleGroupPosition;
  showSenderHeader?: boolean;
  tightFollow?: boolean;
  isActionOpen?: boolean;
  onToggleAction?: () => void;
  onCloseAction?: () => void;
  onCopyText: (text: string) => void;
  onFillComposer: (text: string) => void;
  onQuoteMessage?: (msg: Message) => void;
  onJumpToMessage?: (targetId: string) => void;
  onOpenFile: (path: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onToast: (msg: string) => void;
}

function MobileGroupCatMessage({
  msg,
  group,
  groupMembers,
  orderedMessages,
  md,
  attachments,
  workPreview,
  copied,
  timeLabel,
  groupWakeTightened,
  groupIsDirect,
  onTightenGroupPolicy,
  onCopyText,
  onQuoteMessage,
  onJumpToMessage,
}: {
  msg: Message;
  group: Exclude<TimelineSpeaker, { kind: "human" }>;
  groupMembers?: readonly CatGroupMember[];
  orderedMessages?: readonly Message[];
  md: ReactNode;
  attachments: ReactNode;
  workPreview: ReactNode;
  copied: boolean;
  timeLabel: string;
  groupWakeTightened?: boolean;
  groupIsDirect?: boolean;
  onTightenGroupPolicy?: () => Promise<void>;
  onCopyText: (text: string) => void;
  onQuoteMessage?: (msg: Message) => void;
  onJumpToMessage?: (targetId: string) => void;
}) {
  const { resolvedLocale } = useI18n();
  const showAutoWarn = group.kind === "cat" && isAutoAuthorizedGroupReply(msg);
  const quoteTargetId = msg.quote
    ? resolveQuoteJumpTargetId(msg.quote, undefined, orderedMessages)
    : null;
  return (
    <article className="m-msg-agent" id={`msg-${msg.id}`}>
      <div className="m-msg-agent-head">
        <div className="m-msg-agent-who">
          <span className="msg-author-group">
            <AgentAvatar
              agent={group.catAgent}
              size={AVATAR_SIZE.compact}
              showHarnessCorner={group.kind === "cat" || group.known}
            />
            <span className="m-msg-agent-name">{group.catName}</span>
          </span>
          {group.kind === "dispatch" && <span className="m-msg-group-owner">{group.label}</span>}
          {group.kind === "cat" && (
            <span className="m-msg-group-owner">{formatGroupCatByline(group, resolvedLocale)}</span>
          )}
        </div>
        {showAutoWarn && (
          <div className="m-msg-agent-acts">
            <AutoAllowWarningBadge
              kind={groupIsDirect ? "direct" : "group"}
              alreadyTightened={groupWakeTightened}
              onTighten={onTightenGroupPolicy}
            />
          </div>
        )}
      </div>
      {msg.quote && (
        <MessageQuoteBar
          variant="message"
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
      {md && <div className="m-msg-body">{md}</div>}
      {attachments}
      <MobileCatMessageFooter
        hasCopyableBody={Boolean(msg.content?.trim())}
        copied={copied}
        onCopy={() => onCopyText(msg.content)}
        onQuote={onQuoteMessage ? () => onQuoteMessage(msg) : undefined}
      />
      {workPreview}
      {timeLabel && <span className="m-swipe-time is-cat-head" aria-hidden="true">{timeLabel}</span>}
    </article>
  );
}

function MobileGroupHumanMessage({
  msg,
  group,
  groupMembers,
  groupIsDirect,
  orderedMessages,
  md,
  attachments,
  hasAttachments,
  workPreview,
  copied,
  timeLabel,
  groupPosition = "single",
  showSenderHeader = true,
  tightFollow = false,
  isActionOpen = false,
  onToggleAction,
  onCloseAction,
  onCopyText,
  onFillComposer,
  onQuoteMessage,
  onJumpToMessage,
  onToast,
}: {
  msg: Message;
  group: Extract<TimelineSpeaker, { kind: "human" }>;
  groupMembers?: readonly CatGroupMember[];
  groupIsDirect?: boolean;
  orderedMessages?: readonly Message[];
  md: ReactNode;
  attachments: ReactNode;
  hasAttachments: boolean;
  workPreview: ReactNode;
  copied: boolean;
  timeLabel: string;
  groupPosition?: MobileBubbleGroupPosition;
  showSenderHeader?: boolean;
  tightFollow?: boolean;
  isActionOpen?: boolean;
  onToggleAction?: () => void;
  onCloseAction?: () => void;
  onCopyText: (text: string) => void;
  onFillComposer: (text: string) => void;
  onQuoteMessage?: (msg: Message) => void;
  onJumpToMessage?: (targetId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const hasCopyableText = Boolean(msg.content?.trim());
  const stickerOnly = isStickerOnlyMessage(msg.content, msg.attachments);
  const firstImageAtt = (msg.attachments ?? []).find((a) => a.isImage && a.url);
  const ownerTag =
    (group.deviceId && groupMembers
      ? resolveGroupMemberOwnerTags(groupMembers).get(group.deviceId)
      : undefined) ?? group.ownerName.trim();
  const mentionHandle = !groupIsDirect ? formatGroupHumanMentionHandle(ownerTag) : "";
  const quoteTargetId = msg.quote
    ? resolveQuoteJumpTargetId(msg.quote, undefined, orderedMessages)
    : null;
  const articleCls = `m-msg-group-human${tightFollow ? " is-tight-follow" : ""}${isActionOpen ? " is-popover-host" : ""}`;
  const bubbleCls = `m-msg-group-bubble is-tappable${stickerOnly ? " is-sticker-only" : ""}${mobileBubbleGroupClass(groupPosition)}${isActionOpen ? " is-action-open" : ""}`;

  return (
    <article className={articleCls} id={`msg-${msg.id}`}>
      {showSenderHeader && (
        <div className="m-peer-head">
          <HumanAvatar name={group.ownerName} avatar={group.ownerAvatar} size={AVATAR_SIZE.compact} title={group.ownerName} />
          <span className="m-msg-agent-name">{group.ownerName}</span>
        </div>
      )}
      {msg.quote && (
        <MessageQuoteBar
          variant="message"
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
      {(md || hasAttachments) && (
        <div className="m-peer-bubble-row">
          <div
            ref={bubbleRef}
            className={bubbleCls}
            onClick={(e) => {
              if (!onToggleAction || shouldIgnoreBubbleTap(e.target)) return;
              e.stopPropagation();
              onToggleAction();
            }}
          >
            {attachments}
            {md && <div className="m-user-md">{md}</div>}
          </div>
          {timeLabel && <span className="m-swipe-time" aria-hidden="true">{timeLabel}</span>}
        </div>
      )}
      {isActionOpen && (
        <MobileMessageActionPopover
          align="peer"
          timeLabel={timeLabel}
          copied={copied}
          canCopy={hasCopyableText}
          anchorRef={bubbleRef}
          onCopy={() => {
            onCopyText(msg.content);
            onCloseAction?.();
          }}
          onMention={
            mentionHandle
              ? () => {
                  onFillComposer(`@${mentionHandle} `);
                  onCloseAction?.();
                  onToast(L(`已 @${mentionHandle}`, `Mentioned @${mentionHandle}`));
                }
              : undefined
          }
          onQuote={
            onQuoteMessage
              ? () => {
                  onQuoteMessage(msg);
                  onCloseAction?.();
                }
              : hasCopyableText
                ? () => {
                    const quote = buildMobileQuoteDraft(group.ownerName, msg.content, resolvedLocale);
                    if (quote) onFillComposer(quote);
                    onCloseAction?.();
                    onToast(L("已引用到输入框", "Quoted into composer"));
                  }
                : undefined
          }
          onSaveSticker={
            firstImageAtt?.url
              ? () => {
                  onCloseAction?.();
                  void stickersApi
                    .saveStickerFromAttachment(firstImageAtt.url!, firstImageAtt.name)
                    .then((res) =>
                      onToast(
                        res.duplicate
                          ? L("该表情已经在收藏里了", "Already in favorites")
                          : L("已添加到收藏表情", "Added to favorite stickers"),
                      ),
                    )
                    .catch((err) =>
                      onToast(err instanceof Error ? err.message : L("收藏失败", "Save failed")),
                    );
                }
              : undefined
          }
        />
      )}
      {workPreview}
    </article>
  );
}

export function MobileGroupMessage(props: MobileGroupMessageProps) {
  const { msg, group, topicId, agents, worksList, workPreview, openWork, onCopyText, onOpenFile, onOpenLightbox } = props;
  const atts = msg.attachments ?? [];
  const isCat = group.kind !== "human";
  const timeLabel = formatMsgTime(msg.createdAt);
  const md = msg.content ? (
    <MarkdownContent
      content={speakerContent(group, msg.content)}
      topicId={topicId}
      agents={agents}
      works={worksList}
      compact={!isCat}
      untrusted={group.kind !== "dispatch"}
      onOpenFile={onOpenFile}
      onOpenWork={openWork}
      onOpenLightbox={onOpenLightbox}
    />
  ) : null;
  const attachments = (
    <MobileMessageAttachments attachments={atts} onOpenLightbox={onOpenLightbox} onOpenFile={onOpenFile} onCopyText={onCopyText} />
  );
  if (isCat) {
    return (
      <MobileGroupCatMessage
        msg={msg}
        group={group}
        groupMembers={props.groupMembers}
        orderedMessages={props.orderedMessages}
        md={md}
        attachments={attachments}
        workPreview={workPreview}
        copied={props.copied}
        timeLabel={timeLabel}
        groupWakeTightened={props.groupWakeTightened}
        groupIsDirect={props.groupIsDirect}
        onTightenGroupPolicy={props.onTightenGroupPolicy}
        onCopyText={onCopyText}
        onQuoteMessage={props.onQuoteMessage}
        onJumpToMessage={props.onJumpToMessage}
      />
    );
  }
  return (
    <MobileGroupHumanMessage
      msg={msg}
      group={group}
      groupMembers={props.groupMembers}
      groupIsDirect={props.groupIsDirect}
      orderedMessages={props.orderedMessages}
      md={md}
      attachments={attachments}
      hasAttachments={atts.length > 0}
      workPreview={workPreview}
      copied={props.copied}
      timeLabel={timeLabel}
      groupPosition={props.groupPosition}
      showSenderHeader={props.showSenderHeader}
      tightFollow={props.tightFollow}
      isActionOpen={props.isActionOpen}
      onToggleAction={props.onToggleAction}
      onCloseAction={props.onCloseAction}
      onCopyText={onCopyText}
      onFillComposer={props.onFillComposer}
      onQuoteMessage={props.onQuoteMessage}
      onJumpToMessage={props.onJumpToMessage}
      onToast={props.onToast}
    />
  );
}
