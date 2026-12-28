import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Pin, Plus, Users } from "lucide-react";
import {
  groupCatToAgent,
  type CatGroupView,
  type FriendView,
  type Topic,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  buildSidebarSocialItems,
  computeSocialVisibleWindow,
  SOCIAL_EXPAND_STEP,
  SOCIAL_INITIAL_LIMIT,
  summarizeSocialSection,
  type SidebarSocialItem,
} from "../../lib/sidebarCatGroups";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "./SidebarCatGroups.css";

interface SidebarCatGroupsSectionProps {
  groups: CatGroupView[];
  myDeviceId?: string;
  hubAvailable?: boolean;
  friendTopics?: Topic[];
  friendMailTopics?: Topic[];
  friendsByDeviceId?: Map<string, FriendView>;
  topicsById: Map<string, Topic>;
  topicPendingCounts?: Map<string, number>;
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onSelectTopic: (topicId: string) => void;
  onOpenTopicContextMenu?: (e: MouseEvent, topic: Topic) => void;
  onOpenCreateGroup: () => void;
  revealTopicId?: string | null;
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

function SidebarSocialRow({
  item,
  onSelectTopic,
  onOpenTopicContextMenu,
  L,
}: {
  item: SidebarSocialItem;
  onSelectTopic: (topicId: string) => void;
  onOpenTopicContextMenu?: (e: MouseEvent, topic: Topic) => void;
  L: (zh: string, en: string) => string;
}) {
  const {
    kind,
    isDirect,
    topicId,
    topic,
    group,
    friend,
    peerAvatar,
    name,
    pinned,
    unread,
    pendingApprovals,
    isError,
    isNeedsReply,
    hasAttention,
    isWorking,
    isSelected,
  } = item;
  const attentionNote = (topic?.needsReplyNote || topic?.statusNote || "").trim();
  const baseTitle =
    kind === "group" && group && !isDirect
      ? L(
          `${name} · ${group.members.length} 人`,
          `${name} · ${group.members.length} members`,
        )
      : kind === "mail" && friend?.name
        ? L(`${name} · 来自 ${friend.name}`, `${name} · From ${friend.name}`)
        : name;
  const rowTitle = attentionNote ? `${baseTitle}\n${attentionNote}` : baseTitle;
  const cats =
    kind === "group" && group && !isDirect
      ? group.members.flatMap((m) => m.cats).slice(0, 2)
      : [];

  return (
    <button
      type="button"
      data-topic-id={topicId || undefined}
      className={`topic-row is-compact sb-group-row${isSelected ? " is-selected" : ""}${unread > 0 || hasAttention ? " has-unread" : ""}`}
      onClick={() => {
        if (topicId) onSelectTopic(topicId);
      }}
      onContextMenu={
        topic && onOpenTopicContextMenu ? (e) => onOpenTopicContextMenu(e, topic) : undefined
      }
      title={rowTitle}
    >
      <span className="sb-group-row-inner">
        {isWorking ? (
          <span className="sb-group-working-wrap">
            <WorkingIndicator size={12} />
          </span>
        ) : kind === "mail" || kind === "friend" || isDirect ? (
          <span className="sb-group-avas">
            <HumanAvatar
              name={friend?.name || name}
              avatar={friend?.avatar || peerAvatar}
              size={18}
              fallbackInitial="?"
            />
          </span>
        ) : cats.length > 0 ? (
          <span className="sb-group-avas is-multi">
            {cats.map((c) => (
              <span key={c.id || c.name}>
                <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.chip} />
              </span>
            ))}
          </span>
        ) : (
          <Users size={13.5} strokeWidth={1.8} className="sb-group-fallback-ico" />
        )}
        <span className="sb-group-name">{name}</span>
        {kind === "mail" && (
          <span className="sb-group-mail-tag">{L("来信", "Mail")}</span>
        )}
        {pinned && (
          <Pin
            size={10.5}
            strokeWidth={1.9}
            className="sb-group-pin-ico"
            aria-label={L("已置顶", "Pinned")}
          />
        )}
        {renderStatusBadge({
          unread,
          pendingApprovals,
          isError,
          isNeedsReply,
          fallbackCount: kind === "group" && group && !isDirect ? group.members.length : undefined,
        })}
      </span>
    </button>
  );
}

