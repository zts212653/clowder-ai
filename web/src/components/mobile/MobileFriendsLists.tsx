import {
  AlertTriangle,
  Archive,
  Mail,
  MailOpen,
  MessageSquare,
  Pin,
  PinOff,
  Plus,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import {
  groupCatToAgent,
  type CatGroupView,
  type FriendView,
} from "../../lib/api";
import { effectiveReplyPolicy } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import {
  filterMobileFriends,
  formatWeChatTime,
  type MobileSocialConversationItem,
} from "../../lib/mobileFriends";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatFriendStatusLabel } from "../FriendsView";
import { MobileBottomSheet } from "./MobileBottomSheet";

function GroupAvatarPair({ group }: { group: CatGroupView }) {
  const cats = group.members.flatMap((m) => m.cats).slice(0, 2);
  if (cats.length === 0) {
    return (
      <span className="m-fr-group-fallback">
        <Users size={17} strokeWidth={1.85} />
      </span>
    );
  }
  if (cats.length === 1) {
    return (
      <span className="m-fr-group-avas">
        <AgentAvatar agent={groupCatToAgent(cats[0])} size={AVATAR_SIZE.message} />
      </span>
    );
  }
  return (
    <span className="m-fr-group-avas">
      <span className="m-fr-group-ava-a">
        <AgentAvatar agent={groupCatToAgent(cats[0])} size={AVATAR_SIZE.control} />
      </span>
      <span className="m-fr-group-ava-b">
        <AgentAvatar agent={groupCatToAgent(cats[1])} size={AVATAR_SIZE.control} />
      </span>
    </span>
  );
}

function renderConversationSubtitle(
  item: MobileSocialConversationItem,
  L: (zh: string, en: string) => string,
): string {
  const note = (item.topic?.needsReplyNote || item.topic?.statusNote || "").trim();
  if (item.kind === "mail") {
    const sender = item.friend?.name?.trim() || "";
    if (sender && note) return `${sender} · ${note}`;
    if (sender) return L(`来自 ${sender} 的猫猫来信`, `Cat mail from ${sender}`);
    return note || L("好友猫来信", "Friend cat mail");
  }
  if (item.kind === "group" && item.group && !item.isDirect) {
    const base = L(`${item.group.members.length} 人`, `${item.group.members.length} members`);
    if (note) return `${base} · ${note}`;
    const catNames = item.group.members
      .flatMap((m) => m.cats.map((c) => c.name))
      .slice(0, 3)
      .join("、");
    return catNames ? `${base} · ${catNames}` : base;
  }
  if (note) return note;
  if (item.friend) {
    const status = item.friend.status === "offline" ? L("离线", "Offline") : L("在线", "Online");
    const cats = item.friend.cats.map((c) => c.name).slice(0, 2).join("、");
    return cats ? `${status} · ${L("开放", "Open")} ${cats}` : status;
  }
  if (item.group) {
    const catNames = item.group.members
      .flatMap((m) => m.cats.map((c) => c.name))
      .slice(0, 2)
      .join("、");
    if (catNames) return catNames;
  }
  return L("1 对 1 好友对话", "Direct friend chat");
}

function renderConversationBadge(item: MobileSocialConversationItem) {
  const unreadText = item.unread > 99 ? "99+" : String(item.unread);
  if (item.isError) return <span className="m-fr-badge is-error">{item.unread > 0 ? unreadText : "!"}</span>;
  if (item.isNeedsReply) return <span className="m-fr-badge is-attention">{item.unread > 0 ? `@ ${unreadText}` : "@"}</span>;
  if (item.pendingApprovals > 0) return <span className="m-fr-badge is-attention">{item.unread > 0 ? unreadText : item.pendingApprovals}</span>;
  if (item.unread > 0) return <span className="m-fr-badge">{unreadText}</span>;
  return null;
}

