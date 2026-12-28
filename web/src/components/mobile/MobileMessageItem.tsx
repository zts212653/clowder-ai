import { FriendGlassBoxRow, FriendPeerTopicChip, resolveDmGroupSummary } from "../FriendTimelineRows";
import { ChevronRight, MessageSquare } from "lucide-react";
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api,
  isAutoAuthorizedGroupReply,
  stickersApi,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type ApprovalResolveDecision,
  type Attachment,
  type CatGroupMember,
  type Message,
  type Topic,
  type Work,
} from "../../lib/api";
import { resolveAgentLastEventMs } from "../../lib/agentSilence";
import { isStickerOnlyMessage } from "../../lib/catEmotes";
import { extractFriendDeviceId, isAutoAuthorizedFriendOutbound } from "../../lib/friendDm";
import { isFriendDMMessage } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AutoAllowWarningBadge } from "../../ui/OutboundSafetyUI";
import { copyUserMessageToClipboard, writeTextToClipboard } from "../../lib/messageCopy";
import {
  classifyTimelineMessage,
  formatGroupCatByline,
  speakerContent,
  type TimelineSpeaker,
} from "../../lib/messagePresentation";
import {
  buildMobileQuoteDraft,
  mobileBubbleGroupClass,
  shouldIgnoreBubbleTap,
  type MobileBubbleGroupPosition,
} from "../../lib/mobileTimeline";
import { useAgentSilenceHint } from "../../lib/useAgentSilenceHint";
import { workQuote } from "../../lib/works";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { LightboxShell } from "../markdown/MediaLightbox";
import type { OpenWork } from "../../ui/MessageWorkCard";
import {
  formatMsgTime,
  MobileAgentMessage,
  MobileEventMessage,
  MobileMessageAttachments,
  MobileScheduleMessage,
  MobileSystemMessage,
  MobileUserMessage,
  type AgentRuntimeBadgeMeta,
} from "./MobileMessageParts";
import { MobileCatMessageFooter, MobileMessageActionPopover } from "./MobileMessagePopover";
import { WorkPreviewSurface } from "../WorkPreviewSurface";
import "./MobileMessageItem.css";

export type { AgentRuntimeBadgeMeta };

function summarizeDMPreview(text: string): string {
  const first = text.replace(/\s+/g, " ").trim();
  if (first.length <= 32) return first;
  return `${first.slice(0, 32)}…`;
}