function SocialMoreRow({
  hiddenCount,
  nextStepCount,
  canCollapse,
  onExpandMore,
  onCollapse,
  L,
}: {
  hiddenCount: number;
  nextStepCount: number;
  canCollapse: boolean;
  onExpandMore: () => void;
  onCollapse: () => void;
  L: (zh: string, en: string) => string;
}) {
  if (hiddenCount <= 0 && !canCollapse) return null;
  if (hiddenCount <= 0) {
    return (
      <div className="sb-social-more-row">
        <button
          type="button"
          className="sb-social-more-btn"
          title={L(`只显示最近 ${SOCIAL_INITIAL_LIMIT} 个`, `Show latest ${SOCIAL_INITIAL_LIMIT} only`)}
          onClick={onCollapse}
        >
          <ChevronUp size={12} className="sb-social-more-ico" />
          <span className="sb-social-more-label">{L("收起", "Show less")}</span>
        </button>
      </div>
    );
  }
  const expandTitle =
    nextStepCount >= hiddenCount
      ? L(`展开其余 ${hiddenCount} 个对话`, `Show remaining ${hiddenCount}`)
      : L(
          `再展开 ${nextStepCount} 个对话（共剩 ${hiddenCount} 个）`,
          `Show ${nextStepCount} more (${hiddenCount} remaining)`,
        );
  return (
    <div className="sb-social-more-row">
      <button type="button" className="sb-social-more-btn" title={expandTitle} onClick={onExpandMore}>
        <ChevronDown size={12} className="sb-social-more-ico" />
        <span className="sb-social-more-label">
          {L(`显示更多（还有 ${hiddenCount} 个）`, `Show more (${hiddenCount} left)`)}
        </span>
      </button>
      {canCollapse && (
        <button
          type="button"
          className="sb-social-collapse-btn"
          title={L(`只显示最近 ${SOCIAL_INITIAL_LIMIT} 个`, `Show latest ${SOCIAL_INITIAL_LIMIT} only`)}
          onClick={onCollapse}
        >
          {L("收起", "Less")}
        </button>
      )}
    </div>
  );
}

