import type { MouseEvent } from "react";
import { Plus, Users } from "lucide-react";
import {
  groupCatToAgent,
  type CatGroupView,
  type FriendView,
  type Topic,
} from "../../lib/api";
import { extractFriendDeviceIdFromTopic } from "../../lib/friendDirect";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "./SidebarCatGroups.css";

interface SidebarCatGroupsSectionProps {
  groups: CatGroupView[];
  hubAvailable?: boolean;
  friendTopics?: Topic[];
  friendsByDeviceId?: Map<string, FriendView>;
  topicsById: Map<string, Topic>;
  topicPendingCounts?: Map<string, number>;
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  onSelectTopic: (topicId: string) => void;
  onOpenTopicContextMenu?: (e: MouseEvent, topic: Topic) => void;
  onOpenCreateGroup: () => void;
}

function renderStatusBadge({
  unread,
  pendingApprovals,
  isError,
  isNeedsReply,
  fallbackCount,
}: {
  unread: number;
  pendingApprovals: number;
  isError: boolean;
  isNeedsReply: boolean;
  fallbackCount?: number;
}) {
  const unreadText = unread > 99 ? "99+" : String(unread);
  if (isError) {
    return <span className="sb-group-unread is-error">{unread > 0 ? unreadText : "!"}</span>;
  }
  if (isNeedsReply) {
    return (
      <span className="sb-group-unread is-attention">
        {unread > 0 ? `@ ${unreadText}` : "@"}
      </span>
    );
  }
  if (pendingApprovals > 0) {
    return (
      <span className="sb-group-unread is-attention">
        {unread > 0 ? unreadText : pendingApprovals}
      </span>
    );
  }
  if (unread > 0) {
    return <span className="sb-group-unread">{unreadText}</span>;
  }
  if (fallbackCount !== undefined) {
    return <span className="sb-count">{fallbackCount}</span>;
  }
  return null;
}

