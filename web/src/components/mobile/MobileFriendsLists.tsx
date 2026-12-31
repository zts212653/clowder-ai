import {
  AlertTriangle,
  Bell,
  BellOff,
  ChevronRight,
  Mail,
  MailOpen,
  Pin,
  PinOff,
  Plus,
  SlidersHorizontal,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  groupCatToAgent,
  type CatGroupView,
  type FriendView,
} from "../../lib/api";
import { effectiveReplyPolicy } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import {
  filterMobileFriends,
  formatSocialConversationSubtitle,
  formatWeChatTime,
  type MobileSocialConversationItem,
} from "../../lib/mobileFriends";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { ChatBubbleIcon } from "../../ui/ChatBubbleIcon";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatFriendStatusLabel } from "../FriendsView";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { MobileWxScrollSearch, useLongPress } from "./MobileWeChatChrome";

export function GroupCollageAvatar({ group }: { group: CatGroupView }) {
  const cats = group.members.flatMap((m) => m.cats).slice(0, 4);
  if (cats.length === 0) {
    return (
      <span className="m-wx-grp-collage is-single" aria-hidden="true">
        <Users size={18} strokeWidth={1.85} />
      </span>
    );
  }
  if (cats.length === 1) {
    return (
      <span className="m-wx-grp-collage is-single">
        <AgentAvatar
          agent={groupCatToAgent(cats[0])}
          size={AVATAR_SIZE.message}
          showHarnessCorner={false}
        />
      </span>
    );
  }
  return (
    <span className="m-wx-grp-collage">
      {cats.map((cat, idx) => (
        <span key={`${cat.id || cat.name}-${idx}`} className="m-wx-grp-cell">
          <AgentAvatar
            agent={groupCatToAgent(cat)}
            size={AVATAR_SIZE.compact}
            showHarnessCorner={false}
          />
        </span>
      ))}
    </span>
  );
}

function renderConversationBadge(
  item: MobileSocialConversationItem,
  L: (zh: string, en: string) => string,
) {
  if (item.muted) {
    if (item.isNeedsReply) {
      return (
        <span className="muted-badge" aria-label={L("有人 @ 我（已免打扰）", "@Me (muted)")}>
          @
        </span>
      );
    }
    if (item.pendingApprovals > 0) {
      return <span className="muted-badge is-pending">{item.pendingApprovals}</span>;
    }
    if (item.unread > 0 || item.isError) {
      return (
        <span
          className="muted-unread-dot"
          aria-label={L("有未读消息（已免打扰）", "Unread (muted)")}
        />
      );
    }
    return null;
  }
  const unreadText = item.unread > 99 ? "99+" : String(item.unread);
  if (item.isError) {
    return <span className="m-wx-badge is-error">{item.unread > 0 ? unreadText : "!"}</span>;
  }
  if (item.isNeedsReply) {
    return (
      <span className="m-wx-badge is-error">
        {item.unread > 0 ? unreadText : "@"}
      </span>
    );
  }
  if (item.pendingApprovals > 0) {
    return (
      <span className="m-wx-badge is-attention">
        {item.unread > 0 ? unreadText : item.pendingApprovals}
      </span>
    );
  }
  if (item.unread > 0) {
    return <span className="m-wx-badge">{unreadText}</span>;
  }
  return null;
}

