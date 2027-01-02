import {
  ArrowUpRight,
  Check,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  GitBranch,
  ExternalLink,
  LogIn,
  Reply,
  X,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  STATUS_META,
  type Agent,
  type Attachment,
  type CatGroupMember,
  type Message,
  type Topic,
  type Work,
} from "../lib/api";
import { extractAccountVerifyUrl, harnessAuthReason } from "../lib/authError";
import { getHarnessInfo } from "../ui/AgentAvatar";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { isStickerOnlyMessage } from "../lib/catEmotes";
import {
  resendHumanDirectMessage,
  resolveHumanDirectOutboundInfo,
  type HumanDirectOutboundInfo,
} from "../lib/friendDm";
import { tr, useI18n } from "../lib/i18n";
import { extractStandaloneLocalFileRefs } from "../lib/localFileBlocks";
import { getUserPrimaryCopyMode } from "../lib/messageCopy";
import { resolveQuoteJumpTargetId } from "../lib/messageQuote";
import { formatMessageFullTime, formatMessageTime } from "../lib/messageTime";
import { MessageTime } from "../ui/MessageTime";
import {
  dismissOptimisticMessage,
  isOptimisticMessageId,
  useOptimisticEntry,
} from "../lib/optimisticMessages";
import { useUserProfile } from "../lib/uiStyle";
import { AVATAR_SIZE } from "../ui/AgentAvatar";
import { HumanAvatar } from "../ui/HumanAvatar";
import { MessageQuoteBar } from "../ui/MessageQuoteBar";
import { OutgoingSendStatus } from "../ui/OutgoingSendStatus";
import { MarkdownContent } from "./markdown/MarkdownContent";
import type { OpenWork } from "../ui/MessageWorkCard";
import { RefreshSpinner, WorkingIndicator } from "../ui/WorkingIndicator";
import { formatAttSize, MessageAttachmentsStrip } from "./MessageAttachmentsStrip";

export { formatAttSize, MessageAttachmentsStrip };

export {
  formatMessageFullTime as formatFullTime,
  formatMessageTime as formatTime,
};

export interface SpeakerMentionState {
  /** `@` handle to insert on click; empty renders plain. */
  handle: string;
  /** Why this speaker cannot be mentioned; empty when there is nothing to explain. */
  blocked: string;
}

