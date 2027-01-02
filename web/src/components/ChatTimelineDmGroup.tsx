import { ChevronRight, Monitor, Users } from "lucide-react";
import { ChatBubbleIcon } from "../ui/ChatBubbleIcon";
import { memo, useState, type ReactNode } from "react";
import { api, type Agent, type Message, type Work } from "../lib/api";
import {
  extractFriendDeviceId,
  isAutoAuthorizedFriendOutbound,
  isFriendOutboundAlreadyResent,
  resolveFriendOutboundResendInfo,
  type FriendOutboundResendInfo,
} from "../lib/friendDm";
import { effectiveReplyPolicy, isDeviceDMMessage, isFriendDMMessage } from "../lib/friendPrivacy";
import { useI18n } from "../lib/i18n";
import { TurnElapsed } from "../ui/LiveElapsed";
import type { OpenWork } from "../ui/MessageWorkCard";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { useTimelineActions, useTimelineEnv } from "./ChatTimelineContext";
import { backupRoutePrefix, MessageAttachmentsStrip, MessageTime } from "./ChatTimelineRowParts";
import { DevicePeerTopicChip, DmGroupTime, FriendPeerTopicChip, resolveDmGroupSummary } from "./FriendTimelineRows";
import { AutoAllowWarningBadge } from "../ui/AutoAllowWarningBadge";
import { MarkdownContent } from "./markdown/MarkdownContent";

export interface TimelineDmGroupRowProps {
  groupId: string;
  messages: Message[];
  highlightedDmId: string | null;
}

