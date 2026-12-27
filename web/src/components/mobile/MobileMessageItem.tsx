import { FriendGlassBoxRow, FriendPeerTopicChip, resolveDmGroupSummary } from "../FriendTimelineRows";
import { Check, ChevronRight, Copy, MessageSquare } from "lucide-react";
import { memo, useMemo, useState, type ReactNode } from "react";
import {
  api,
  isAutoAuthorizedGroupReply,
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
  agents: Agent[];
  mentionAgents?: Agent[];
  agentById: Map<string, Agent>;
  worksById?: Map<string, Work>;
  approval?: Approval;
  onResolveApproval: (
    approvalId: string,
    body: { decision: ApprovalResolveDecision; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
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

function MobileGroupMessage({
  msg,
  group,
  topicId,
  agents,
  worksList,
  workPreview,
  openWork,
  copied,
  onCopyText,
  onOpenFile,
  onOpenLightbox,
}: {
  msg: Message;
  group: TimelineSpeaker;
  topicId: string;
  agents: Agent[];
  worksList?: Work[];
  workPreview: ReactNode;
  openWork: OpenWork;
  copied: boolean;
  onCopyText: (text: string) => void;
  onOpenFile: (path: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const atts = msg.attachments ?? [];
  const isCat = group.kind !== "human";
  const senderLabel = isCat ? group.catName : group.ownerName;

  const head = (
    <div className="m-msg-agent-head">
      <div className="m-msg-agent-who">
        <span className="msg-author-group">
          {isCat ? (
            <AgentAvatar agent={group.catAgent} size={AVATAR_SIZE.compact} showHarnessCorner={group.kind === "cat" || group.known} />
          ) : (
            <HumanAvatar
              name={group.ownerName}
              avatar={group.ownerAvatar}
              size={AVATAR_SIZE.compact}
              title={group.ownerName}
            />
          )}
          <span className="m-msg-agent-name">{senderLabel}</span>
        </span>
        {group.kind === "dispatch" && <span className="m-msg-group-owner">{group.label}</span>}
        {group.kind === "cat" && (
          <span className="m-msg-group-owner">
            {formatGroupCatByline(group, resolvedLocale)}
          </span>
        )}
      </div>
      <div className="m-msg-agent-acts">
        {group.kind === "cat" && isAutoAuthorizedGroupReply(msg) && <AutoAllowWarningBadge kind="group" />}
        <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
        {msg.content?.trim() && (
          <button
            type="button"
            className={`m-msg-head-btn${copied ? " is-copied" : ""}`}
            aria-label={copied ? L("已复制", "Copied") : L("复制回复", "Copy reply")}
            onClick={() => onCopyText(msg.content)}
          >
            {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
          </button>
        )}
      </div>
    </div>
  );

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
    <MobileMessageAttachments
      attachments={atts}
      onOpenLightbox={onOpenLightbox}
      onOpenFile={onOpenFile}
      onCopyText={onCopyText}
    />
  );

  if (isCat) {
    return (
      <article className="m-msg-agent" id={`msg-${msg.id}`}>
        {head}
        {md && <div className="m-msg-body">{md}</div>}
        {attachments}
        {workPreview}
      </article>
    );
  }
  return (
    <article className="m-msg-group-human" id={`msg-${msg.id}`}>
      {head}
      {(md || atts.length > 0) && (
        <div className="m-msg-group-bubble">
          {attachments}
          {md && <div className="m-user-md">{md}</div>}
        </div>
      )}
      {workPreview}
    </article>
  );
}

export const MobileMessageItem = memo(function MobileMessageItem(props: MobileMessageItemProps) {
  const {
    msg, agent, isLead, runtimeMeta, agentRuntimeState, topicId, topicExternalKey, groupMembers,
    agents, mentionAgents, agentById, worksById, approval, onResolveApproval, onOpenFile,
    onFillComposer, onOpenLightbox, onToast,
  } = props;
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
        onCopyText={handleCopyText}
        onCopyUserMsg={handleCopyUserMsg}
      />
    );
  }
  if (classified.kind === "dispatch" || classified.kind === "group_cat" || classified.kind === "group_human") {
    return (
      <MobileGroupMessage
        {...shared}
        group={classified.group}
        copied={copied}
        onCopyText={handleCopyText}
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
      />
    );
  }
  return (
    <MobileAgentMessage
      {...shared}
      agent={agent}
      isLead={isLead}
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