export function SidebarCatGroupsSection({
  groups,
  hubAvailable = true,
  friendTopics = [],
  friendsByDeviceId,
  topicsById,
  topicPendingCounts,
  activeTopicId,
  isTopicSelectionAllowed,
  onSelectTopic,
  onOpenTopicContextMenu,
  onOpenCreateGroup,
}: SidebarCatGroupsSectionProps) {
  const { L } = useI18n();
  const groupTopicIds = new Set(groups.map((g) => g.topicId).filter(Boolean));
  const legacyFriendTopics = friendTopics.filter((tp) => !groupTopicIds.has(tp.id));
  const totalCount = groups.length + legacyFriendTopics.length;

  // In LAN-only / public-relay-disabled mode with no self-hosted relay hub, hide the empty
  // group section entirely; if LAN friend chats exist, keep them visible without a dead "+".
  if (!hubAvailable && totalCount === 0) {
    return null;
  }

  const sectionTitle =
    !hubAvailable && groups.length === 0
      ? L("好友对话", "Friend Chats")
      : L("好友与群聊", "Friends & Groups");

  return (
    <div className="sb-section sb-groups-section">
      <div className="sb-section-head">
        <span className="sb-section-head-left">
          <span className="sb-section-head-title">{sectionTitle}</span>
          {totalCount > 0 && <span className="sb-count">{totalCount}</span>}
        </span>
        {hubAvailable && (
          <span className="sb-section-head-right">
            <button
              type="button"
              className="sb-filter-btn"
              title={L("拉一个猫猫群", "Start a Cat Group")}
              aria-label={L("拉一个猫猫群", "Start a Cat Group")}
              onClick={onOpenCreateGroup}
            >
              <Plus size={13.5} strokeWidth={2} />
            </button>
          </span>
        )}
      </div>

      {groups.length > 0 && groups.map((g) => {
          const tp = g.topicId ? topicsById.get(g.topicId) : undefined;
          const isSelected = Boolean(isTopicSelectionAllowed && g.topicId && activeTopicId === g.topicId);
          const unread = tp?.unreadCount ?? 0;
          const pendingApprovals = g.topicId ? (topicPendingCounts?.get(g.topicId) ?? 0) : 0;
          const isError = tp?.status === "error";
          const isNeedsReply = tp?.status === "needs_reply";
          const hasAttention = isError || isNeedsReply || pendingApprovals > 0;
          const isWorking = Boolean((g.working && g.working.length > 0) || tp?.status === "working");
          const cats = g.members.flatMap((m) => m.cats).slice(0, 2);
          const attentionNote = (tp?.needsReplyNote || tp?.statusNote || "").trim();
          const baseTitle = L(
            `${g.name} · ${g.members.length} 人`,
            `${g.name} · ${g.members.length} members`,
          );
          const rowTitle = attentionNote ? `${baseTitle}\n${attentionNote}` : baseTitle;
          return (
            <button
              key={g.id}
              type="button"
              className={`topic-row is-compact sb-group-row${isSelected ? " is-selected" : ""}${unread > 0 || hasAttention ? " has-unread" : ""}`}
              onClick={() => {
                if (g.topicId) onSelectTopic(g.topicId);
              }}
              title={rowTitle}
            >
              <span className="sb-group-row-inner">
                {isWorking ? (
                  <span className="sb-group-working-wrap">
                    <WorkingIndicator size={12} />
                  </span>
                ) : cats.length > 0 ? (
                  <span className="sb-group-avas">
                    {cats.map((c) => (
                      <span key={c.id || c.name}>
                        <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.chip} />
                      </span>
                    ))}
                  </span>
                ) : (
                  <Users size={13.5} strokeWidth={1.8} className="sb-group-fallback-ico" />
                )}
                <span className="sb-group-name">{g.name}</span>
                {renderStatusBadge({
                  unread,
                  pendingApprovals,
                  isError,
                  isNeedsReply,
                  fallbackCount: g.members.length,
                })}
              </span>
            </button>
          );
        })}

      {legacyFriendTopics.length > 0 && legacyFriendTopics.map((tp) => {
          const isSelected = Boolean(isTopicSelectionAllowed && activeTopicId === tp.id);
          const unread = tp.unreadCount ?? 0;
          const pendingApprovals = topicPendingCounts?.get(tp.id) ?? 0;
          const isError = tp.status === "error";
          const isNeedsReply = tp.status === "needs_reply";
          const hasAttention = isError || isNeedsReply || pendingApprovals > 0;
          const isWorking = tp.status === "working";
          const friendDeviceId = extractFriendDeviceIdFromTopic(tp);
          const friend = friendDeviceId ? friendsByDeviceId?.get(friendDeviceId) : undefined;
          const friendCats = (friend?.cats ?? []).slice(0, 2);
          const attentionNote = (tp.needsReplyNote || tp.statusNote || "").trim();
          const rowTitle = attentionNote ? `${tp.title}\n${attentionNote}` : tp.title;
          return (
            <button
              key={tp.id}
              type="button"
              className={`topic-row is-compact sb-group-row${isSelected ? " is-selected" : ""}${unread > 0 || hasAttention ? " has-unread" : ""}`}
              onClick={() => onSelectTopic(tp.id)}
              onContextMenu={onOpenTopicContextMenu ? (e) => onOpenTopicContextMenu(e, tp) : undefined}
              title={rowTitle}
            >
              <span className="sb-group-row-inner">
                {isWorking ? (
                  <span className="sb-group-working-wrap">
                    <WorkingIndicator size={12} />
                  </span>
                ) : friendCats.length > 0 ? (
                  <span className="sb-group-avas">
                    {friendCats.map((c) => (
                      <span key={c.id || c.name}>
                        <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.chip} />
                      </span>
                    ))}
                  </span>
                ) : friend ? (
                  <span className="sb-group-avas">
                    <HumanAvatar
                      name={friend.name}
                      avatar={friend.avatar}
                      seed={friend.deviceId || friend.name}
                      size={18}
                    />
                  </span>
                ) : (
                  <Users size={13.5} strokeWidth={1.8} className="sb-group-fallback-ico" />
                )}
                <span className="sb-group-name">{tp.title}</span>
                {renderStatusBadge({
                  unread,
                  pendingApprovals,
                  isError,
                  isNeedsReply,
                })}
              </span>
            </button>
          );
        })}
    </div>
  );
}
