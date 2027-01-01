import "./ChatTimelineRow.css";
import { ArrowUpRight, Monitor } from "lucide-react";
import { type Agent, type Message } from "../lib/api";
import {
  extractFriendDeviceId,
  isAutoAuthorizedFriendOutbound,
} from "../lib/friendDm";
import {
  effectiveReplyPolicy,
  isDeviceDMMessage,
  isFriendDMMessage,
  parseOwnedDeviceIdFromPeerTopic,
  resolveFriendOutboundAvatar,
} from "../lib/friendPrivacy";
import { useI18n } from "../lib/i18n";
import { formatSettledElapsed } from "../lib/liveElapsed";
import { formatMessageFullTime, formatMessageTimeRange } from "../lib/messageTime";
import { relayClient } from "../lib/relayClient";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";
import type { OpenWork } from "../ui/MessageWorkCard";
import { MessageAttachmentsStrip, MessageTime, summarizeDMPreview } from "./ChatTimelineRowParts";
import { TurnElapsed } from "../ui/LiveElapsed";
import { AutoAllowWarningBadge } from "../ui/OutboundSafetyUI";
import { MarkdownContent } from "./markdown/MarkdownContent";

export function DevicePeerTopicChip({
  className = "dm-peer-topic",
  peerTopicId,
  peerLabel,
}: {
  className?: string;
  peerTopicId: string;
  peerLabel: string;
}) {
  const { L } = useI18n();
  const deviceId = parseOwnedDeviceIdFromPeerTopic(peerTopicId);
  const host = deviceId ? relayClient.getSnapshot().hosts.find((h) => h.deviceId === deviceId) : undefined;
  const canSwitch = Boolean(!relayClient.isRelayShell() && host && (!host.statusKnown || host.online));

  if (!canSwitch || !deviceId) {
    return (
      <span className={`${className} is-device`}>
        <Monitor size={11.5} strokeWidth={1.9} />
        <span className="dm-device-label">{peerLabel}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`${className} is-device`}
      title={L(`切屏前往「${host?.deviceName || peerLabel}」现场查看`, `Switch to "${host?.deviceName || peerLabel}"`)}
      onClick={() => relayClient.setActiveHost(deviceId)}
    >
      <Monitor size={11.5} strokeWidth={1.9} />
      <span className="dm-device-label">{peerLabel}</span>
      <span className="dm-device-jump">
        {L("去现场看", "Open host")}
        <ArrowUpRight size={11} />
      </span>
    </button>
  );
}

export function FriendPeerTopicChip({
  className = "dm-peer-topic",
  peerLabel,
}: {
  className?: string;
  peerLabel: string;
}) {
  const { L } = useI18n();
  return (
    <span
      className={className}
      title={L(`${peerLabel} · 串门记录留在本话题`, `${peerLabel} · Relay trace stays in this topic`)}
    >
      {peerLabel}
    </span>
  );
}

