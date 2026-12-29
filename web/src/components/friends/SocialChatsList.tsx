import { BellOff, Pin, Users } from "lucide-react";
import { useMemo, type MouseEvent } from "react";
import { groupCatToAgent, type CatGroupView, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  filterMobileConversations,
  formatSocialConversationSubtitle,
  formatWeChatTime,
} from "../../lib/mobileFriends";
import type { SidebarSocialItem } from "../../lib/sidebarCatGroups";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "./SocialChatsList.css";

export interface SocialChatsListProps {
  items: SidebarSocialItem[];
  query: string;
  activeTopicId: string | null;
  hubAvailable: boolean;
  onSelectTopic: (topicId: string) => void;
  onOpenContextMenu?: (e: MouseEvent, topic: Topic) => void;
  onGoToFriends: () => void;
  onOpenCreateGroup?: () => void;
}

function GroupCollageAvatar({ group }: { group: CatGroupView }) {
  const cats = group.members.flatMap((m) => m.cats).slice(0, 4);
  if (cats.length === 0) {
    return (
      <span className="social-grp-ava is-single" aria-hidden="true">
        <Users size={16} strokeWidth={1.85} />
      </span>
    );
  }
  if (cats.length === 1) {
    return (
      <span className="social-grp-ava is-single">
        <AgentAvatar agent={groupCatToAgent(cats[0])} size={AVATAR_SIZE.list} showHarnessCorner={false} />
      </span>
    );
  }
  return (
    <span className="social-grp-ava is-grid">
      {cats.map((cat, idx) => (
        <span key={`${cat.id || cat.name}-${idx}`} className="social-grp-ava-cell">
          <AgentAvatar agent={groupCatToAgent(cat)} size={AVATAR_SIZE.chip} showHarnessCorner={false} />
        </span>
      ))}
    </span>
  );
}

function renderChatBadge(item: SidebarSocialItem, L: (zh: string, en: string) => string) {
  if (item.muted) {
    if (item.isNeedsReply) return <span className="muted-badge" title={L("有人 @ 我（已免打扰）", "@Me (muted)")}>@</span>;
    if (item.pendingApprovals > 0) return <span className="muted-badge is-pending" title={L(`${item.pendingApprovals} 项待审批`, `${item.pendingApprovals} pending approvals`)}>{item.pendingApprovals}</span>;
    if (item.unread > 0 || item.isError) return <span className="muted-unread-dot" title={L("有未读消息（已免打扰）", "Unread (muted)")} aria-label={L("有未读消息", "Unread")} />;
    return null;
  }
  const unreadText = item.unread > 99 ? "99+" : String(item.unread);
  if (item.isError) return <span className="social-chat-badge is-error">{item.unread > 0 ? unreadText : "!"}</span>;
  if (item.isNeedsReply) return <span className="social-chat-badge is-attn">{item.unread > 0 ? unreadText : "@"}</span>;
  if (item.pendingApprovals > 0) return <span className="social-chat-badge is-attn">{item.unread > 0 ? unreadText : item.pendingApprovals}</span>;
  if (item.unread > 0) return <span className="social-chat-badge">{unreadText}</span>;
  return null;
}