function SocialStreamRow({
  item,
  L,
  resolvedLocale,
  onOpenConversation,
  onOpenActions,
  onStartLongPress,
  onClearLongPress,
  consumeLongPress,
}: {
  item: MobileSocialConversationItem;
  L: (zh: string, en: string) => string;
  resolvedLocale: "zh-CN" | "en";
  onOpenConversation: (item: MobileSocialConversationItem) => void;
  onOpenActions: (item: MobileSocialConversationItem) => void;
  onStartLongPress: (item: MobileSocialConversationItem) => void;
  onClearLongPress: () => void;
  consumeLongPress: () => boolean;
}) {
  const timeLabel = formatWeChatTime(item.activityAt, resolvedLocale);
  const subText = formatSocialConversationSubtitle(item, L);
  const workingCatName = item.group?.working?.[0]?.catName?.trim() || "";
  const unreadHighlight = !item.muted && (item.unread > 0 || item.hasAttention);

  return (
    <div
      className={`m-wx-row-wrap${item.pinned ? " is-pinned" : ""}${unreadHighlight ? " is-unread" : ""}`}
    >
      <button
        type="button"
        className="m-wx-row"
        onClick={() => {
          if (consumeLongPress()) return;
          onOpenConversation(item);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenActions(item);
        }}
        onTouchStart={() => onStartLongPress(item)}
        onTouchEnd={onClearLongPress}
        onTouchMove={onClearLongPress}
        onTouchCancel={onClearLongPress}
      >
        {item.kind === "group" && item.group && !item.isDirect ? (
          <GroupCollageAvatar group={item.group} />
        ) : (
          <HumanAvatar
            name={item.name}
            avatar={item.friend?.avatar || item.peerAvatar}
            size={46}
            fallbackInitial="?"
          />
        )}
        <span className="m-wx-row-body">
          <span className="m-wx-row-top">
            <span className="m-wx-row-name-wrap">
              {item.pinned && (
                <Pin size={11.5} className="m-wx-pin-ico" aria-label={L("已置顶", "Pinned")} />
              )}
              <span className="m-wx-row-name">{item.name}</span>
              {item.muted && (
                <BellOff
                  size={11.5}
                  className="muted-ico"
                  aria-label={L("已开启消息免打扰", "Muted")}
                />
              )}
            </span>
            {timeLabel && <span className="m-wx-time">{timeLabel}</span>}
          </span>
          <span className="m-wx-row-bottom">
            <span className="m-wx-row-sub">
              {item.isError && (
                <span className="m-wx-sub-tag is-err">{L("[出错]", "[Error]")}</span>
              )}
              {!item.isError && item.isNeedsReply && (
                <span className="m-wx-sub-tag is-err">{L("[有人@我]", "[@Me]")}</span>
              )}
              {!item.isError && !item.isNeedsReply && item.isWorking && (
                <span className="m-wx-sub-tag is-work">
                  {workingCatName
                    ? L(`[${workingCatName} 干活中]`, `[${workingCatName} working]`)
                    : L("[干活中]", "[Working]")}
                </span>
              )}
              <span>{subText}</span>
            </span>
            <span className="m-wx-tail">
              {item.isWorking && <WorkingIndicator size={11} />}
              {renderConversationBadge(item, L)}
            </span>
          </span>
        </span>
      </button>
    </div>
  );
}

export function MobileChatsStream({
  items,
  L,
  resolvedLocale,
  onOpenSearch,
  onOpenConversation,
  onOpenActions,
  onOpenContactsTab,
}: {
  items: MobileSocialConversationItem[];
  L: (zh: string, en: string) => string;
  resolvedLocale: "zh-CN" | "en";
  onOpenSearch: () => void;
  onOpenConversation: (item: MobileSocialConversationItem) => void;
  onOpenActions: (item: MobileSocialConversationItem) => void;
  onOpenContactsTab: () => void;
}) {
  const lp = useLongPress(onOpenActions);

  return (
    <div className="m-wx-stream">
      <MobileWxScrollSearch L={L} onOpen={onOpenSearch} />
      {items.length === 0 ? (
        <div className="m-bs-empty">
          <div className="m-fr-empty-stack">
            <span>{L("还没有活跃的群聊或好友对话", "No active friend chats or groups yet")}</span>
            <button type="button" className="btn subtle btn-sm" onClick={onOpenContactsTab}>
              {L("去通讯录发消息", "Browse contacts")}
            </button>
          </div>
        </div>
      ) : (
        items.map((item) => (
          <SocialStreamRow
            key={item.key}
            item={item}
            L={L}
            resolvedLocale={resolvedLocale}
            onOpenConversation={onOpenConversation}
            onOpenActions={onOpenActions}
            onStartLongPress={lp.start}
            onClearLongPress={lp.clear}
            consumeLongPress={lp.consume}
          />
        ))
      )}
    </div>
  );
}