export interface MobileMessageItemProps {
  msg: Message;
  agent?: Agent;
  isLead: boolean;
  runtimeMeta?: AgentRuntimeBadgeMeta;
  agentRuntimeState?: ActiveAgentState;
  topicId: string;
  topicExternalKey?: string;
  groupMembers?: readonly CatGroupMember[];
  groupPosition?: MobileBubbleGroupPosition;
  showSenderHeader?: boolean;
  tightFollow?: boolean;
  isActionOpen?: boolean;
  groupWakePolicy?: string;
  groupIsDirect?: boolean;
  onTightenGroupPolicy?: () => Promise<void>;
  agents: Agent[];
  mentionAgents?: Agent[];
  agentById: Map<string, Agent>;
  worksById?: Map<string, Work>;
  approval?: Approval;
  onToggleAction?: (msgId: string) => void;
  onCloseAction?: () => void;
  onResolveApproval: (
    approvalId: string,
    body: { decision: ApprovalResolveDecision; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onJumpToMessage?: (targetId: string) => void;
  onToast: (msg: string) => void;
}

function MobileWorkPreviewModal({
  preview,
  agents,
  worksById,
  openWork,
  onFillComposer,
  onClose,
}: {
  preview: { id: string; version?: number; title: string } | null;
  agents: Agent[];
  worksById?: Map<string, Work>;
  openWork: OpenWork;
  onFillComposer: (text: string) => void;
  onClose: () => void;
}) {
  if (!preview) return null;
  return (
    <LightboxShell title={preview.title} onClose={onClose}>
      <WorkPreviewSurface
        embedded
        allowWindowFullscreen={false}
        key={preview.id}
        agents={agents}
        workId={preview.id}
        initialVersion={preview.version}
        initialWork={worksById?.get(preview.id)}
        onOpenWork={openWork}
        onQuoteWork={(work, version) => {
          const tok = workQuote(work, version.version);
          if (tok) onFillComposer(`${tok} `);
          onClose();
        }}
      />
    </LightboxShell>
  );
}

interface MobileGroupMessageProps {
  msg: Message;
  group: TimelineSpeaker;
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
  onOpenFile: (path: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onToast: (msg: string) => void;
}

function MobileGroupCatMessage({
  msg,
  group,
  md,
  attachments,
  workPreview,
  copied,
  timeLabel,
  groupWakeTightened,
  groupIsDirect,
  onTightenGroupPolicy,
  onCopyText,
}: {
  msg: Message;
  group: Exclude<TimelineSpeaker, { kind: "human" }>;
  md: ReactNode;
  attachments: ReactNode;
  workPreview: ReactNode;
  copied: boolean;
  timeLabel: string;
  groupWakeTightened?: boolean;
  groupIsDirect?: boolean;
  onTightenGroupPolicy?: () => Promise<void>;
  onCopyText: (text: string) => void;
}) {
  const { resolvedLocale } = useI18n();
  const showAutoWarn = group.kind === "cat" && isAutoAuthorizedGroupReply(msg);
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
      {md && <div className="m-msg-body">{md}</div>}
      {attachments}
      <MobileCatMessageFooter
        hasCopyableBody={Boolean(msg.content?.trim())}
        copied={copied}
        onCopy={() => onCopyText(msg.content)}
      />
      {workPreview}
      {timeLabel && <span className="m-swipe-time is-cat-head" aria-hidden="true">{timeLabel}</span>}
    </article>
  );
}

function MobileGroupHumanMessage({
  msg,
  group,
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
  onToast,
}: {
  msg: Message;
  group: Extract<TimelineSpeaker, { kind: "human" }>;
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
  onToast: (msg: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const hasCopyableText = Boolean(msg.content?.trim());
  const stickerOnly = isStickerOnlyMessage(msg.content, msg.attachments);
  const firstImageAtt = (msg.attachments ?? []).find((a) => a.isImage && a.url);
  const ownerName = group.ownerName.trim();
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
            ownerName
              ? () => {
                  onFillComposer(`@${ownerName} `);
                  onCloseAction?.();
                  onToast(L(`已 @${ownerName}`, `Mentioned @${ownerName}`));
                }
              : undefined
          }
          onQuote={
            hasCopyableText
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

function MobileGroupMessage(props: MobileGroupMessageProps) {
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
        md={md}
        attachments={attachments}
        workPreview={workPreview}
        copied={props.copied}
        timeLabel={timeLabel}
        groupWakeTightened={props.groupWakeTightened}
        groupIsDirect={props.groupIsDirect}
        onTightenGroupPolicy={props.onTightenGroupPolicy}
        onCopyText={onCopyText}
      />
    );
  }
  return (
    <MobileGroupHumanMessage
      msg={msg}
      group={group}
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
      onToast={props.onToast}
    />
  );
}

export const MobileMessageItem = memo(function MobileMessageItem(props: MobileMessageItemProps) {
  const {
    msg, agent, isLead, runtimeMeta, agentRuntimeState, topicId, topicExternalKey, groupMembers,
    groupPosition, showSenderHeader, tightFollow, isActionOpen, onToggleAction, onCloseAction,
    groupWakePolicy, groupIsDirect, onTightenGroupPolicy,
    agents, mentionAgents, agentById, worksById, approval, onResolveApproval, onOpenFile,
    onFillComposer, onOpenLightbox, onJumpToMessage, onToast,
  } = props;
  const groupWakeTightened = groupWakePolicy === "confirm";
  const effectiveMentionAgents = mentionAgents ?? agents;
  const { L, resolvedLocale } = useI18n();
  const [copied, setCopied] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [preview, setPreview] = useState<{ id: string; version?: number; title: string } | null>(null);

  const classified = classifyTimelineMessage(msg, {
    agentMap: agentById,
    topicExternalKey,
    groupMembers,
    locale: resolvedLocale,
  });
  const isAgentStreaming = classified.kind === "agent" && msg.status === "streaming";
  const agentLastEventMs = isAgentStreaming ? resolveAgentLastEventMs(agentRuntimeState, msg) : null;
  const silentHint = useAgentSilenceHint(isAgentStreaming, agentLastEventMs);
  const worksList = useMemo(
    () => (worksById ? Array.from(worksById.values()) : undefined),
    [worksById],
  );
  if (classified.kind === "friend_glass") {
    return (
      <FriendGlassBoxRow
        m={msg}
        topicId={topicId}
        agents={effectiveMentionAgents}
        agentMap={agentById}
        onTightenFriendPolicy={async (deviceId) => {
          await api.updateFriend(deviceId, { replyPolicy: "ask_before_send" });
          onToast(L("已切回「发送前问我」", "Switched to \"Ask before sending\""));
        }}
        onOpenFile={onOpenFile}
        onOpenLightbox={onOpenLightbox}
        onFillComposer={onFillComposer}
      />
    );
  }
  const openWork: OpenWork = (id, version, ref) => {
    const matched = worksById?.get(id) ?? worksList?.find((w) => w.slug === id);
    setPreview({
      id: matched?.id ?? id,
      version,
      title: matched?.title || ref?.title || L("作品", "Work"),
    });
  };
  const workPreview = (
    <MobileWorkPreviewModal
      preview={preview}
      agents={agents}
      worksById={worksById}
      openWork={openWork}
      onFillComposer={onFillComposer}
      onClose={() => setPreview(null)}
    />
  );

  const flashCopied = (ok: boolean) => {
    if (ok) {
      setCopied(true);
      onToast(L("已复制", "Copied"));
      window.setTimeout(() => setCopied(false), 1400);
    } else {
      onToast(L("复制失败", "Copy failed"));
    }
  };
  const handleCopyText = (text: string) => void writeTextToClipboard(text).then(flashCopied);
  const handleCopyUserMsg = (atts: Attachment[]) =>
    void copyUserMessageToClipboard(msg.content, atts, { fetcher: api.fetchAttachment }).then(
      flashCopied,
    );

  const shared = {
    msg, topicId, agents: effectiveMentionAgents, worksList, workPreview, openWork,
    onOpenFile, onFillComposer, onOpenLightbox,
  };
  if (classified.kind === "user") {
    return (
      <MobileUserMessage
        {...shared}
        copied={copied}
        groupPosition={groupPosition}
        tightFollow={tightFollow}
        isActionOpen={isActionOpen}
        onToggleAction={onToggleAction ? () => onToggleAction(msg.id) : undefined}
        onCloseAction={onCloseAction}
        onCopyText={handleCopyText}
        onCopyUserMsg={handleCopyUserMsg}
        onToast={onToast}
      />
    );
  }
  if (classified.kind === "dispatch" || classified.kind === "group_cat" || classified.kind === "group_human") {
    return (
      <MobileGroupMessage
        {...shared}
        group={classified.group}
        groupWakeTightened={groupWakeTightened}
        groupIsDirect={groupIsDirect}
        onTightenGroupPolicy={onTightenGroupPolicy}
        copied={copied}
        groupPosition={groupPosition}
        showSenderHeader={showSenderHeader}
        tightFollow={tightFollow}
        isActionOpen={isActionOpen}
        onToggleAction={onToggleAction ? () => onToggleAction(msg.id) : undefined}
        onCloseAction={onCloseAction}
        onCopyText={handleCopyText}
        onToast={onToast}
      />
    );
  }
  if (classified.kind === "event") return <MobileEventMessage {...shared} />;
  if (classified.kind === "schedule") return <MobileScheduleMessage {...shared} />;
  if (classified.kind === "system") {
    return (
      <MobileSystemMessage
        {...shared}
        agentById={agentById}
        worksById={worksById}
        approval={approval}
        onResolveApproval={onResolveApproval}
        onJumpToMessage={onJumpToMessage}
      />
    );
  }
  return (
    <MobileAgentMessage
      {...shared}
      agent={agent}
      isLead={isLead}
      groupWakeTightened={groupWakeTightened}
      groupIsDirect={groupIsDirect}
      onTightenGroupPolicy={onTightenGroupPolicy}
      runtimeMeta={runtimeMeta}
      worksById={worksById}
      approval={approval}
      copied={copied}
      infoOpen={infoOpen}
      silentHint={silentHint}
      onToggleInfo={() => setInfoOpen((v) => !v)}
      onCopyText={handleCopyText}
      onResolveApproval={onResolveApproval}
    />
  );
});

export interface MobileDmGroupRowProps {
  messages: Message[];
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic: (topicId: string) => void;
  onSelectFriendTopic: (topic: Topic) => void;
}


function MobileDmEntryCard({
  dm,
  topicId,
  agents,
  agentById,
  onOpenFile,
  onOpenLightbox,
  onFillComposer,
  onSelectTopic,
  onSelectFriendTopic,
}: {
  dm: Message;
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic: (topicId: string) => void;
  onSelectFriendTopic: (topic: Topic) => void;
}) {
  const { L } = useI18n();
  const fromName =
    (dm.agentId ? agentById.get(dm.agentId)?.displayName : undefined) ??
    dm.senderName ??
    dm.agentId ??
    L("成员", "Member");
  const toName = dm.recipientAgentId
    ? (agentById.get(dm.recipientAgentId)?.displayName ?? dm.recipientAgentId)
    : "";
  const peerLabel = dm.peerTopicTitle || dm.peerTopicId || "";
  const isFriendDM = isFriendDMMessage(dm);
  const showAutoAllowBadge = isAutoAuthorizedFriendOutbound(dm);
  const friendDeviceId = showAutoAllowBadge ? extractFriendDeviceId(dm) : "";
  const peerChip = dm.peerTopicId ? (
    isFriendDM ? (
      <FriendPeerTopicChip className="m-dm-peer-btn"
        peerTopicId={dm.peerTopicId}
        peerLabel={peerLabel}
        onSelectTopic={onSelectFriendTopic}
      />
    ) : (
      <button type="button" className="m-dm-peer-btn" onClick={() => onSelectTopic(dm.peerTopicId!)}>
        {peerLabel}
      </button>
    )
  ) : null;
  return (
    <div className="m-dm-item">
      <div className="m-dm-item-head">
        <span className="m-dm-item-who">
          {dm.peerDirection === "in" && peerChip}
          <span>
            {fromName}
            {toName ? ` → ${toName}` : ""}
          </span>
          {dm.peerDirection === "out" && peerChip}
        </span>
        <span className="friend-glass-right">
          {showAutoAllowBadge && (
            <AutoAllowWarningBadge
              kind="friend"
              onTighten={
                friendDeviceId
                  ? async () => {
                      await api.updateFriend(friendDeviceId, { replyPolicy: "ask_before_send" });
                    }
                  : undefined
              }
            />
          )}
          <span className="m-msg-agent-time">{formatMsgTime(dm.createdAt)}</span>
        </span>
      </div>
      {dm.content && (
        <div className="m-dm-item-body">
          <MarkdownContent
            content={dm.content}
            topicId={topicId}
            agents={agents}
            streaming={dm.status === "streaming"}
            compact
            untrusted={isFriendDM && dm.peerDirection === "in"}
            onOpenFile={onOpenFile}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {dm.attachments && dm.attachments.length > 0 && (
        <div className="dm-item-atts">
          <MobileMessageAttachments
            attachments={dm.attachments}
            onOpenLightbox={onOpenLightbox}
            onOpenFile={onOpenFile}
            onCopyText={(text) => void writeTextToClipboard(text)}
          />
        </div>
      )}
      {dm.errorText && <div className="msg-error">{msgErrorText(dm.errorText)}</div>}
    </div>
  );
}

export const MobileDmGroupRow = memo(function MobileDmGroupRow({
  messages,
  topicId,
  agents,
  agentById,
  onOpenFile,
  onOpenLightbox,
  onFillComposer,
  onSelectTopic,
  onSelectFriendTopic,
}: MobileDmGroupRowProps) {
  const { L } = useI18n();
  const { foldTitle, streaming, preview } = resolveDmGroupSummary(messages, agentById, L, summarizeDMPreview);

  return (
    <details className="m-dm-fold">
      <summary>
        <ChevronRight size={13} className="m-dm-chev" />
        <MessageSquare size={12} className="m-dm-ico" />
        <span className="m-dm-title">{foldTitle}</span>
        {streaming && <span className="m-dm-live">{L("沟通中…", "Chatting…")}</span>}
        {preview && <span className="m-dm-preview">· {preview}</span>}
      </summary>
      <div className="m-dm-list">
        {messages.map((dm) => (
          <MobileDmEntryCard
            key={dm.id}
            dm={dm}
            topicId={topicId}
            agents={agents}
            agentById={agentById}
            onOpenFile={onOpenFile}
            onOpenLightbox={onOpenLightbox}
            onFillComposer={onFillComposer}
            onSelectTopic={onSelectTopic}
            onSelectFriendTopic={onSelectFriendTopic}
          />
        ))}
      </div>
    </details>
  );
});

function msgErrorText(err: string): string {
  return err.trim();
}