function areDmMessagesEqual(a: readonly Message[], b: readonly Message[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function DmItemWho({
  isDeviceDM,
  peerDirection,
  peerChip,
  fromName,
  toName,
}: {
  isDeviceDM: boolean;
  peerDirection?: Message["peerDirection"];
  peerChip: ReactNode;
  fromName: string;
  toName: string;
}) {
  if (isDeviceDM) {
    return (
      <span className="dm-item-who">
        {peerDirection === "in" ? (
          <>
            {peerChip}
            {toName && <> → {toName}</>}
          </>
        ) : (
          <>
            {fromName}
            {peerChip && <> → {peerChip}</>}
          </>
        )}
      </span>
    );
  }
  return (
    <span className="dm-item-who">
      {peerDirection === "in" && peerChip}
      {fromName}
      {toName ? " → " : ""}
      {peerDirection === "out" && peerChip}
      {toName}
    </span>
  );
}

function TimelineDmItem({
  dm,
  topicId,
  agents,
  agentMap,
  works,
  highlightedDmId,
  resendInfo,
  alreadyResent,
  friendReplyPolicy,
  onTightenFriendPolicy,
  onOpenFile,
  onOpenWork,
  onOpenLightbox,
  onFillComposer,
  onSelectTopic,
}: {
  dm: Message;
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  works?: readonly Work[];
  highlightedDmId: string | null;
  resendInfo: FriendOutboundResendInfo | null;
  alreadyResent: boolean;
  friendReplyPolicy?: string;
  onTightenFriendPolicy?: (deviceId: string) => Promise<void>;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const [resendState, setResendState] = useState<"idle" | "sending" | "sent">("idle");
  const [resendError, setResendError] = useState("");
  const fromName =
    (dm.agentId ? agentMap.get(dm.agentId)?.displayName : undefined) ??
    dm.senderName ??
    dm.agentId ??
    L("成员", "Member");
  const toName = dm.recipientAgentId
    ? agentMap.get(dm.recipientAgentId)?.displayName ?? dm.recipientAgentId
    : "";
  const peerLabel = dm.peerTopicTitle || dm.peerTopicId || "";
  const isDeviceDM = isDeviceDMMessage(dm);
  const isFriendDM = !isDeviceDM && isFriendDMMessage(dm);
  const showAutoAllowBadge = !isDeviceDM && isAutoAuthorizedFriendOutbound(dm);
  const friendDeviceId = showAutoAllowBadge ? extractFriendDeviceId(dm) : "";
  const friendAlreadyTightened =
    friendReplyPolicy !== undefined && effectiveReplyPolicy(friendReplyPolicy) === "ask_before_send";
  const peerChip =
    dm.peerTopicId && peerLabel ? (
      isDeviceDM ? (
        <DevicePeerTopicChip peerTopicId={dm.peerTopicId} peerLabel={peerLabel} />
      ) : isFriendDM ? (
        <FriendPeerTopicChip peerLabel={peerLabel} />
      ) : onSelectTopic ? (
        <button
          type="button"
          className="dm-peer-topic"
          title={L(`跳转到话题「${peerLabel}」`, `Open topic "${peerLabel}"`)}
          onClick={() => onSelectTopic(dm.peerTopicId!)}
        >
          {peerLabel}
        </button>
      ) : (
        <span className="dm-peer-topic">{peerLabel}</span>
      )
    ) : null;

  const isResent = alreadyResent || resendState === "sent";
  const handleResend = async () => {
    if (!resendInfo || resendState === "sending" || isResent) return;
    setResendState("sending");
    setResendError("");
    try {
      const res = await api.sendFriendMessage({
        friend: resendInfo.friendDeviceId,
        cat: resendInfo.targetCat,
        text: resendInfo.text,
        ...(resendInfo.filePaths && resendInfo.filePaths.length > 0
          ? { filePaths: resendInfo.filePaths }
          : {}),
        threadId: resendInfo.threadId,
        topicId,
        agentId: resendInfo.agentId,
      });
      if (res.delivered || (res as { status?: string }).status === "pending_approval") {
        setResendState("sent");
      } else {
        setResendState("idle");
        setResendError(res.error || L("对方当前仍离线，消息未送达", "Friend is still offline"));
      }
    } catch (err) {
      setResendState("idle");
      setResendError(
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : L("重发失败，请稍后重试", "Resend failed, please try again"),
      );
    }
  };

  return (
    <div
      className={`dm-item${highlightedDmId === dm.id ? " is-jump-highlight" : ""}`}
      id={`msg-${dm.id}`}
    >
      <div className="dm-item-head">
        <DmItemWho
          isDeviceDM={isDeviceDM}
          peerDirection={dm.peerDirection}
          peerChip={peerChip}
          fromName={fromName}
          toName={toName}
        />
        {showAutoAllowBadge && (
          <AutoAllowWarningBadge
            kind="friend"
            alreadyTightened={friendAlreadyTightened}
            onTighten={
              friendDeviceId && onTightenFriendPolicy
                ? () => onTightenFriendPolicy(friendDeviceId)
                : undefined
            }
          />
        )}
        <MessageTime iso={dm.createdAt} className="msg-meta" />
        <TurnElapsed message={dm} />
        {dm.status === "streaming" && (
          <span className="msg-meta" style={{ color: "var(--blue)" }}>
            {L("回复中…", "Replying…")}
          </span>
        )}
        {resendInfo &&
          (isResent ? (
            <span className="dm-resend-done">{L("已重发", "Resent")}</span>
          ) : (
            <button
              type="button"
              className="dm-resend-btn"
              disabled={resendState === "sending"}
              title={L("重新发送这条未送达的好友消息", "Resend this undelivered friend message")}
              onClick={() => void handleResend()}
            >
              <RefreshSpinner active={resendState === "sending"} size={11.5} />
              <span>{resendState === "sending" ? L("重发中…", "Resending…") : L("重发", "Resend")}</span>
            </button>
          ))}
      </div>
      {dm.content && (
        <div className="dm-item-body">
          <MarkdownContent
            content={dm.content}
            topicId={topicId}
            agents={agents}
            works={works}
            streaming={dm.status === "streaming"}
            compact
            untrusted={Boolean(isFriendDM && dm.peerDirection === "in")}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {dm.attachments && dm.attachments.length > 0 && (
        <MessageAttachmentsStrip
          attachments={dm.attachments}
          onOpenFile={onOpenFile}
          onOpenLightbox={onOpenLightbox}
          className="dm-item-atts"
        />
      )}
      {resendError && (
        <div className="dm-resend-error" role="status">
          {resendError}
        </div>
      )}
      {dm.errorText && <div className="msg-error">{backupRoutePrefix(dm, agentMap.get(dm.agentId || ""))}{dm.errorText}</div>}
    </div>
  );
}

export const TimelineDmGroupRow = memo(
  function TimelineDmGroupRow(props: TimelineDmGroupRowProps) {
    const { L } = useI18n();
    const env = useTimelineEnv();
    const actions = useTimelineActions();
    const { streaming, preview, isDeviceGroup, isFriendGroup, foldTitle } = resolveDmGroupSummary(
      props.messages,
      env.agentMap,
      L,
    );
    const onSelectTopic = env.canSelectTopic ? actions.onSelectTopic : undefined;

    return (
      <details className="dm-fold" data-scroll-anchor={props.groupId}>
        <summary>
          <ChevronRight size={13} className="dm-chevron" />
          {isDeviceGroup ? (
            <Monitor size={12.5} className="dm-icon" />
          ) : isFriendGroup ? (
            <Users size={12.5} className="dm-icon" />
          ) : (
            <ChatBubbleIcon size={12.5} className="dm-icon" />
          )}
          <span className="dm-title">{foldTitle}</span>
          {streaming && <span className="dm-live">{L("沟通中…", "Chatting…")}</span>}
          {preview && <span className="dm-preview">· {preview}</span>}
          <DmGroupTime messages={props.messages} />
        </summary>
        <div className="dm-list">
          {props.messages.map((dm, idx) => {
            const resendInfo = resolveFriendOutboundResendInfo(dm);
            const alreadyResent = resendInfo
              ? isFriendOutboundAlreadyResent(props.messages, idx, resendInfo)
              : false;
            const friendDevId = extractFriendDeviceId(dm);
            const friendReplyPolicy = friendDevId
              ? env.friendsById?.get(friendDevId)?.replyPolicy
              : undefined;
            return (
              <TimelineDmItem
                key={dm.id}
                dm={dm}
                topicId={env.topicId}
                agents={env.mentionAgents}
                agentMap={env.agentMap}
                works={env.works}
                highlightedDmId={props.highlightedDmId}
                resendInfo={resendInfo}
                alreadyResent={alreadyResent}
                friendReplyPolicy={friendReplyPolicy}
                onTightenFriendPolicy={
                  env.canTightenFriendPolicy ? actions.onTightenFriendPolicy : undefined
                }
                onOpenFile={actions.onOpenFile}
                onOpenWork={actions.onOpenWork}
                onOpenLightbox={actions.onOpenLightbox}
                onFillComposer={actions.onFillComposer}
                onSelectTopic={onSelectTopic}
              />
            );
          })}
        </div>
      </details>
    );
  },
  (prev, next) =>
    prev.groupId === next.groupId &&
    prev.highlightedDmId === next.highlightedDmId &&
    areDmMessagesEqual(prev.messages, next.messages),
);
