import { Check, Copy } from "lucide-react";
import type { ReactNode } from "react";
import {
  isAutoAuthorizedGroupReply,
  type Message,
  type Topic,
} from "../lib/api";
import {
  formatGroupHumanMentionHandle,
  resolveGroupMemberOwnerTags,
} from "../lib/groupMentions";
import { useI18n } from "../lib/i18n";
import { isSettled } from "../lib/messageFold";
import {
  formatGroupCatByline,
  speakerContent,
  type TimelineSpeaker,
} from "../lib/messagePresentation";
import { resolveQuoteJumpTargetId } from "../lib/messageQuote";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { HumanAvatar } from "../ui/HumanAvatar";
import { MessageQuoteBar } from "../ui/MessageQuoteBar";
import { AutoAllowWarningBadge } from "../ui/OutboundSafetyUI";
import type { TimelineActions, TimelineEnv } from "./ChatTimelineContext";
import {
  formatTime,
  MessageAttachmentsStrip,
  MessageTime,
  MessageQuoteAndSpawnButtons,
  SpawnedTopicLinks,
} from "./ChatTimelineRowParts";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { MarkdownContent } from "./markdown/MarkdownContent";

export function MessageCopyAndSpawnButtons({
  m,
  isCopied,
  copyLabel,
  onCopyContent,
  onQuoteMessage,
  onSpawnFromMessage,
}: {
  m: Message;
  isCopied: boolean;
  copyLabel: string;
  onCopyContent: (msgId: string, text: string) => void;
  onQuoteMessage?: (message: Message) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const copyTitle = isCopied ? L("已复制", "Copied") : copyLabel;
  return (
    <>
      {m.content && (
        <button
          type="button"
          className={`icon-btn is-sm msg-icon-btn${isCopied ? " is-copied" : ""}`}
          title={copyTitle}
          aria-label={copyTitle}
          onClick={() => onCopyContent(m.id, m.content)}
        >
          {isCopied ? <Check size={13} /> : <Copy size={13} />}
        </button>
      )}
      <MessageQuoteAndSpawnButtons
        m={m}
        onQuoteMessage={onQuoteMessage}
        onSpawnFromMessage={onSpawnFromMessage}
      />
    </>
  );
}

function PeerMessageEar({
  m,
  isCopied,
  onCopyContent,
  onQuoteMessage,
  onSpawnFromMessage,
}: {
  m: Message;
  isCopied: boolean;
  onCopyContent: (msgId: string, text: string) => void;
  onQuoteMessage?: (message: Message) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const hasActions =
    m.status !== "streaming" &&
    (Boolean(m.content) || Boolean(onQuoteMessage) || Boolean(onSpawnFromMessage));
  if (!hasActions) return null;

  return (
    <div className={`msg-peer-ear${isCopied ? " is-copied" : ""}`}>
      <MessageCopyAndSpawnButtons
        m={m}
        isCopied={isCopied}
        copyLabel={L("复制消息", "Copy message")}
        onCopyContent={onCopyContent}
        onQuoteMessage={onQuoteMessage}
        onSpawnFromMessage={onSpawnFromMessage}
      />
    </div>
  );
}

function GroupSpeakerAvatar({
  group,
  peerMentionHandle,
  onMention,
}: {
  group: TimelineSpeaker;
  peerMentionHandle: string;
  onMention: (handle: string) => void;
}) {
  const { L } = useI18n();
  if (group.kind !== "human") {
    return (
      <AgentAvatar
        agent={group.catAgent}
        size={AVATAR_SIZE.message}
        showHarnessCorner={group.kind === "cat" || group.known}
      />
    );
  }
  if (peerMentionHandle) {
    return (
      <button
        type="button"
        className="msg-peer-mention-btn"
        title={L(`点击 @${peerMentionHandle}`, `Click to @${peerMentionHandle}`)}
        onClick={() => onMention(peerMentionHandle)}
      >
        <HumanAvatar
          name={group.ownerName}
          avatar={group.ownerAvatar}
          size={AVATAR_SIZE.message}
          className="msg-peer-avatar"
        />
      </button>
    );
  }
  return (
    <HumanAvatar
      name={group.ownerName}
      avatar={group.ownerAvatar}
      size={AVATAR_SIZE.message}
      className="msg-peer-avatar"
      title={group.ownerName}
    />
  );
}

export interface GroupSpeakerRowProps {
  message: Message;
  isHighlighted: boolean;
  isCopied: boolean;
  searchHit: boolean;
  firstUnreadView?: boolean;
  spawnedTopics?: Topic[];
  env: TimelineEnv;
  actions: TimelineActions;
  group: TimelineSpeaker;
  catFooter?: ReactNode;
}

export function GroupSpeakerRow({
  message: m,
  isHighlighted,
  isCopied,
  searchHit,
  firstUnreadView,
  spawnedTopics,
  env,
  actions,
  group,
  catFooter,
}: GroupSpeakerRowProps) {
  const { L, resolvedLocale } = useI18n();
  const atts = m.attachments ?? [];
  const isCat = group.kind !== "human";
  const senderLabel = isCat ? group.catName : group.ownerName;
  const showGroupAutoBadge = group.kind === "cat" && isAutoAuthorizedGroupReply(m);
  const groupAlreadyTightened = env.activeGroup?.wakePolicy === "confirm";
  const hasTime = Boolean(formatTime(m.createdAt));
  const canMentionPeerHuman = Boolean(
    group.kind === "human" &&
      env.canMentionGroupMember &&
      env.activeGroup &&
      !env.activeGroup.isDirect &&
      group.deviceId &&
      group.deviceId !== env.myDeviceId,
  );
  const peerMentionHandle =
    canMentionPeerHuman && group.kind === "human"
      ? formatGroupHumanMentionHandle(
          (env.groupMembers
            ? resolveGroupMemberOwnerTags(env.groupMembers).get(group.deviceId)
            : undefined) ?? group.ownerName,
        )
      : "";
  const quoteTargetId = m.quote
    ? resolveQuoteJumpTargetId(m.quote, env.messageById, env.orderedMessages)
    : null;
  const quoteEl = m.quote ? (
    <MessageQuoteBar
      variant="message"
      quote={m.quote}
      groupMembers={env.groupMembers}
      onJump={quoteTargetId ? () => actions.onJumpToMessage(quoteTargetId) : undefined}
    />
  ) : null;

  const mdContent = m.content ? (
    <MarkdownContent
      content={speakerContent(group, m.content)}
      topicId={env.topicId}
      agents={env.mentionAgents}
      works={env.works}
      compact={!isCat}
      untrusted={group.kind !== "dispatch"}
      onOpenFile={actions.onOpenFile}
      onOpenWork={actions.onOpenWork}
      onOpenLightbox={actions.onOpenLightbox}
    />
  ) : null;

  const bodyEl = mdContent ? (
    <CollapsibleMessageBody
      blockKey={m.id}
      foldMode={env.replyFoldMode}
      settled={isSettled(m.status)}
      streaming={false}
      firstView={Boolean(firstUnreadView)}
      searchHit={searchHit}
      onToggle={actions.onToggleBody}
    >
      {isCat ? <div className="msg-body">{mdContent}</div> : mdContent}
    </CollapsibleMessageBody>
  ) : null;

  return (
    <article
      className={`msg-agent-row${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <GroupSpeakerAvatar
        group={group}
        peerMentionHandle={peerMentionHandle}
        onMention={actions.onMentionGroupMember}
      />
      <div className="msg-agent-col">
        <div className="msg-agent-head">
          <div className="msg-agent-head-left">
            {peerMentionHandle ? (
              <button
                type="button"
                className="msg-sender msg-sender-btn"
                title={L(`点击 @${peerMentionHandle}`, `Click to @${peerMentionHandle}`)}
                onClick={() => actions.onMentionGroupMember(peerMentionHandle)}
              >
                {senderLabel}
              </button>
            ) : (
              <span className="msg-sender">{senderLabel}</span>
            )}
            {group.kind === "dispatch" && <span className="runtime-model-kbd">{group.label}</span>}
            {showGroupAutoBadge && (
              <AutoAllowWarningBadge
                kind={env.activeGroup?.isDirect ? "direct" : "group"}
                alreadyTightened={groupAlreadyTightened}
                onTighten={
                  env.activeGroup && env.canTightenGroupWakePolicy
                    ? () => actions.onTightenGroupWakePolicy(env.activeGroup!.id)
                    : undefined
                }
                onOpenSettings={
                  env.canOpenGroupSafetySettings ? actions.onOpenGroupSafetySettings : undefined
                }
              />
            )}
            {group.kind === "cat" ? (
              <span className="msg-meta">
                {formatGroupCatByline(group, resolvedLocale)}
                {hasTime && (
                  <>
                    {" · "}
                    <MessageTime iso={m.createdAt} />
                  </>
                )}
              </span>
            ) : (
              <MessageTime iso={m.createdAt} className="msg-meta" />
            )}
          </div>
        </div>
        {isCat ? (
          <>
            {quoteEl}
            {bodyEl}
            {atts.length > 0 && (
              <MessageAttachmentsStrip
                attachments={atts}
                onOpenFile={actions.onOpenFile}
                onOpenLightbox={actions.onOpenLightbox}
                className="msg-peer-atts"
              />
            )}
            {catFooter}
          </>
        ) : (
          <div className="msg-peer-row">
            {(quoteEl || bodyEl || atts.length > 0) && (
              <div className="msg-peer-main">
                {quoteEl}
                {bodyEl && <div className="msg-peer-bubble">{bodyEl}</div>}
                {atts.length > 0 && (
                  <MessageAttachmentsStrip
                    attachments={atts}
                    onOpenFile={actions.onOpenFile}
                    onOpenLightbox={actions.onOpenLightbox}
                  />
                )}
              </div>
            )}
            <PeerMessageEar
              m={m}
              isCopied={isCopied}
              onCopyContent={actions.onCopyContent}
              onQuoteMessage={env.canQuoteMessage ? actions.onQuoteMessage : undefined}
              onSpawnFromMessage={env.canSpawnFromMessage ? actions.onSpawnFromMessage : undefined}
            />
          </div>
        )}
        <SpawnedTopicLinks
          topics={spawnedTopics}
          onSelectTopic={env.canSelectTopic ? actions.onSelectTopic : undefined}
        />
      </div>
    </article>
  );
}
