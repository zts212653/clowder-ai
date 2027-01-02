import { DevicePeerTopicChip, DmGroupTime, FriendGlassBoxRow, FriendPeerTopicChip, resolveDmGroupSummary } from "../FriendTimelineRows";
import { ChevronRight } from "lucide-react";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { memo, useMemo, useState } from "react";
import {
  api,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type ApprovalResolveDecision,
  type Attachment,
  type CatGroupMember,
  type Message,
  type Work,
} from "../../lib/api";
import { resolveAgentLastEventMs } from "../../lib/agentSilence";
import { resolveAgentStartMs } from "../../lib/liveElapsed";
import { TurnElapsed } from "../../ui/LiveElapsed";
import { extractFriendDeviceId, isAutoAuthorizedFriendOutbound } from "../../lib/friendDm";
import { isDeviceDMMessage, isFriendDMMessage } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AutoAllowWarningBadge } from "../../ui/OutboundSafetyUI";
import { copyUserMessageToClipboard, writeTextToClipboard } from "../../lib/messageCopy";
import { classifyTimelineMessage } from "../../lib/messagePresentation";
import type { MobileBubbleGroupPosition } from "../../lib/mobileTimeline";
import { useAgentSilenceHint } from "../../lib/useAgentSilenceHint";
import { hasPendingScheduleWait } from "../../lib/processStepsModel";
import { workQuote } from "../../lib/works";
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
import { MobileGroupMessage } from "./MobileGroupMessageParts";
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
  orderedMessages?: readonly Message[];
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
  onQuoteMessage?: (msg: Message) => void;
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

export const MobileMessageItem = memo(function MobileMessageItem(props: MobileMessageItemProps) {
  const {
    msg, agent, isLead, runtimeMeta, agentRuntimeState, topicId, topicExternalKey, groupMembers,
    orderedMessages,
    groupPosition, showSenderHeader, tightFollow, isActionOpen, onToggleAction, onCloseAction,
    groupWakePolicy, groupIsDirect, onTightenGroupPolicy,
    agents, mentionAgents, agentById, worksById, approval, onResolveApproval, onOpenFile,
    onFillComposer, onQuoteMessage, onOpenLightbox, onJumpToMessage, onToast,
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
  const agentStartMs = isAgentStreaming ? resolveAgentStartMs(agentRuntimeState, msg) : null;
  const isScheduleWaiting = isAgentStreaming && hasPendingScheduleWait(msg.toolEvents);
  const silentHint = useAgentSilenceHint(isAgentStreaming && !isScheduleWaiting, agentLastEventMs);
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
        groupMembers={groupMembers}
        orderedMessages={orderedMessages}
        copied={copied}
        groupPosition={groupPosition}
        tightFollow={tightFollow}
        isActionOpen={isActionOpen}
        onToggleAction={onToggleAction ? () => onToggleAction(msg.id) : undefined}
        onCloseAction={onCloseAction}
        onCopyText={handleCopyText}
        onCopyUserMsg={handleCopyUserMsg}
        onQuoteMessage={onQuoteMessage}
        onJumpToMessage={onJumpToMessage}
        onToast={onToast}
      />
    );
  }
  if (classified.kind === "dispatch" || classified.kind === "group_cat" || classified.kind === "group_human") {
    return (
      <MobileGroupMessage
        {...shared}
        group={classified.group}
        groupMembers={groupMembers}
        orderedMessages={orderedMessages}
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
        onQuoteMessage={onQuoteMessage}
        onJumpToMessage={onJumpToMessage}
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
      agentStartMs={agentStartMs}
      onToggleInfo={() => setInfoOpen((v) => !v)}
      onCopyText={handleCopyText}
      onQuoteMessage={onQuoteMessage}
      groupMembers={groupMembers}
      orderedMessages={orderedMessages}
      onJumpToMessage={onJumpToMessage}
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
}: {
  dm: Message;
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic: (topicId: string) => void;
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
  const isDeviceDM = isDeviceDMMessage(dm);
  const isFriendDM = !isDeviceDM && isFriendDMMessage(dm);
  const showAutoAllowBadge = !isDeviceDM && isAutoAuthorizedFriendOutbound(dm);
  const friendDeviceId = showAutoAllowBadge ? extractFriendDeviceId(dm) : "";
  const peerChip =
    dm.peerTopicId && peerLabel ? (
      isDeviceDM ? (
        <DevicePeerTopicChip className="m-dm-peer-btn" peerTopicId={dm.peerTopicId} peerLabel={peerLabel} />
      ) : isFriendDM ? (
        <FriendPeerTopicChip className="m-dm-peer-btn" peerLabel={peerLabel} />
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
          <TurnElapsed message={dm} />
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
}: MobileDmGroupRowProps) {
  const { L } = useI18n();
  const { foldTitle, streaming, preview } = resolveDmGroupSummary(messages, agentById, L, summarizeDMPreview);

  return (
    <details className="m-dm-fold">
      <summary>
        <ChevronRight size={13} className="m-dm-chev" />
        <ChatBubbleIcon size={12} className="m-dm-ico" />
        <span className="m-dm-title">{foldTitle}</span>
        {streaming && <span className="m-dm-live">{L("沟通中…", "Chatting…")}</span>}
        {preview && <span className="m-dm-preview">· {preview}</span>}
        <DmGroupTime messages={messages} />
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
          />
        ))}
      </div>
    </details>
  );
});

function msgErrorText(err: string): string {
  return err.trim();
}
