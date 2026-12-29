import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Pin } from "lucide-react";
import type { FriendView, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  buildSidebarSocialBuckets,
  computeSocialVisibleWindow,
  SOCIAL_EXPAND_STEP,
  SOCIAL_INITIAL_LIMIT,
  summarizeSocialSection,
  type SidebarSectionSummary,
  type SidebarSocialItem,
} from "../../lib/sidebarCatGroups";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "./SidebarCatGroups.css";

interface SidebarCatGroupsSectionProps {
  topics: Topic[];
  friendsByDeviceId?: Map<string, FriendView>;
  topicPendingCounts?: Map<string, number>;
  activeTopicId: string | null;
  activeViewedTopicId?: string | null;
  manuallyUnreadTopicId?: string | null;
  isTopicSelectionAllowed: boolean;
  mattersCollapsed?: boolean;
  onToggleMattersCollapsed?: () => void;
  onSelectTopic: (topicId: string) => void;
  onOpenTopicContextMenu?: (e: MouseEvent, topic: Topic) => void;
  revealTopicId?: string | null;
}

function renderStatusBadge({
  unread,
  pendingApprovals,
  isError,
  isNeedsReply,
}: {
  unread: number;
  pendingApprovals: number;
  isError: boolean;
  isNeedsReply: boolean;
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
  return null;
}

function SidebarFriendThreadRow({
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
    topicId,
    topic,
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
  const baseTitle = friend?.name
    ? L(`${name} · 来自 ${friend.name}`, `${name} · From ${friend.name}`)
    : name;
  const rowTitle = attentionNote ? `${baseTitle}\n${attentionNote}` : baseTitle;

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
        ) : (
          <span className="sb-group-avas">
            <HumanAvatar
              name={friend?.name || name}
              avatar={friend?.avatar || peerAvatar}
              size={18}
              fallbackInitial="?"
            />
          </span>
        )}
        <span className="sb-group-name">{name}</span>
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
        })}
      </span>
    </button>
  );
}

function renderSectionSummary(summary: SidebarSectionSummary) {
  if (!summary.hasWorking && !summary.hasAttention && summary.totalUnread <= 0) return null;
  return (
    <span className="sb-section-summary">
      {summary.hasWorking && <WorkingIndicator size={11} />}
      {renderStatusBadge({
        unread: summary.totalUnread,
        pendingApprovals: summary.pendingApprovals,
        isError: summary.hasError,
        isNeedsReply: summary.hasNeedsReply,
      })}
    </span>
  );
}

function SocialMoreRow({
  hiddenCount,
  nextStepCount,
  canCollapse,
  hiddenSummary,
  onExpandMore,
  onCollapse,
  L,
}: {
  hiddenCount: number;
  nextStepCount: number;
  canCollapse: boolean;
  hiddenSummary: SidebarSectionSummary;
  onExpandMore: () => void;
  onCollapse: () => void;
  L: (zh: string, en: string) => string;
}) {
  if (hiddenCount <= 0 && !canCollapse) return null;
  const collapseTitle = L(
    `只显示最近 ${SOCIAL_INITIAL_LIMIT} 项`,
    `Show latest ${SOCIAL_INITIAL_LIMIT} only`,
  );
  if (hiddenCount <= 0) {
    return (
      <div className="sb-social-more-row">
        <button type="button" className="sb-social-more-btn" title={collapseTitle} onClick={onCollapse}>
          <ChevronUp size={12} className="sb-social-more-ico" />
          <span className="sb-social-more-label">{L("收起", "Show less")}</span>
        </button>
      </div>
    );
  }
  const expandTitle =
    nextStepCount >= hiddenCount
      ? L(`展开其余 ${hiddenCount} 项`, `Show remaining ${hiddenCount}`)
      : L(
          `再展开 ${nextStepCount} 项（共剩 ${hiddenCount} 项）`,
          `Show ${nextStepCount} more (${hiddenCount} remaining)`,
        );
  return (
    <div className="sb-social-more-row">
      <button type="button" className="sb-social-more-btn" title={expandTitle} onClick={onExpandMore}>
        <ChevronDown size={12} className="sb-social-more-ico" />
        <span className="sb-social-more-label">
          {L(`显示更多（还有 ${hiddenCount} 项）`, `Show more (${hiddenCount} left)`)}
        </span>
        {renderSectionSummary(hiddenSummary)}
      </button>
      {canCollapse && (
        <button type="button" className="sb-social-collapse-btn" title={collapseTitle} onClick={onCollapse}>
          {L("收起", "Less")}
        </button>
      )}
    </div>
  );
}