function SocialChatRow({
  item,
  selected,
  onSelectTopic,
  onOpenContextMenu,
}: {
  item: SidebarSocialItem;
  selected: boolean;
  onSelectTopic: (topicId: string) => void;
  onOpenContextMenu?: (e: MouseEvent, topic: Topic) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const isDirect = item.kind === "friend" || Boolean(item.isDirect);
  const timeText = formatWeChatTime(item.activityAt, resolvedLocale);
  const subtitle = formatSocialConversationSubtitle(item, L);
  const workingCatName = item.group?.working?.[0]?.catName?.trim() || "";
  const statusClass =
    item.friend?.status === "lan" || item.friend?.status === "relay"
      ? `is-${item.friend.status}`
      : item.group?.members.some((m) => m.deviceId === item.friendDeviceId && m.online)
        ? "is-relay"
        : "is-offline";
  const badge = renderChatBadge(item, L);

  return (
    <button
      type="button"
      data-topic-id={item.topicId || undefined}
      className={`social-chat-row${selected ? " is-selected" : ""}${!item.muted && (item.unread > 0 || item.hasAttention) ? " has-unread" : ""}`}
      onClick={() => {
        if (item.topicId) onSelectTopic(item.topicId);
      }}
      onContextMenu={
        item.topic && onOpenContextMenu ? (e) => onOpenContextMenu(e, item.topic!) : undefined
      }
    >
      {isDirect || !item.group ? (
        <HumanAvatar
          name={item.friend?.name || item.name}
          avatar={item.friend?.avatar || item.peerAvatar}
          size={36}
          fallbackInitial="?"
          badge={<span className={`friends-status-dot ${statusClass}`} />}
        />
      ) : (
        <GroupCollageAvatar group={item.group} />
      )}
      <span className="social-chat-row-body">
        <span className="social-chat-row-top">
          <span className="social-chat-row-name">{item.name}</span>
          {item.muted && <BellOff size={10.5} strokeWidth={1.9} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
          {item.pinned && (
            <Pin
              size={10.5}
              strokeWidth={1.9}
              className="social-chat-pin-ico"
              aria-label={L("已置顶", "Pinned")}
            />
          )}
          {timeText && <span className="social-chat-row-time">{timeText}</span>}
        </span>
        <span className="social-chat-row-sub">
          <span className="social-chat-row-prev">
            {item.isError && (
              <span className={`social-chat-tag ${item.muted ? "is-muted-attn" : "is-error"}`}>
                {L("[出错]", "[Error]")}
              </span>
            )}
            {!item.isError && item.isNeedsReply && (
              <span className={`social-chat-tag ${item.muted ? "is-muted-attn" : "is-attn"}`}>
                {L("[有人@我]", "[@Me]")}
              </span>
            )}
            {!item.isError && !item.isNeedsReply && item.isWorking && (
              <span className="social-chat-tag is-working">
                {workingCatName
                  ? L(`[${workingCatName} 干活中]`, `[${workingCatName} working]`)
                  : L("[干活中]", "[Working]")}
              </span>
            )}
            <span>{subtitle}</span>
          </span>
          {item.isWorking && <WorkingIndicator size={11} className="social-chat-working" />}
          {badge}
        </span>
      </span>
    </button>
  );
}

export function SocialChatsList({
  items,
  query,
  activeTopicId,
  hubAvailable,
  onSelectTopic,
  onOpenContextMenu,
  onGoToFriends,
  onOpenCreateGroup,
}: SocialChatsListProps) {
  const { L } = useI18n();
  const filtered = useMemo(
    () => filterMobileConversations(items, query),
    [items, query],
  );
  const sections = useMemo(
    () =>
      [
        { key: "pinned", label: L("置顶", "Pinned"), list: filtered.filter((x) => x.pinned) },
        { key: "recent", label: L("最近对话", "Recent"), list: filtered.filter((x) => !x.pinned) },
      ].filter((sec) => sec.list.length > 0),
    [filtered, L],
  );
  const showSectionHeads =
    sections.length > 1 || (sections.length === 1 && sections[0].key === "pinned");

  return (
    <div className="social-rail-scroll thin-scroll">
      {filtered.length === 0 ? (
        <div className="social-rail-empty is-centered">
          {items.length === 0 ? (
            <>
              <p className="social-rail-empty-text">
                {L("还没有好友对话或猫猫群", "No friend chats or cat groups yet")}
              </p>
              <div className="social-rail-empty-acts">
                <button type="button" className="btn subtle btn-sm" onClick={onGoToFriends}>
                  {L("去好友发消息", "Browse friends")}
                </button>
                {hubAvailable && onOpenCreateGroup && (
                  <button type="button" className="btn subtle btn-sm" onClick={onOpenCreateGroup}>
                    {L("发起猫猫群", "New group")}
                  </button>
                )}
              </div>
            </>
          ) : (
            <p className="social-rail-empty-text">
              {L("没有匹配的会话", "No matching conversations")}
            </p>
          )}
        </div>
      ) : (
        sections.map((sec) => (
          <div key={sec.key}>
            {showSectionHeads && (
              <div className="social-rail-sec">
                <span>{sec.label}</span>
                <span>{sec.list.length}</span>
              </div>
            )}
            {sec.list.map((item) => (
              <SocialChatRow
                key={item.key}
                item={item}
                selected={Boolean(activeTopicId && item.topicId === activeTopicId)}
                onSelectTopic={onSelectTopic}
                onOpenContextMenu={onOpenContextMenu}
              />
            ))}
          </div>
        ))
      )}
    </div>
  );
}