export function FriendGlassBoxRow({
  m,
  topicId,
  agents,
  agentMap,
  isHighlighted,
  friendReplyPolicy,
  onTightenFriendPolicy,
  onOpenFile,
  onOpenWork,
  onOpenLightbox,
  onFillComposer,
}: {
  m: Message;
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  isHighlighted?: boolean;
  friendReplyPolicy?: string;
  onTightenFriendPolicy?: (deviceId: string) => Promise<void>;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onFillComposer: (text: string) => void;
}) {
  const { L } = useI18n();
  const isIncoming = m.channel !== "dm" || m.peerDirection === "in";
  const outboundAvatar = resolveFriendOutboundAvatar(m, agentMap);
  const showAutoAllowBadge = isAutoAuthorizedFriendOutbound(m);
  const friendDeviceId = showAutoAllowBadge ? extractFriendDeviceId(m) : "";
  const friendAlreadyTightened =
    friendReplyPolicy !== undefined && effectiveReplyPolicy(friendReplyPolicy) === "ask_before_send";
  const fromName =
    (m.agentId ? agentMap.get(m.agentId)?.displayName : undefined) ??
    m.senderName ??
    m.agentId ??
    L("成员", "Member");
  const toName = m.recipientAgentId
    ? agentMap.get(m.recipientAgentId)?.displayName ?? m.recipientAgentId
    : "";
  const peerLabel = m.peerTopicTitle || "";
  const dirLabel = isIncoming ? L("外部好友", "External friend") : L("外发", "Outbound");
  return (
    <div
      className={`friend-glass-row ${isIncoming ? "is-in" : "is-out"}${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <div className="friend-glass-head">
        <span className={`friend-glass-dir ${isIncoming ? "is-in" : "is-out"}`}>
          {dirLabel}
        </span>
        <span className="friend-glass-who">
          {outboundAvatar && <AgentAvatar agent={outboundAvatar} size={AVATAR_SIZE.inline} />}
          <span className="friend-glass-who-text">
            {fromName}
            {toName ? ` → ${toName}` : !isIncoming && peerLabel ? ` → ${peerLabel}` : ""}
          </span>
        </span>
        <span className="friend-glass-right">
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
          <MessageTime iso={m.createdAt} className="friend-glass-time" />
        </span>
      </div>
      {m.content && (
        <div className="friend-glass-body">
          <MarkdownContent
            content={m.content}
            topicId={topicId}
            agents={agents}
            streaming={m.status === "streaming"}
            compact
            untrusted={isIncoming}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onOpenLightbox={onOpenLightbox}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {m.attachments && m.attachments.length > 0 && (
        <MessageAttachmentsStrip
          attachments={m.attachments}
          onOpenFile={onOpenFile}
          onOpenLightbox={onOpenLightbox}
          className="friend-glass-atts"
        />
      )}
      {m.errorText && <div className="msg-error">{m.errorText}</div>}
    </div>
  );
}

/** When a folded DM exchange happened: first to last activity, or start and elapsed while a reply runs. */
export function DmGroupTime({ messages }: { messages: readonly Message[] }) {
  const { resolvedLocale } = useI18n();
  const running = messages.find((dm) => dm.status === "streaming");
  if (running) {
    return (
      <span className="dm-fold-time">
        <MessageTime iso={running.createdAt} className="msg-meta" />
        <TurnElapsed message={running} />
      </span>
    );
  }
  const start = messages[0]?.createdAt ?? "";
  const last = messages[messages.length - 1];
  const end = (last && formatSettledElapsed(last) ? last.updatedAt : last?.createdAt) ?? "";
  const text = formatMessageTimeRange(start, end, new Date(), resolvedLocale);
  if (!text) return null;
  return (
    <time className="dm-fold-time msg-meta" dateTime={start} title={formatMessageFullTime(start, resolvedLocale)}>
      {text}
    </time>
  );
}

export function resolveDmGroupSummary(
  messages: Message[],
  agentMap: Map<string, Agent>,
  L: (zh: string, en: string) => string,
  previewText = summarizeDMPreview,
) {
  const pairNames: string[] = [];
  const seenIds = new Set<string>();
  const peerTopicLabels: string[] = [];
  const seenPeerTopics = new Set<string>();
  for (const dm of messages) {
    for (const id of [dm.agentId, dm.recipientAgentId]) {
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        pairNames.push(agentMap.get(id)?.displayName ?? id);
      }
    }
    if (dm.peerTopicId && !seenPeerTopics.has(dm.peerTopicId)) {
      seenPeerTopics.add(dm.peerTopicId);
      peerTopicLabels.push(dm.peerTopicTitle || dm.peerTopicId);
    }
  }
  const streaming = messages.some((dm) => dm.status === "streaming");
  const lastDM = messages[messages.length - 1];
  const lastAtts = lastDM?.attachments ?? [];
  const preview = lastDM?.content
    ? previewText(lastDM.content)
    : lastAtts.length > 0
      ? L(
          lastAtts.length === 1 ? `[附件: ${lastAtts[0].name}]` : `[${lastAtts.length} 个附件]`,
          lastAtts.length === 1 ? `[File: ${lastAtts[0].name}]` : `[${lastAtts.length} files]`,
        )
      : "";
  const hasCrossTopic = peerTopicLabels.length > 0;
  const isDeviceGroup = messages.some(isDeviceDMMessage);
  const isFriendGroup = !isDeviceGroup && messages.some(isFriendDMMessage);
  const foldTitle = isDeviceGroup
    ? peerTopicLabels.length === 1
      ? L(
          `跨机派活 · ${peerTopicLabels[0]} · ${messages.length} 条`,
          `My Device · ${peerTopicLabels[0]} · ${messages.length}`,
        )
      : L(`跨机派活 · ${messages.length} 条`, `My Devices · ${messages.length}`)
    : isFriendGroup
    ? peerTopicLabels.length === 1
      ? L(
          `猫猫好友串门 · ${peerTopicLabels[0]} · ${messages.length} 条`,
          `Cat Friend · ${peerTopicLabels[0]} · ${messages.length}`,
        )
      : L(`猫猫好友串门 · ${messages.length} 条`, `Cat Friends · ${messages.length}`)
    : hasCrossTopic
      ? peerTopicLabels.length === 1
        ? L(
            `跨话题私聊 · ${peerTopicLabels[0]} · ${messages.length} 条`,
            `Cross-topic DM · ${peerTopicLabels[0]} · ${messages.length}`,
          )
        : L(`跨话题私聊了 ${messages.length} 条`, `${messages.length} cross-topic DMs`)
      : L(
          `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "同伴"} 私聊了 ${messages.length} 条`,
          `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "Peers"} · ${messages.length} DMs`,
        );
  return { streaming, preview, isDeviceGroup, isFriendGroup, foldTitle };
}