export function SidebarCatGroupsSection({
  groups,
  myDeviceId,
  hubAvailable = true,
  friendTopics = [],
  friendMailTopics = [],
  friendsByDeviceId,
  topicsById,
  topicPendingCounts,
  activeTopicId,
  isTopicSelectionAllowed,
  collapsed = false,
  onToggleCollapsed,
  onSelectTopic,
  onOpenTopicContextMenu,
  onOpenCreateGroup,
  revealTopicId = null,
}: SidebarCatGroupsSectionProps) {
  const { L } = useI18n();
  const [visibleLimit, setVisibleLimit] = useState(SOCIAL_INITIAL_LIMIT);

  const items = useMemo(
    () =>
      buildSidebarSocialItems({
        groups,
        friendTopics,
        friendMailTopics,
        myDeviceId,
        friendPrefix: "",
        friendsByDeviceId,
        topicsById,
        topicPendingCounts,
        activeTopicId,
        isTopicSelectionAllowed,
      }),
    [
      groups,
      friendTopics,
      friendMailTopics,
      myDeviceId,
      friendsByDeviceId,
      topicsById,
      topicPendingCounts,
      activeTopicId,
      isTopicSelectionAllowed,
    ],
  );
  const totalCount = items.length;

  const summary = useMemo(() => summarizeSocialSection(items), [items]);
  const baseWindow = useMemo(
    () => computeSocialVisibleWindow(items, { visibleLimit }),
    [items, visibleLimit],
  );
  const revealIndex = useMemo(
    () => (revealTopicId ? items.findIndex((it) => it.topicId === revealTopicId) : -1),
    [items, revealTopicId],
  );
  const neededRevealLimit =
    revealIndex >= 0 && !baseWindow.visibleItems.some((it) => it.topicId === revealTopicId)
      ? revealIndex + 1
      : 0;
  const visibleWindow = useMemo(
    () =>
      neededRevealLimit > visibleLimit
        ? computeSocialVisibleWindow(items, { visibleLimit: neededRevealLimit })
        : baseWindow,
    [neededRevealLimit, visibleLimit, items, baseWindow],
  );
  useEffect(() => {
    if (neededRevealLimit > visibleLimit) setVisibleLimit(neededRevealLimit);
  }, [neededRevealLimit, visibleLimit]);

  // In LAN-only / public-relay-disabled mode with no self-hosted relay hub, hide the empty
  // group section entirely; if LAN friend chats exist, keep them visible without a dead "+".
  if (!hubAvailable && totalCount === 0) {
    return null;
  }

  const sectionTitle =
    !hubAvailable && groups.length === 0
      ? L("好友对话", "Friend Chats")
      : L("好友与群聊", "Friends & Groups");

  const canCollapseSection = Boolean(onToggleCollapsed) && totalCount > 0;
  const isCollapsed = canCollapseSection && collapsed;

  const handleToggleSection = () => {
    if (!onToggleCollapsed) return;
    if (!collapsed) setVisibleLimit(SOCIAL_INITIAL_LIMIT);
    onToggleCollapsed();
  };

  return (
    <div className="sb-section sb-groups-section">
      <div
        className={`sb-section-head${isCollapsed ? " is-collapsed" : ""}${isCollapsed && summary.hasActive ? " has-active-collapsed" : ""}${isCollapsed && (summary.totalUnread > 0 || summary.hasAttention) ? " has-unread-collapsed" : ""}`}
      >
        {canCollapseSection ? (
          <button
            type="button"
            className="sb-section-toggle"
            aria-expanded={!isCollapsed}
            title={
              isCollapsed
                ? L(`展开${sectionTitle}`, `Expand ${sectionTitle}`)
                : L(`折叠${sectionTitle}`, `Collapse ${sectionTitle}`)
            }
            onClick={handleToggleSection}
          >
            <span className={`sb-section-chevron${isCollapsed ? "" : " is-open"}`} aria-hidden="true">
              <ChevronRight size={11} />
            </span>
            <span className="sb-section-head-title">{sectionTitle}</span>
            <span className="sb-count">{totalCount}</span>
            {isCollapsed && (summary.hasWorking || summary.hasAttention || summary.totalUnread > 0) && (
              <span className="sb-section-summary">
                {summary.hasWorking && <WorkingIndicator size={11} />}
                {renderStatusBadge({
                  unread: summary.totalUnread,
                  pendingApprovals: summary.pendingApprovals,
                  isError: summary.hasError,
                  isNeedsReply: summary.hasNeedsReply,
                })}
              </span>
            )}
          </button>
        ) : (
          <span className="sb-section-head-left">
            <span className="sb-section-head-title">{sectionTitle}</span>
            {totalCount > 0 && <span className="sb-count">{totalCount}</span>}
          </span>
        )}
        {hubAvailable && (
          <span className="sb-section-head-right">
            <button
              type="button"
              className="icon-btn is-xs sb-filter-btn"
              title={L("拉一个猫猫群", "Start a Cat Group")}
              aria-label={L("拉一个猫猫群", "Start a Cat Group")}
              onClick={onOpenCreateGroup}
            >
              <Plus size={13.5} strokeWidth={2} />
            </button>
          </span>
        )}
      </div>

      {!isCollapsed && (
        <>
          {visibleWindow.visibleItems.map((item) => (
            <SidebarSocialRow
              key={item.key}
              item={item}
              onSelectTopic={onSelectTopic}
              onOpenTopicContextMenu={onOpenTopicContextMenu}
              L={L}
            />
          ))}
          <SocialMoreRow
            hiddenCount={visibleWindow.hiddenCount}
            nextStepCount={visibleWindow.nextStepCount}
            canCollapse={visibleWindow.canCollapse}
            onExpandMore={() => setVisibleLimit((cur) => cur + SOCIAL_EXPAND_STEP)}
            onCollapse={() => setVisibleLimit(SOCIAL_INITIAL_LIMIT)}
            L={L}
          />
        </>
      )}
    </div>
  );
}