export function SidebarCatGroupsSection({
  topics,
  friendsByDeviceId,
  topicPendingCounts,
  activeTopicId,
  activeViewedTopicId = null,
  manuallyUnreadTopicId = null,
  isTopicSelectionAllowed,
  mattersCollapsed = false,
  onToggleMattersCollapsed,
  onSelectTopic,
  onOpenTopicContextMenu,
  revealTopicId = null,
}: SidebarCatGroupsSectionProps) {
  const { L } = useI18n();
  const [visibleLimit, setVisibleLimit] = useState(SOCIAL_INITIAL_LIMIT);

  const { matterItems } = useMemo(
    () =>
      buildSidebarSocialBuckets({
        groups: [],
        topics,
        friendsByDeviceId,
        topicPendingCounts,
        activeTopicId,
        activeViewedTopicId,
        manuallyUnreadTopicId,
        isTopicSelectionAllowed,
      }),
    [topics, friendsByDeviceId, topicPendingCounts, activeTopicId, activeViewedTopicId, manuallyUnreadTopicId, isTopicSelectionAllowed],
  );

  const summary = useMemo(() => summarizeSocialSection(matterItems), [matterItems]);
  const baseWindow = useMemo(
    () => computeSocialVisibleWindow(matterItems, { visibleLimit, pinUnread: false }),
    [matterItems, visibleLimit],
  );
  const revealIndex = useMemo(
    () => (revealTopicId ? matterItems.findIndex((it) => it.topicId === revealTopicId) : -1),
    [matterItems, revealTopicId],
  );
  const neededRevealLimit =
    revealIndex >= 0 && !baseWindow.visibleItems.some((it) => it.topicId === revealTopicId)
      ? revealIndex + 1
      : 0;
  const visibleWindow = useMemo(
    () =>
      neededRevealLimit > visibleLimit
        ? computeSocialVisibleWindow(matterItems, { visibleLimit: neededRevealLimit, pinUnread: false })
        : baseWindow,
    [neededRevealLimit, visibleLimit, matterItems, baseWindow],
  );
  useEffect(() => {
    if (neededRevealLimit > visibleLimit) setVisibleLimit(neededRevealLimit);
  }, [neededRevealLimit, visibleLimit]);

  if (matterItems.length === 0) return null;

  const sectionTitle = L("好友事项", "Friend Threads");
  const canCollapseSection = Boolean(onToggleMattersCollapsed);
  const isCollapsed = canCollapseSection && mattersCollapsed;

  const handleToggleSection = () => {
    if (!onToggleMattersCollapsed) return;
    if (!mattersCollapsed) setVisibleLimit(SOCIAL_INITIAL_LIMIT);
    onToggleMattersCollapsed();
  };

  return (
    <div className="sb-section sb-matters-section">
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
            <span className="sb-count">{matterItems.length}</span>
            {isCollapsed && renderSectionSummary(summary)}
          </button>
        ) : (
          <span className="sb-section-head-left">
            <span className="sb-section-head-title">{sectionTitle}</span>
            <span className="sb-count">{matterItems.length}</span>
          </span>
        )}
      </div>

      {!isCollapsed && (
        <>
          {visibleWindow.visibleItems.map((item) => (
            <SidebarFriendThreadRow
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
            hiddenSummary={visibleWindow.hiddenSummary}
            onExpandMore={() => setVisibleLimit((cur) => cur + SOCIAL_EXPAND_STEP)}
            onCollapse={() => setVisibleLimit(SOCIAL_INITIAL_LIMIT)}
            L={L}
          />
        </>
      )}
    </div>
  );
}