/** A speaker's avatar or name; clicking it @mentions them. */
export function SpeakerMention({
  part,
  mention,
  onMention,
  children,
}: {
  part: "avatar" | "name";
  mention: SpeakerMentionState;
  onMention: (handle: string) => void;
  children: ReactNode;
}) {
  const { L } = useI18n();
  const isName = part === "name";
  if (!mention.handle) {
    if (!isName && !mention.blocked) return children;
    return (
      <span
        className={isName ? "msg-sender" : "msg-speaker-avatar"}
        title={mention.blocked || undefined}
        data-tooltip-on-press={mention.blocked ? "" : undefined}
      >
        {children}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={isName ? "msg-sender msg-sender-btn" : "msg-speaker-avatar msg-peer-mention-btn"}
      title={L(`点击 @${mention.handle}`, `Click to @${mention.handle}`)}
      onClick={() => onMention(mention.handle)}
    >
      {children}
    </button>
  );
}

export { MessageTime };

export function summarizeDMPreview(text: string): string {
  const first = text.replace(/\s+/g, " ").trim();
  if (first.length <= 36) return first;
  return `${first.slice(0, 36)}…`;
}

export function summarizeReplySnippet(m: Message): string {
  const compact = m.content.replace(/\s+/g, " ").trim();
  if (compact) {
    if (compact.length <= 44) return compact;
    return `${compact.slice(0, 44)}…`;
  }
  const atts = m.attachments ?? [];
  if (atts.length > 0) {
    const names = atts.map((a) => a.name).join(tr("、", ", "));
    const label = tr(`[附件: ${names}]`, `[Attachments: ${names}]`);
    return label.length <= 44 ? label : `${label.slice(0, 44)}…`;
  }
  return "";
}

export function resolveReplyRefInfo(
  m: Message,
  triggerMsg: Message | undefined,
  directlyFollowsTrigger: boolean,
  agentMap: Map<string, Agent>,
  L: (zh: string, en: string) => string,
): { showReplyRef: boolean; replyRefLabel: string } {
  const isSelfContinuation = Boolean(
    triggerMsg &&
      triggerMsg.senderType === "agent" &&
      m.agentId &&
      triggerMsg.agentId === m.agentId,
  );
  const showReplyRef = Boolean(
    triggerMsg &&
      !directlyFollowsTrigger &&
      triggerMsg.channel !== "dm" &&
      (triggerMsg.senderType === "user" ||
        triggerMsg.senderType === "agent" ||
        triggerMsg.senderType === "event" ||
        triggerMsg.senderType === "schedule") &&
      (isSelfContinuation ||
        triggerMsg.content.trim().length > 0 ||
        (triggerMsg.attachments?.length ?? 0) > 0),
  );
  if (!showReplyRef || !triggerMsg) {
    return { showReplyRef: false, replyRefLabel: "" };
  }
  const replyRefPrefix =
    triggerMsg.senderType === "agent"
      ? isSelfContinuation
        ? L("接续前段", "Continuing")
        : L(
            `回复 ${
              (triggerMsg.agentId ? agentMap.get(triggerMsg.agentId)?.displayName : undefined) ??
              triggerMsg.senderName ??
              triggerMsg.agentId ??
              "成员"
            }`,
            `Replying to ${
              (triggerMsg.agentId ? agentMap.get(triggerMsg.agentId)?.displayName : undefined) ??
              triggerMsg.senderName ??
              triggerMsg.agentId ??
              "Member"
            }`,
          )
      : triggerMsg.senderType === "event"
        ? L(
            `响应 ${
              triggerMsg.eventMeta?.sourceName ||
              triggerMsg.eventMeta?.sourceId ||
              triggerMsg.senderName ||
              "外部事件"
            }`,
            `Responding to ${
              triggerMsg.eventMeta?.sourceName ||
              triggerMsg.eventMeta?.sourceId ||
              triggerMsg.senderName ||
              "External Event"
            }`,
          )
        : triggerMsg.senderType === "schedule"
          ? L(
              `执行 ${triggerMsg.scheduleMeta?.scheduleName || triggerMsg.senderName || "定时任务"}`,
              `Running ${triggerMsg.scheduleMeta?.scheduleName || triggerMsg.senderName || "Schedule"}`,
            )
          : L("回复", "Replying to");
  const replyRefSnippet = summarizeReplySnippet(triggerMsg);
  const replyRefLabel = replyRefSnippet
    ? L(`${replyRefPrefix}「${replyRefSnippet}」`, `${replyRefPrefix} "${replyRefSnippet}"`)
    : isSelfContinuation
      ? L(`接续 ${formatMessageTime(triggerMsg.createdAt)} 的执行`, `Continuing run from ${formatMessageTime(triggerMsg.createdAt)}`)
      : replyRefPrefix;
  return { showReplyRef: true, replyRefLabel };
}

export function SpawnedTopicLinks({
  topics,
  isUser = false,
  onSelectTopic,
}: {
  topics?: Topic[];
  isUser?: boolean;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  if (!topics || topics.length === 0) return null;
  return (
    <div className={isUser ? "msg-spawned-links is-user" : "msg-spawned-links"}>
      {topics.map((st) => {
        const meta = STATUS_META[st.status] ?? STATUS_META.idle;
        return (
          <button
            key={st.id}
            type="button"
            className="msg-spawned-link"
            title={L(`进入子话题「${st.title}」`, `Open subtopic "${st.title}"`)}
            onClick={() => onSelectTopic?.(st.id)}
          >
            <CornerDownRight size={11.5} className="msg-spawned-ico" />
            {st.status === "working" ? (
              <WorkingIndicator dotSlot size={11} />
            ) : (
              <span className="dot" style={{ background: meta.color }} />
            )}
            <span className="msg-spawned-title">{st.title}</span>
          </button>
        );
      })}
    </div>
  );
}

export function MessageQuoteAndSpawnButtons({
  m,
  onQuoteMessage,
  onSpawnFromMessage,
}: {
  m: Message;
  onQuoteMessage?: (message: Message) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {onQuoteMessage && (
        <button
          type="button"
          className="icon-btn is-sm msg-icon-btn"
          title={L("引用这条消息", "Quote this message")}
          aria-label={L("引用这条消息", "Quote this message")}
          onClick={() => onQuoteMessage(m)}
        >
          <Reply size={13} />
        </button>
      )}
      {onSpawnFromMessage && (
        <button
          type="button"
          className="icon-btn is-sm msg-icon-btn"
          title={L("从此消息开子话题", "Spawn subtopic from this message")}
          aria-label={L("从此消息开子话题", "Spawn subtopic from this message")}
          onClick={() => onSpawnFromMessage(m)}
        >
          <GitBranch size={13} />
        </button>
      )}
    </>
  );
}

function UserMessageEar({
  m,
  copyMode,
  hasAttachments,
  isCopied,
  primaryCopyTitle,
  onCopyContent,
  onCopyUserMessage,
  onReuseUserMessage,
  onQuoteMessage,
  onSpawnFromMessage,
  onDismissFailed,
}: {
  m: Message;
  copyMode: ReturnType<typeof getUserPrimaryCopyMode>;
  hasAttachments: boolean;
  isCopied: boolean;
  primaryCopyTitle: string;
  onCopyContent: (msgId: string, text: string) => void;
  onCopyUserMessage?: (message: Message) => void;
  onReuseUserMessage?: (message: Message) => void;
  onQuoteMessage?: (message: Message) => void;
  onSpawnFromMessage?: (message: Message) => void;
  onDismissFailed?: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const hasTime = Boolean(formatMessageTime(m.createdAt, new Date(), resolvedLocale));
  const hasActions =
    copyMode !== "none" ||
    Boolean(onQuoteMessage) ||
    (hasAttachments && Boolean(onReuseUserMessage)) ||
    Boolean(onSpawnFromMessage) ||
    Boolean(onDismissFailed);
  if (!hasTime && !hasActions) return null;

  return (
    <div className={`msg-user-ear${isCopied ? " is-copied" : ""}`}>
      <MessageTime iso={m.createdAt} className="msg-user-time" />
      {hasActions && (
        <div className="msg-user-actions">
          <MessageQuoteAndSpawnButtons
            m={m}
            onQuoteMessage={onQuoteMessage}
            onSpawnFromMessage={onSpawnFromMessage}
          />
          {hasAttachments && onReuseUserMessage && (
            <button
              type="button"
              className="icon-btn is-sm msg-icon-btn"
              title={L("带附件装入输入框", "Load message & attachments into composer")}
              aria-label={L("带附件装入输入框", "Load message & attachments into composer")}
              onClick={() => onReuseUserMessage(m)}
            >
              <CornerUpLeft size={13} />
            </button>
          )}
          {copyMode !== "none" && (
            <button
              type="button"
              className={`icon-btn is-sm msg-icon-btn${isCopied ? " is-copied" : ""}`}
              title={isCopied ? L("已复制", "Copied") : primaryCopyTitle}
              aria-label={isCopied ? L("已复制", "Copied") : primaryCopyTitle}
              onClick={() => {
                if (onCopyUserMessage) {
                  onCopyUserMessage(m);
                } else {
                  onCopyContent(m.id, m.content);
                }
              }}
            >
              {isCopied ? <Check size={13} /> : <Copy size={13} />}
            </button>
          )}
          {onDismissFailed && (
            <button
              type="button"
              className="icon-btn is-sm msg-icon-btn"
              title={L("移除未发消息", "Remove unsent message")}
              aria-label={L("移除未发消息", "Remove unsent message")}
              onClick={onDismissFailed}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function HumanDirectOutboundNote({
  m,
  topicId,
  info,
  alreadyResent,
}: {
  m: Message;
  topicId: string;
  info: HumanDirectOutboundInfo;
  alreadyResent: boolean;
}) {
  const { L } = useI18n();
  const [resendState, setResendState] = useState<"idle" | "sending" | "sent">("idle");
  const [resendError, setResendError] = useState("");
  const isResent = alreadyResent || resendState === "sent";

  const attachmentIds = (m.attachments ?? [])
    .map((a) => a.id?.trim() ?? "")
    .filter((id) => id.length > 0);
  const canResend = Boolean(info.text || (info.isDirectChat && attachmentIds.length > 0));

  const handleResend = async () => {
    if (resendState === "sending" || isResent || !canResend) return;
    setResendState("sending");
    setResendError("");
    const res = await resendHumanDirectMessage(topicId, m, info);
    if (res.ok) {
      setResendState("sent");
    } else {
      setResendState("idle");
      setResendError(res.error);
    }
  };

  if (info.offline) {
    return (
      <div className="msg-user-note is-friend-failed">
        <span>{m.errorText || L("未送达 · 对方当前离线", "Not delivered · Friend offline")}</span>
        {isResent ? (
          <span className="msg-direct-resent">{L("已重发", "Resent")}</span>
        ) : canResend ? (
          <button
            type="button"
            className="msg-direct-act is-primary"
            disabled={resendState === "sending"}
            onClick={() => void handleResend()}
          >
            <RefreshSpinner active={resendState === "sending"} size={11} />
            <span>{resendState === "sending" ? L("重发中…", "Resending…") : L("重发", "Resend")}</span>
          </button>
        ) : null}
        {resendError && <span className="msg-direct-err">{resendError}</span>}
      </div>
    );
  }

  const targetSummary =
    info.peerTitle ||
    (info.targetCat ? `${info.friendName} · ${info.targetCat}` : info.friendName);

  return (
    <div className="msg-user-note is-friend-direct">
      <ArrowUpRight size={11.5} className="msg-direct-ico" />
      <span>
        {L("直传给", "Direct to")} {targetSummary}
      </span>
    </div>
  );
}

export interface UserMessageRowProps {
  m: Message;
  topicId: string;
  agents: Agent[];
  works?: readonly Work[];
  groupMembers?: readonly CatGroupMember[];
  messageById?: ReadonlyMap<string, Message>;
  orderedMessages?: readonly Message[];
  humanDirectAlreadyResent?: boolean;
  isHighlighted: boolean;
  isCopied: boolean;
  onOpenFile: (fileRef: string) => void;
  onOpenWork: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onCopyContent: (msgId: string, text: string) => void;
  onCopyUserMessage?: (message: Message) => void;
  onReuseUserMessage?: (message: Message) => void;
  onQuoteMessage?: (message: Message) => void;
  onJumpToMessage?: (targetId: string) => void;
  spawnedTopics?: Topic[];
  onSpawnFromMessage?: (message: Message) => void;
  onSelectTopic?: (topicId: string) => void;
}

export function UserMessageRow(props: UserMessageRowProps) {
  const { m, topicId, agents, works, isHighlighted, isCopied } = props;
  const { L } = useI18n();
  const { userProfile } = useUserProfile();
  const atts: Attachment[] = m.attachments ?? [];
  const copyMode = getUserPrimaryCopyMode(m.content, atts);
  const primaryCopyTitle =
    copyMode === "single-image"
      ? L("复制图片", "Copy image")
      : copyMode === "composite"
        ? L("复制消息（含附件）", "Copy message & attachments")
        : L("复制消息", "Copy message");
  const directInfo = resolveHumanDirectOutboundInfo(m);
  const allowLocalBlocks = !props.groupMembers && !directInfo;
  const { remainingContent, localFiles } = allowLocalBlocks
    ? extractStandaloneLocalFileRefs(m.content)
    : { remainingContent: m.content, localFiles: [] };
  const hasVisualAttachments = atts.length > 0 || localFiles.length > 0;
  const hasTextBody = remainingContent.trim().length > 0;
  const stickerOnly = isStickerOnlyMessage(m.content, atts);
  const bubbleClass = [
    "msg-user",
    stickerOnly ? "is-sticker-only" : "",
    directInfo ? (directInfo.offline ? "is-friend-failed" : "is-friend-direct") : "",
  ]
    .filter(Boolean)
    .join(" ");

  const selfName = userProfile.name.trim() || (m.senderName ?? "").trim() || L("我", "Me");
  const optimistic = isOptimisticMessageId(m.id);
  const optEntry = useOptimisticEntry(m.id);
  const isOptSending = optimistic && optEntry?.status !== "failed";
  const isOptFailed = optimistic && optEntry?.status === "failed";
  const quoteTargetId = m.quote
    ? resolveQuoteJumpTargetId(m.quote, props.messageById, props.orderedMessages)
    : null;

  return (
    <div
      className={`msg-block${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <div className="msg-user-row">
        {!isOptSending && (
          <UserMessageEar
            m={m}
            copyMode={copyMode}
            hasAttachments={!optimistic && hasVisualAttachments}
            isCopied={isCopied}
            primaryCopyTitle={primaryCopyTitle}
            onCopyContent={props.onCopyContent}
            onCopyUserMessage={props.onCopyUserMessage}
            onReuseUserMessage={optimistic ? undefined : props.onReuseUserMessage}
            onQuoteMessage={optimistic ? undefined : props.onQuoteMessage}
            onSpawnFromMessage={optimistic ? undefined : props.onSpawnFromMessage}
            onDismissFailed={isOptFailed ? () => dismissOptimisticMessage(m.id) : undefined}
          />
        )}
        <div className="msg-user-main">
          <div className="msg-user-col">
            {m.quote && (
              <MessageQuoteBar
                variant="message"
                align="right"
                quote={m.quote}
                groupMembers={props.groupMembers}
                onJump={
                  quoteTargetId && props.onJumpToMessage
                    ? () => props.onJumpToMessage?.(quoteTargetId)
                    : undefined
                }
              />
            )}
            {hasTextBody ? (
              <>
                <div className="msg-user-bubble-line">
                  {optimistic && <OutgoingSendStatus messageId={m.id} />}
                  <div className={bubbleClass}>
                    <MarkdownContent
                      content={remainingContent}
                      topicId={topicId}
                      agents={agents}
                      works={works}
                      compact
                      onOpenFile={props.onOpenFile}
                      onOpenWork={props.onOpenWork}
                      onOpenLightbox={props.onOpenLightbox}
                    />
                  </div>
                </div>
                {hasVisualAttachments && (
                  <MessageAttachmentsStrip
                    attachments={atts}
                    localFiles={localFiles}
                    topicId={topicId}
                    align="right"
                    className="msg-user-atts"
                    onOpenFile={props.onOpenFile}
                    onOpenLightbox={props.onOpenLightbox}
                  />
                )}
              </>
            ) : (
              hasVisualAttachments && (
                <div className="msg-user-bubble-line">
                  {optimistic && <OutgoingSendStatus messageId={m.id} />}
                  <MessageAttachmentsStrip
                    attachments={atts}
                    localFiles={localFiles}
                    topicId={topicId}
                    align="right"
                    className="msg-user-atts is-standalone"
                    onOpenFile={props.onOpenFile}
                    onOpenLightbox={props.onOpenLightbox}
                  />
                </div>
              )
            )}
          </div>
          <HumanAvatar
            name={selfName}
            avatar={userProfile.avatar}
            size={AVATAR_SIZE.message}
            className="msg-user-avatar"
            title={selfName}
          />
        </div>
      </div>
      {directInfo ? (
        <HumanDirectOutboundNote
          m={m}
          topicId={topicId}
          info={directInfo}
          alreadyResent={Boolean(props.humanDirectAlreadyResent)}
        />
      ) : (
        m.routingNote && <div className="msg-user-note">{m.routingNote}</div>
      )}
      <SpawnedTopicLinks topics={props.spawnedTopics} isUser onSelectTopic={props.onSelectTopic} />
    </div>
  );
}

export function backupRoutePrefix(m: Message, ag?: Agent) {
  const actual = m.usage?.adapter?.trim();
  return ag && actual && actual !== ag.adapter
    ? tr("备选路由", "Backup route") + " · " + getHarnessInfo(actual).label + " · "
    : "";
}

export function AgentErrorBanner({
  m,
  isAuthError,
  ag,
  topicId,
  canRequestLogin,
  onRequestHarnessLogin,
}: {
  m: Message;
  isAuthError: boolean;
  ag?: Agent;
  topicId: string;
  canRequestLogin: boolean;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
}) {
  const { L } = useI18n();
  const errorText = m.errorText || "";
  const actualAdapter = (m.usage?.adapter || ag?.adapter || "").trim();
  const label = getHarnessInfo(actualAdapter).label;
  const configure = actualAdapter === "deepseek";
  const switchFailed = errorText.includes("model switch failed");
  const verifyUrl = !switchFailed && isAuthError ? extractAccountVerifyUrl(errorText) : "";
  return (
    <div className="msg-error">
      <span className="msg-error-text">
        {backupRoutePrefix(m, ag)}
        {switchFailed ? L("切换模型失败，本轮未发送", "Model switch failed. Message not sent.") + " · " : ""}
        {errorText}
      </span>
      {verifyUrl && (
        <a className="msg-error-login-btn" href={verifyUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={12} />
          {L("验证账号", "Verify account")}
        </a>
      )}
      {canRequestLogin && onRequestHarnessLogin && ag && !switchFailed && isAuthError && (
        <button
          type="button"
          className="msg-error-login-btn"
          onClick={() =>
            onRequestHarnessLogin({
              adapter: actualAdapter,
              topicId,
              agentId: ag.id,
              agentName: ag.displayName,
              reason: harnessAuthReason(actualAdapter, ag.displayName, errorText, L),
            })
          }
        >
          <LogIn size={12} />
          <span>
            {L(
              `${configure ? "去配置" : "去登录"} ${label}`,
              `${configure ? "Configure" : "Sign in to"} ${label}`,
            )}
          </span>
        </button>
      )}
    </div>
  );
}