export function MobileFriendsSearchResults({
  conversations,
  friends,
  query,
  L,
  resolvedLocale,
  onOpenConversation,
  onOpenFriendDrawer,
}: {
  conversations: MobileSocialConversationItem[];
  friends: FriendView[];
  query: string;
  L: (zh: string, en: string) => string;
  resolvedLocale: "zh-CN" | "en";
  onOpenConversation: (item: MobileSocialConversationItem) => void;
  onOpenFriendDrawer: (deviceId: string) => void;
}) {
  const matchedFriends = filterMobileFriends(friends, query, false);
  const noop = () => {};
  const noLong = () => false;

  if (conversations.length === 0 && matchedFriends.length === 0) {
    return (
      <div className="m-wx-stream">
        <div className="m-bs-empty">{L("没有匹配的会话或好友", "No matching chats or friends")}</div>
      </div>
    );
  }

  return (
    <div className="m-wx-stream">
      {conversations.length > 0 && (
        <>
          <div className="m-wx-sec-hd">
            <span>{L("会话", "Chats")}</span>
            <span>{conversations.length}</span>
          </div>
          {conversations.map((item) => (
            <SocialStreamRow
              key={item.key}
              item={item}
              L={L}
              resolvedLocale={resolvedLocale}
              onOpenConversation={onOpenConversation}
              onOpenActions={noop}
              onStartLongPress={noop}
              onClearLongPress={noop}
              consumeLongPress={noLong}
            />
          ))}
        </>
      )}
      {matchedFriends.length > 0 && (
        <>
          <div className="m-wx-sec-hd">
            <span>{L("好友与权限", "Friends & permissions")}</span>
            <span>{matchedFriends.length}</span>
          </div>
          <div className="m-wx-dir-group">
            {matchedFriends.map((f) => {
              const status = formatFriendStatusLabel(f.status, f.latencyMs, L);
              const cats = f.cats.map((c) => c.name).slice(0, 2).join("、");
              return (
                <button
                  key={f.deviceId}
                  type="button"
                  className="m-wx-dir-row"
                  onClick={() => onOpenFriendDrawer(f.deviceId)}
                >
                  <HumanAvatar
                    name={f.name}
                    avatar={f.avatar}
                    size={40}
                    fallbackInitial="?"
                    badge={
                      <span
                        className={`m-fr-status-dot${f.status !== "offline" ? " is-online" : ""}`}
                      />
                    }
                  />
                  <span className="m-wx-dir-body">
                    <span className="m-wx-dir-name">
                      <span>{f.name}</span>
                    </span>
                    <span className="m-wx-dir-sub">
                      {status}
                      {cats ? ` · ${cats}` : ""}
                    </span>
                  </span>
                  <ChevronRight size={15} className="m-wx-dir-chev" />
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

export function MobileContactsDirectory({
  friends,
  groupsCount,
  incomingCount,
  firstRequesterName,
  myName,
  myAvatar,
  exposedCatCount,
  autoOnly,
  openingDeviceId,
  L,
  onToggleAutoOnly,
  onOpenRequestsDrawer,
  onOpenGroupsDrawer,
  onOpenMyCardDrawer,
  onOpenFriendDrawer,
  onOpenFriendChat,
}: {
  friends: FriendView[];
  groupsCount: number;
  incomingCount: number;
  firstRequesterName: string;
  myName: string;
  myAvatar: string;
  exposedCatCount: number;
  autoOnly: boolean;
  openingDeviceId: string | null;
  L: (zh: string, en: string) => string;
  onToggleAutoOnly: () => void;
  onOpenRequestsDrawer: () => void;
  onOpenGroupsDrawer: () => void;
  onOpenMyCardDrawer: () => void;
  onOpenFriendDrawer: (deviceId: string) => void;
  onOpenFriendChat: (deviceId: string) => void;
}) {
  const autoCount = friends.filter((f) => effectiveReplyPolicy(f.replyPolicy) === "auto").length;
  const activeAutoOnly = autoOnly && autoCount > 0;
  const visible = filterMobileFriends(friends, "", activeAutoOnly);

  return (
    <div className="m-wx-dir-scroll">
      <div className="m-wx-dir-group">
        <button type="button" className="m-wx-dir-row" onClick={onOpenRequestsDrawer}>
          <span className="m-wx-dir-ico is-amber">
            <UserPlus size={18} strokeWidth={1.9} />
          </span>
          <span className="m-wx-dir-body">
            <span className="m-wx-dir-name">
              <span>{L("新的朋友", "New Friends")}</span>
            </span>
            <span className="m-wx-dir-sub">
              {incomingCount > 0 && firstRequesterName
                ? L(`${firstRequesterName} 请求加你为好友`, `${firstRequesterName} sent a friend request`)
                : L("好友申请与敲门记录", "Friend requests & knocks")}
            </span>
          </span>
          {incomingCount > 0 ? (
            <span className="m-wx-badge is-error">{incomingCount}</span>
          ) : (
            <ChevronRight size={15} className="m-wx-dir-chev" />
          )}
        </button>

        <button type="button" className="m-wx-dir-row" onClick={onOpenGroupsDrawer}>
          <span className="m-wx-dir-ico is-green">
            <Users size={18} strokeWidth={1.9} />
          </span>
          <span className="m-wx-dir-body">
            <span className="m-wx-dir-name">
              <span>{L("猫猫群", "Cat Groups")}</span>
            </span>
            <span className="m-wx-dir-sub">
              {groupsCount > 0
                ? L(`${groupsCount} 个端到端加密群聊`, `${groupsCount} E2EE cat groups`)
                : L("拉一个端到端加密猫猫群", "Start an E2EE cat group")}
            </span>
          </span>
          <ChevronRight size={15} className="m-wx-dir-chev" />
        </button>

        <button type="button" className="m-wx-dir-row" onClick={onOpenMyCardDrawer}>
          <HumanAvatar name={myName} avatar={myAvatar} size={40} />
          <span className="m-wx-dir-body">
            <span className="m-wx-dir-name">
              <span>{L("我的名片与接待猫", "My Card & Reception Cats")}</span>
            </span>
            <span className="m-wx-dir-sub">
              {L(`已开放 ${exposedCatCount} 只猫 · 名片设置`, `${exposedCatCount} exposed cats · card settings`)}
            </span>
          </span>
          <ChevronRight size={15} className="m-wx-dir-chev" />
        </button>
      </div>

      <div className="m-wx-sec-hd">
        <span>{L(`全部好友 · ${friends.length}`, `All Friends · ${friends.length}`)}</span>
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
        <div className="m-wx-dir-group">
          <div className="m-bs-empty">
            {L("还没有好友，请在电脑端猫友页添加好友", "No friends yet — add friends from desktop")}
          </div>
        </div>
      ) : (
        <div className="m-wx-dir-group">
          {visible.map((f) => {
            const isAuto = effectiveReplyPolicy(f.replyPolicy) === "auto";
            const status = formatFriendStatusLabel(f.status, f.latencyMs, L);
            const cats = f.cats.map((c) => c.name).slice(0, 2).join("、");
            const suffix =
              f.cats.length > 2 ? L(` 等 ${f.cats.length} 猫`, ` +${f.cats.length - 2}`) : "";
            return (
              <div key={f.deviceId} className="m-wx-dir-row m-wx-dir-row-split">
                <button
                  type="button"
                  className="m-wx-dir-row-main"
                  onClick={() => onOpenFriendDrawer(f.deviceId)}
                >
                  <HumanAvatar
                    name={f.name}
                    avatar={f.avatar}
                    size={40}
                    fallbackInitial="?"
                    badge={
                      <span
                        className={`m-fr-status-dot${f.status !== "offline" ? " is-online" : ""}`}
                      />
                    }
                  />
                  <span className="m-wx-dir-body">
                    <span className="m-wx-dir-name">
                      <span>{f.name}</span>
                      {f.muted && (
                        <BellOff
                          size={11.5}
                          className="muted-ico"
                          aria-label={L("已开启消息免打扰", "Muted")}
                        />
                      )}
                      {isAuto && (
                        <span className="m-fr-auto-mark" aria-label={L("自动放行", "Automatic")}>
                          <AlertTriangle size={12.5} strokeWidth={2.05} />
                        </span>
                      )}
                    </span>
                    <span className="m-wx-dir-sub">
                      {status}
                      {cats ? ` · ${cats}${suffix}` : ""}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="m-wx-dir-chat-btn"
                  disabled={openingDeviceId === f.deviceId}
                  aria-label={L(`打开与 ${f.name} 的对话`, `Chat with ${f.name}`)}
                  onClick={() => onOpenFriendChat(f.deviceId)}
                >
                  <ChatBubbleIcon size={16} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MobileGroupsList({
  groups,
  conversationsByGroupId,
  hubAvailable,
  L,
  onOpenGroupChat,
  onOpenGroupDrawer,
  onOpenCreateGroup,
}: {
  groups: CatGroupView[];
  conversationsByGroupId: ReadonlyMap<string, MobileSocialConversationItem>;
  hubAvailable: boolean;
  L: (zh: string, en: string) => string;
  onOpenGroupChat: (topicId: string) => void;
  onOpenGroupDrawer: (groupId: string) => void;
  onOpenCreateGroup: () => void;
}) {
  if (groups.length === 0) {
    return (
      <div className="m-bs-group">
        <div className="m-bs-empty">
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
        </div>
      </div>
    );
  }

  return (
    <div className="m-bs-group">
      {groups.map((g, idx) => {
        const conv = conversationsByGroupId.get(g.id);
        const catNames = g.members
          .flatMap((m) => m.cats.map((c) => c.name))
          .slice(0, 3)
          .join("、");
        return (
          <div key={g.id}>
            {idx > 0 && <div className="m-bs-div" />}
            <div className="m-wx-dir-row m-wx-dir-row-split">
              <button
                type="button"
                className="m-wx-dir-row-main"
                onClick={() => (g.topicId ? onOpenGroupChat(g.topicId) : onOpenGroupDrawer(g.id))}
              >
                <GroupCollageAvatar group={g} />
                <span className="m-wx-dir-body">
                  <span className="m-wx-dir-name">
                    {conv?.pinned && <Pin size={11.5} className="m-wx-pin-ico" />}
                    <span>{g.name}</span>
                    {conv?.muted && (
                      <BellOff
                        size={11.5}
                        className="muted-ico"
                        aria-label={L("已开启消息免打扰", "Muted")}
                      />
                    )}
                  </span>
                  <span className="m-wx-dir-sub">
                    {L(`${g.members.length} 人`, `${g.members.length} members`)}
                    {catNames ? ` · ${catNames}` : ""}
                  </span>
                </span>
                {conv && renderConversationBadge(conv, L)}
              </button>
              <button
                type="button"
                className="m-wx-ico-btn"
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

export function MobileConversationActionSheet({
  item,
  busy,
  onClose,
  onTogglePin,
  onToggleMute,
  onToggleRead,
  onOpenSettings,
}: {
  item: MobileSocialConversationItem | null;
  busy: boolean;
  onClose: () => void;
  onTogglePin: (item: MobileSocialConversationItem) => void;
  onToggleMute: (item: MobileSocialConversationItem) => void;
  onToggleRead: (item: MobileSocialConversationItem) => void;
  onOpenSettings: (item: MobileSocialConversationItem) => void;
}) {
  const { L } = useI18n();
  const canPinOrRead = Boolean(item?.topicId);
  const canMute = Boolean(item?.topicId || item?.friendDeviceId);
  const hasSettings = Boolean(item?.group || item?.friend);
  return (
    <MobileBottomSheet
      open={Boolean(item)}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("会话操作", "Conversation actions")}
      header={
        <>
          <h3>{item?.name ?? ""}</h3>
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
          {canMute && (
            <>
              {canPinOrRead && <div className="m-bs-div" />}
              <button type="button" className="m-bs-row" disabled={busy} onClick={() => onToggleMute(item)}>
                <span className="m-bs-row-ico">
                  {item.muted ? <Bell size={15} /> : <BellOff size={15} />}
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {item.muted
                      ? L("取消消息免打扰", "Unmute notifications")
                      : L("消息免打扰", "Mute notifications")}
                  </span>
                  <span className="m-bs-row-sub">
                    {item.muted
                      ? L("恢复未读红数与提醒", "Restore unread counts and alerts")
                      : L(
                          "静音并隐藏全局红数，待审批与 @ 仍保留",
                          "Hide alerts & global badges; keep approvals and @mentions",
                        )}
                  </span>
                </span>
              </button>
            </>
          )}
          {hasSettings && (
            <>
              {(canPinOrRead || canMute) && <div className="m-bs-div" />}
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