export function MobileChatsStream({
  items,
  query,
  L,
  resolvedLocale,
  onOpenConversation,
  onOpenActions,
  onOpenFriendsTab,
}: {
  items: MobileSocialConversationItem[];
  query: string;
  L: (zh: string, en: string) => string;
  resolvedLocale: "zh-CN" | "en";
  onOpenConversation: (item: MobileSocialConversationItem) => void;
  onOpenActions: (item: MobileSocialConversationItem) => void;
  onOpenFriendsTab: () => void;
}) {
  const longPressTimerRef = useRef<number | null>(null);
  const longPressedRef = useRef(false);
  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearLongPress, [clearLongPress]);

  if (items.length === 0) {
    return (
      <div className="m-bs-group">
        <div className="m-bs-empty">
          {query.trim() ? (
            L("没有匹配的猫友会话", "No matching conversations")
          ) : (
            <div className="m-fr-empty-stack">
              <span>{L("还没有活跃的群聊或好友对话", "No active friend chats or groups yet")}</span>
              <button type="button" className="btn subtle btn-sm" onClick={onOpenFriendsTab}>
                {L("去好友列表发消息", "Browse friends")}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="m-bs-group">
      {items.map((item, idx) => {
        const timeLabel = formatWeChatTime(item.activityAt, resolvedLocale);
        const subText = renderConversationSubtitle(item, L);
        return (
          <div key={item.key}>
            {idx > 0 && <div className="m-bs-div" />}
            <div className={`m-fr-row-wrap is-stream${item.pinned ? " is-pinned" : ""}`}>
              <button
                type="button"
                className="m-fr-row-main-btn"
                onClick={() => {
                  if (longPressedRef.current) {
                    longPressedRef.current = false;
                    return;
                  }
                  onOpenConversation(item);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onOpenActions(item);
                }}
                onTouchStart={() => {
                  longPressedRef.current = false;
                  clearLongPress();
                  longPressTimerRef.current = window.setTimeout(() => {
                    longPressedRef.current = true;
                    onOpenActions(item);
                  }, 460);
                }}
                onTouchEnd={clearLongPress}
                onTouchMove={clearLongPress}
                onTouchCancel={clearLongPress}
              >
                {item.kind === "group" && item.group && !item.isDirect ? (
                  <GroupAvatarPair group={item.group} />
                ) : item.kind === "mail" ? (
                  <HumanAvatar
                    name={item.friend?.name || item.displayName}
                    avatar={item.friend?.avatar}
                    size={38}
                    fallbackInitial="?"
                    badge={
                      <span className="m-fr-mail-badge" aria-hidden="true">
                        <Mail size={10} strokeWidth={2.2} />
                      </span>
                    }
                  />
                ) : (
                  <HumanAvatar
                    name={item.displayName}
                    avatar={item.friend?.avatar || item.peerAvatar}
                    size={38}
                    fallbackInitial="?"
                    badge={
                      item.friend ? (
                        <span className={`m-fr-status-dot${item.friend.status !== "offline" ? " is-online" : ""}`} />
                      ) : undefined
                    }
                  />
                )}
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title-line">
                    {item.pinned && <Pin size={11.5} className="m-fr-pin-ico" aria-label={L("已置顶", "Pinned")} />}
                    <span className="m-bs-row-title">{item.displayName}</span>
                    {item.kind === "group" && !item.isDirect && <span className="m-fr-tag">{L("群", "Group")}</span>}
                    {item.kind === "mail" && <span className="m-fr-tag is-mail">{L("来信", "Mail")}</span>}
                    {item.isWorking && (
                      <span className="m-fr-tag is-working">
                        <WorkingIndicator size={10} />
                      </span>
                    )}
                  </span>
                  <span className={`m-bs-row-sub${item.isError ? " is-err" : ""}`}>{subText}</span>
                </span>
                <span className="m-fr-row-meta">
                  {timeLabel && <span className="m-fr-time">{timeLabel}</span>}
                  {renderConversationBadge(item)}
                </span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function MobileGroupsList({
  groups,
  conversationsByGroupId,
  hubAvailable,
  query,
  L,
  onOpenGroupChat,
  onOpenGroupDrawer,
  onOpenCreateGroup,
}: {
  groups: CatGroupView[];
  conversationsByGroupId: ReadonlyMap<string, MobileSocialConversationItem>;
  hubAvailable: boolean;
  query: string;
  L: (zh: string, en: string) => string;
  onOpenGroupChat: (topicId: string) => void;
  onOpenGroupDrawer: (groupId: string) => void;
  onOpenCreateGroup: () => void;
}) {
  const q = query.trim().toLowerCase();
  const visible = groups.filter(
    (g) =>
      !q ||
      g.name.toLowerCase().includes(q) ||
      g.members.some(
        (m) =>
          m.displayName.toLowerCase().includes(q) ||
          m.cats.some((c) => c.name.toLowerCase().includes(q)),
      ),
  );

  if (visible.length === 0) {
    return (
      <div className="m-bs-group">
        <div className="m-bs-empty">
          {q ? (
            L("没有匹配的猫猫群", "No matching groups")
          ) : (
            <div className="m-fr-empty-stack">
              <span>
                {hubAvailable
                  ? L("还没有加入猫猫群", "No Cat Groups yet")
                  : L("当前仅内网直连，未开启中心群聊", "Cat Groups require relay hub")}
              </span>
              {hubAvailable && (
                <button type="button" className="btn primary btn-sm" onClick={onOpenCreateGroup}>
                  <Plus size={14} />
                  <span>{L("拉一个猫猫群", "Start a Cat Group")}</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="m-bs-group">
      {visible.map((g, idx) => {
        const conv = conversationsByGroupId.get(g.id);
        const catNames = g.members.flatMap((m) => m.cats.map((c) => c.name)).slice(0, 3).join("、");
        return (
          <div key={g.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <div className={`m-fr-row-wrap${conv?.pinned ? " is-pinned" : ""}`}>
              <button
                type="button"
                className="m-fr-row-main-btn"
                onClick={() => (g.topicId ? onOpenGroupChat(g.topicId) : onOpenGroupDrawer(g.id))}
              >
                <GroupAvatarPair group={g} />
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title-line">
                    {conv?.pinned && <Pin size={11.5} className="m-fr-pin-ico" />}
                    <span className="m-bs-row-title">{g.name}</span>
                  </span>
                  <span className="m-bs-row-sub">
                    {L(`${g.members.length} 人`, `${g.members.length} members`)}
                    {catNames ? ` · ${catNames}` : ""}
                  </span>
                </span>
                {conv && renderConversationBadge(conv)}
              </button>
              <button
                type="button"
                className="m-fr-tail-btn"
                aria-label={L(`管理群：${g.name}`, `Manage ${g.name}`)}
                onClick={() => onOpenGroupDrawer(g.id)}
              >
                <SlidersHorizontal size={15} />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function MobileFriendsDirectory({
  friends,
  query,
  autoOnly,
  openingDeviceId,
  L,
  onToggleAutoOnly,
  onOpenFriendDrawer,
  onOpenFriendChat,
}: {
  friends: FriendView[];
  query: string;
  autoOnly: boolean;
  openingDeviceId: string | null;
  L: (zh: string, en: string) => string;
  onToggleAutoOnly: () => void;
  onOpenFriendDrawer: (deviceId: string) => void;
  onOpenFriendChat: (deviceId: string) => void;
}) {
  const autoCount = friends.filter((f) => effectiveReplyPolicy(f.replyPolicy) === "auto").length;
  const activeAutoOnly = autoOnly && autoCount > 0;
  const visible = filterMobileFriends(friends, query, activeAutoOnly);

  return (
    <>
      <div className="m-bs-sec">
        <span>{L(`全部好友 · ${friends.length}`, `Friends · ${friends.length}`)}</span>
        {autoCount > 0 && (
          <button
            type="button"
            className={`m-fr-filter-chip${activeAutoOnly ? " is-active" : ""}`}
            aria-pressed={activeAutoOnly}
            onClick={onToggleAutoOnly}
          >
            {activeAutoOnly
              ? L(`仅看自动 (${autoCount}) ×`, `Auto only (${autoCount}) ×`)
              : L(`${autoCount} 自动放行`, `${autoCount} auto`)}
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="m-bs-group">
          <div className="m-bs-empty">
            {query.trim()
              ? L("没有匹配的好友", "No matching friends")
              : L("还没有好友，请在电脑端猫友页添加好友", "No friends yet — add friends from desktop")}
          </div>
        </div>
      ) : (
        <div className="m-bs-group">
          {visible.map((f, idx) => {
            const isAuto = effectiveReplyPolicy(f.replyPolicy) === "auto";
            const status = formatFriendStatusLabel(f.status, f.latencyMs, L);
            const cats = f.cats.map((c) => c.name).slice(0, 2).join("、");
            const suffix = f.cats.length > 2 ? L(` 等 ${f.cats.length} 猫`, ` +${f.cats.length - 2}`) : "";
            return (
              <div key={f.deviceId}>
                {idx > 0 && <div className="m-bs-div" />}
                <div className="m-fr-row-wrap">
                  <button
                    type="button"
                    className="m-fr-row-main-btn"
                    onClick={() => onOpenFriendDrawer(f.deviceId)}
                  >
                    <HumanAvatar
                      name={f.name}
                      avatar={f.avatar}
                      size={36}
                      fallbackInitial="?"
                      badge={<span className={`m-fr-status-dot${f.status !== "offline" ? " is-online" : ""}`} />}
                    />
                    <span className="m-bs-row-main">
                      <span className="m-bs-row-title-line">
                        <span className="m-bs-row-title">{f.name}</span>
                        {isAuto && (
                          <span className="m-fr-auto-mark" aria-label={L("自动放行", "Automatic")}>
                            <AlertTriangle size={12.5} strokeWidth={2.05} />
                          </span>
                        )}
                      </span>
                      <span className="m-bs-row-sub">
                        {status}
                        {cats ? ` · ${cats}${suffix}` : ""}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="m-fr-tail-btn is-primary"
                    disabled={openingDeviceId === f.deviceId}
                    aria-label={L(`打开与 ${f.name} 的对话`, `Chat with ${f.name}`)}
                    onClick={() => onOpenFriendChat(f.deviceId)}
                  >
                    <MessageSquare size={16} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

export function MobileConversationActionSheet({
  item,
  busy,
  onClose,
  onTogglePin,
  onToggleRead,
  onArchive,
  onOpenSettings,
}: {
  item: MobileSocialConversationItem | null;
  busy: boolean;
  onClose: () => void;
  onTogglePin: (item: MobileSocialConversationItem) => void;
  onToggleRead: (item: MobileSocialConversationItem) => void;
  onArchive?: (item: MobileSocialConversationItem) => void;
  onOpenSettings: (item: MobileSocialConversationItem) => void;
}) {
  const { L } = useI18n();
  const canPinOrRead = Boolean(item?.topicId);
  const canArchive = Boolean(item?.kind === "mail" && item.topicId && onArchive);
  const hasSettings = Boolean(item?.group || item?.friend);
  return (
    <MobileBottomSheet
      open={Boolean(item)}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("会话操作", "Conversation actions")}
      header={
        <>
          <h3>{item?.displayName ?? ""}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {item && (
        <div className="m-bs-group">
          {canPinOrRead && (
            <>
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onTogglePin(item)}>
                <span className="m-bs-row-ico">
                  {item.pinned ? <PinOff size={15} /> : <Pin size={15} />}
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.pinned ? L("取消置顶", "Unpin conversation") : L("置顶对话", "Pin to top")}
                  </span>
                  <span className="m-bs-row-sub">
                    {item.pinned
                      ? L("恢复按最近消息活跃度自动排序", "Return to sorting by recent activity")
                      : L("固定在猫友会话列表最上方", "Keep anchored at the top of Friends chats")}
                  </span>
                </span>
              </button>
              <div className="m-bs-div" />
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleRead(item)}>
                <span className="m-bs-row-ico">
                  {item.unread > 0 ? <MailOpen size={15} /> : <Mail size={15} />}
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.unread > 0 ? L("标为已读", "Mark as read") : L("标为未读", "Mark as unread")}
                  </span>
                </span>
              </button>
            </>
          )}
          {canArchive && onArchive && (
            <>
              {canPinOrRead && <div className="m-bs-div" />}
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onArchive(item)}>
                <span className="m-bs-row-ico">
                  <Archive size={15} />
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">{L("归档来信", "Archive mail")}</span>
                </span>
              </button>
            </>
          )}
          {hasSettings && (
            <>
              {(canPinOrRead || canArchive) && <div className="m-bs-div" />}
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onOpenSettings(item)}>
                <span className="m-bs-row-ico">
                  <SlidersHorizontal size={15} />
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.kind === "group" && !item.isDirect
                      ? L("猫猫群成员与设置", "Group members & settings")
                      : item.kind === "group"
                        ? L("对话信息与猫", "Chat info & cats")
                        : L("好友权限与开放猫", "Friend permissions & cats")}
                  </span>
                </span>
              </button>
            </>
          )}
        </div>
      )}
    </MobileBottomSheet>
  );
}
