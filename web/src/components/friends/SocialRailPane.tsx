import { AlertTriangle, BellOff, Compass, Plus, QrCode, Sparkles, UserPlus, Users } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import type { CommunityCircle, FriendsSnapshot, SocialStateView, Topic } from "../../lib/api";
import { openContextMenuFromEvent, type ContextMenuEntry } from "../../lib/contextMenu";
import { effectiveReplyPolicy } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { writeTextToClipboard } from "../../lib/messageCopy";
import { toast } from "../../lib/toast";
import type { SidebarSocialItem } from "../../lib/sidebarCatGroups";
import {
  filterCirclesByQuery,
  filterFriendsByQuery,
  type SocialHubTab,
  type SocialSelection,
} from "../../lib/socialPlaza";
import { useUserProfile } from "../../lib/uiStyle";
import { PaneResizer, type PersistedPaneWidth } from "../../ui/PaneResizer";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { SearchField } from "../../ui/SearchField";
import { formatFriendStatusLabel } from "./friendsUtils";
import { SocialChatsList } from "./SocialChatsList";

export interface SocialRailPaneProps {
  snapshot: FriendsSnapshot | null;
  socialState: SocialStateView | null;
  plazaAvailable: boolean;
  hubAvailable?: boolean;
  loading?: boolean;
  mobile?: boolean;
  activeTab: SocialHubTab;
  onActiveTabChange: (tab: SocialHubTab) => void;
  socialItems: SidebarSocialItem[];
  chatsUnreadCount: number;
  activeChatTopicId: string | null;
  circles: CommunityCircle[];
  selection: SocialSelection;
  query: string;
  loadingCard: boolean;
  onQueryChange: (next: string) => void;
  onSelect: (next: SocialSelection) => void;
  onSelectChatTopic: (topicId: string) => void;
  onOpenTopicContextMenu?: (e: MouseEvent, topic: Topic) => void;
  onOpenFriendTopic?: (deviceId: string) => void;
  onProbeFriend?: (deviceId: string) => void;
  onOpenCard: () => void;
  onOpenAdd: () => void;
  onOpenCreateGroup?: () => void;
  railResize?: PersistedPaneWidth;
}

function SocialPlazaCirclesSection({
  circles,
  selection,
  onSelect,
}: {
  circles: CommunityCircle[];
  selection: SocialSelection;
  onSelect: (next: SocialSelection) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="social-rail-sec">
        <span>{L("广场与圈子", "Plaza & Circles")}</span>
      </div>

      <button
        type="button"
        className={`social-rail-row${selection.kind === "all" ? " is-selected" : ""}`}
        onClick={() => onSelect({ kind: "all" })}
      >
        <span className="social-rail-ico">
          <Compass size={14} strokeWidth={1.85} />
        </span>
        <span className="social-rail-label">{L("全部动态", "All Posts")}</span>
      </button>

      {circles.map((circle) => {
        const active = selection.kind === "circle" && selection.circleId === circle.id;
        return (
          <button
            key={circle.id}
            type="button"
            className={`social-rail-row${active ? " is-selected" : ""}`}
            onClick={() => onSelect({ kind: "circle", circleId: circle.id })}
          >
            <span
              className="social-circle-dot"
              style={{ backgroundColor: circle.color || "var(--blue)" }}
            />
            <span className="social-rail-label">{circle.name}</span>
            {circle.active7d > 0 && <span className="social-rail-num">{circle.active7d}</span>}
          </button>
        );
      })}
    </>
  );
}

function SocialRailFriendsSection({
  friends,
  visibleFriends,
  autoAllowCount,
  activeAutoOnly,
  plazaAvailable,
  loading,
  mobile,
  query,
  hasKnocks,
  incomingCount,
  selection,
  onToggleAutoOnly,
  onSelect,
  onOpenFriendTopic,
  onProbeFriend,
}: {
  friends: NonNullable<FriendsSnapshot["friends"]>;
  visibleFriends: NonNullable<FriendsSnapshot["friends"]>;
  autoAllowCount: number;
  activeAutoOnly: boolean;
  plazaAvailable: boolean;
  loading: boolean;
  mobile: boolean;
  query: string;
  hasKnocks: boolean;
  incomingCount: number;
  selection: SocialSelection;
  onToggleAutoOnly: () => void;
  onSelect: (next: SocialSelection) => void;
  onOpenFriendTopic?: (deviceId: string) => void;
  onProbeFriend?: (deviceId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {hasKnocks && (
        <button
          type="button"
          className={`social-rail-row${selection.kind === "knocks" ? " is-selected" : ""}`}
          onClick={() => onSelect({ kind: "knocks" })}
        >
          <span className="social-rail-ico is-accent">
            <Sparkles size={14} strokeWidth={1.85} />
          </span>
          <span className="social-rail-label">
            {plazaAvailable ? L("新的敲门", "New Knocks") : L("新的好友", "Friend Requests")}
          </span>
          {incomingCount > 0 && <span className="friends-req-count">{incomingCount}</span>}
        </button>
      )}

      <div className="social-rail-sec">
        <span>
          {L("好友", "Friends")}
          {friends.length > 0 ? ` · ${friends.length}` : ""}
        </span>
        {autoAllowCount > 0 ? (
          <button
            type="button"
            className={`social-rail-auto-filter${activeAutoOnly ? " is-active" : ""}`}
            aria-pressed={activeAutoOnly}
            title={L("筛选本机猫「自动放行」的好友进行核对", "Filter friends with Automatic cat relays")}
            onClick={onToggleAutoOnly}
          >
            {activeAutoOnly
              ? L(`仅看自动 (${autoAllowCount}) ×`, `Auto only (${autoAllowCount}) ×`)
              : L(`${autoAllowCount} 自动放行`, `${autoAllowCount} auto`)}
          </button>
        ) : (
          <span>{friends.length}</span>
        )}
      </div>

      {loading && friends.length === 0 ? (
        <div className="social-rail-empty">{L("加载中…", "Loading…")}</div>
      ) : visibleFriends.length === 0 ? (
        <div className="social-rail-empty">
          {query.trim()
            ? L("没有匹配的好友", "No matching friends")
            : plazaAvailable
              ? L("还没有好友，可从广场敲门或点 + 添加", "No friends yet")
              : mobile
                ? L("还没有好友", "No friends yet")
                : L("还没有好友，点上方 + 添加或分享名片", "No friends yet. Click + above to add or share your card.")}
        </div>
      ) : (
        visibleFriends.map((friend) => {
          const active = selection.kind === "friend" && selection.deviceId === friend.deviceId;
          const isAuto = effectiveReplyPolicy(friend.replyPolicy) === "auto";
          const statusLabel = formatFriendStatusLabel(friend.status, friend.latencyMs, L);
          return (
            <button
              key={friend.deviceId}
              type="button"
              className={`social-rail-row${active ? " is-selected" : ""}`}
              title={`${friend.name} · ${statusLabel}${isAuto ? ` · ${L("自动放行", "Automatic")}` : ""}`}
              onClick={() => onSelect({ kind: "friend", deviceId: friend.deviceId })}
              onContextMenu={(e) => {
                const items: ContextMenuEntry[] = [];
                if (onOpenFriendTopic) {
                  items.push({
                    kind: "item",
                    id: "friend-chat",
                    label: L("发消息", "Open chat"),
                    icon: "message",
                    onSelect: () => onOpenFriendTopic(friend.deviceId),
                  });
                }
                if (onProbeFriend) {
                  items.push({
                    kind: "item",
                    id: "friend-probe",
                    label: L("检测连通性", "Check connection"),
                    icon: "refresh",
                    onSelect: () => onProbeFriend(friend.deviceId),
                  });
                }
                items.push({ kind: "separator" });
                items.push({
                  kind: "item",
                  id: "friend-copy-name",
                  label: L("复制好友名称", "Copy name"),
                  icon: "copy",
                  onSelect: async () => {
                    const ok = await writeTextToClipboard(friend.name);
                    if (ok) toast.success(L("已复制好友名称", "Friend name copied"));
                    else toast.error(L("复制失败", "Copy failed"));
                  },
                });
                openContextMenuFromEvent(e, items, {
                  ariaLabel: L("好友操作菜单", "Friend actions"),
                });
              }}
            >
              <HumanAvatar
                name={friend.name}
                avatar={friend.avatar}
                size={22}
                fallbackInitial="?"
                badge={<span className={`friends-status-dot is-${friend.status}`} />}
              />
              <span className="social-rail-label">{friend.name}</span>
              {friend.muted && <BellOff size={11.5} strokeWidth={1.9} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />}
              {isAuto && (
                <span
                  className="social-rail-auto-mark"
                  title={L("本机猫向该好友代发为「自动放行」", "Local cat relays set to Automatic")}
                  aria-label={L("自动放行", "Automatic")}
                >
                  <AlertTriangle size={12} strokeWidth={2.05} aria-hidden="true" />
                </span>
              )}
            </button>
          );
        })
      )}
    </>
  );
}

function SocialPlusMenu({
  hubAvailable,
  loadingCard,
  onOpenCreateGroup,
  onOpenAdd,
  onOpenCard,
}: {
  hubAvailable: boolean;
  loadingCard: boolean;
  onOpenCreateGroup?: () => void;
  onOpenAdd: () => void;
  onOpenCard: () => void;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={anchorRef} className="social-plus-anchor">
      <button
        type="button"
        className={`icon-btn${open ? " is-active" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          hubAvailable
            ? L("发起猫猫群、加好友或分享名片", "Start group, add friend, or share card")
            : L("加好友或分享名片", "Add friend or share card")
        }
        aria-label={L("更多发起动作", "New social action")}
        onClick={() => setOpen((v) => !v)}
      >
        <Plus size={15} strokeWidth={2} />
      </button>
      {open && (
        <div className="social-plus-menu" role="menu">
          {hubAvailable && onOpenCreateGroup && (
            <button
              type="button"
              role="menuitem"
              className="social-plus-item"
              onClick={() => {
                setOpen(false);
                onOpenCreateGroup();
              }}
            >
              <Users size={14} strokeWidth={1.85} />
              <span>{L("发起猫猫群", "Start Cat Group")}</span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="social-plus-item"
            onClick={() => {
              setOpen(false);
              onOpenAdd();
            }}
          >
            <UserPlus size={14} strokeWidth={1.85} />
            <span>{L("加好友", "Add Friend")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="social-plus-item"
            disabled={loadingCard}
            onClick={() => {
              setOpen(false);
              onOpenCard();
            }}
          >
            <QrCode size={14} strokeWidth={1.85} />
            <span>{L("分享我的名片", "Share My Card")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function SocialRailSegmentedTabs({
  activeTab,
  plazaAvailable,
  chatsUnreadCount,
  incomingCount,
  onActiveTabChange,
}: {
  activeTab: SocialHubTab;
  plazaAvailable: boolean;
  chatsUnreadCount: number;
  incomingCount: number;
  onActiveTabChange: (tab: SocialHubTab) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="social-seg-wrap">
      <div className="seg seg-full" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "chats"}
          className={`seg-btn${activeTab === "chats" ? " is-active" : ""}`}
          onClick={() => onActiveTabChange("chats")}
        >
          <span>{L("消息", "Chats")}</span>
          {chatsUnreadCount > 0 && (
            <span className="social-seg-cnt">
              {chatsUnreadCount > 99 ? "99+" : chatsUnreadCount}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "friends"}
          className={`seg-btn${activeTab === "friends" ? " is-active" : ""}`}
          onClick={() => onActiveTabChange("friends")}
        >
          <span>{L("好友", "Friends")}</span>
          {incomingCount > 0 && (
            <span className="social-seg-cnt">
              {incomingCount > 99 ? "99+" : incomingCount}
            </span>
          )}
        </button>
        {plazaAvailable && (
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "plaza"}
            className={`seg-btn${activeTab === "plaza" ? " is-active" : ""}`}
            onClick={() => onActiveTabChange("plaza")}
          >
            <span>{L("广场", "Plaza")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function SocialRailMeSection({
  myName,
  myAvatar,
  plazaAvailable,
  loadingCard,
  onSelectMe,
  onOpenCard,
}: {
  myName: string;
  myAvatar: string;
  plazaAvailable: boolean;
  loadingCard: boolean;
  onSelectMe: () => void;
  onOpenCard: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="social-rail-scroll thin-scroll">
      <div className="social-rail-sec">
        <span>{L("身份与名片", "Identity & Card")}</span>
      </div>
      <button type="button" className="social-rail-row is-selected" onClick={onSelectMe}>
        <HumanAvatar name={myName} avatar={myAvatar} size={22} />
        <span className="social-rail-label">{L("我的名片", "My Card")}</span>
      </button>
      <button type="button" className="social-rail-row" disabled={loadingCard} onClick={onOpenCard}>
        <span className="social-rail-ico">
          <QrCode size={14} strokeWidth={1.85} />
        </span>
        <span className="social-rail-label">{L("出示二维码名片", "Show QR Card")}</span>
      </button>
      <div className="social-rail-empty">
        {plazaAvailable
          ? L("点击上方「消息 / 好友 / 广场」返回对应列表", "Use Chats / Friends / Plaza above to switch back.")
          : L("点击上方「消息 / 好友」返回对应列表", "Use Chats / Friends above to switch back.")}
      </div>
    </div>
  );
}

export function SocialRailPane({
  snapshot,
  socialState,
  plazaAvailable,
  hubAvailable = true,
  loading = false,
  mobile = false,
  activeTab,
  onActiveTabChange,
  socialItems,
  chatsUnreadCount,
  activeChatTopicId,
  circles,
  selection,
  query,
  loadingCard,
  onQueryChange,
  onSelect,
  onSelectChatTopic,
  onOpenTopicContextMenu,
  onOpenFriendTopic,
  onProbeFriend,
  onOpenCard,
  onOpenAdd,
  onOpenCreateGroup,
  railResize,
}: SocialRailPaneProps) {
  const { L } = useI18n();
  const { userProfile } = useUserProfile();

  const myName =
    (plazaAvailable ? socialState?.config.draft.displayName.trim() : "") ||
    userProfile.name.trim() ||
    snapshot?.profile.displayName ||
    L("我的名片", "My Card");
  const myAvatar = userProfile.avatar || snapshot?.profile.avatar || "";
  const published = Boolean(socialState?.config.published);
  const localStatusClass = snapshot?.lanListening
    ? "is-lan"
    : snapshot?.relayConnected
      ? "is-relay"
      : "is-offline";

  const visibleCircles = plazaAvailable ? filterCirclesByQuery(circles, query) : [];
  const friends = snapshot?.friends ?? [];
  const autoAllowCount = friends.filter((f) => effectiveReplyPolicy(f.replyPolicy) === "auto").length;
  const [autoOnly, setAutoOnly] = useState(false);
  const activeAutoOnly = autoOnly && autoAllowCount > 0;
  const filteredFriends = filterFriendsByQuery(friends, query);
  const visibleFriends = activeAutoOnly
    ? filteredFriends.filter((f) => effectiveReplyPolicy(f.replyPolicy) === "auto")
    : filteredFriends;
  const incomingCount = snapshot?.incomingRequests.length ?? 0;
  const hasKnocks = incomingCount > 0 || (snapshot?.outgoingRequests.length ?? 0) > 0;

  const searchPlaceholder =
    activeTab === "chats"
      ? L("搜会话、好友或猫群…", "Search chats, friends or groups…")
      : activeTab === "friends"
        ? L("筛好友…", "Filter friends…")
        : activeTab === "plaza"
          ? L("筛圈子…", "Filter circles…")
          : plazaAvailable
            ? L("筛好友或圈子…", "Filter friends or circles…")
            : L("筛好友…", "Filter friends…");

  return (
    <aside
      className="social-rail"
      style={railResize ? ({ "--pane-w": `${railResize.width}px` } as CSSProperties) : undefined}
    >
      {railResize && (
        <PaneResizer
          side="left"
          variant="edge"
          {...railResize.resizerProps}
          label={L("调整好友与群聊列表宽度", "Resize friends & chats list")}
        />
      )}
      <div className="social-rail-head">
        <div className="social-rail-search">
          <SearchField
            variant="subtle"
            size="sm"
            fullWidth
            value={query}
            onChange={onQueryChange}
            placeholder={searchPlaceholder}
            ariaLabel={L("仅在本机筛选会话、好友或圈子", "Filter conversations, friends, or circles locally")}
          />
        </div>
        {!mobile && (
          <>
            <SocialPlusMenu
              hubAvailable={hubAvailable}
              loadingCard={loadingCard}
              onOpenCreateGroup={onOpenCreateGroup}
              onOpenAdd={onOpenAdd}
              onOpenCard={onOpenCard}
            />
            <button
              type="button"
              className={`social-me-ava-btn${activeTab === "me" ? " is-active" : ""}`}
              title={L("我的名片与接待猫", "My Card & Cats")}
              aria-label={L("我的名片与接待猫", "My Card & Cats")}
              aria-pressed={activeTab === "me"}
              onClick={() => {
                onActiveTabChange("me");
                onSelect({ kind: "me" });
              }}
            >
              <HumanAvatar
                name={myName}
                avatar={myAvatar}
                size={25}
                badge={
                  plazaAvailable ? (
                    <span className={`social-pub-dot ${published ? "is-published" : "is-draft"}`} />
                  ) : (
                    <span className={`friends-status-dot ${localStatusClass}`} />
                  )
                }
              />
            </button>
          </>
        )}
      </div>

      <SocialRailSegmentedTabs
        activeTab={activeTab}
        plazaAvailable={plazaAvailable}
        chatsUnreadCount={chatsUnreadCount}
        incomingCount={incomingCount}
        onActiveTabChange={onActiveTabChange}
      />

      {activeTab === "chats" ? (
        <SocialChatsList
          items={socialItems}
          query={query}
          activeTopicId={activeChatTopicId}
          hubAvailable={hubAvailable}
          onSelectTopic={onSelectChatTopic}
          onOpenContextMenu={onOpenTopicContextMenu}
          onGoToFriends={() => onActiveTabChange("friends")}
          onOpenCreateGroup={onOpenCreateGroup}
        />
      ) : activeTab === "friends" ? (
        <div className="social-rail-scroll thin-scroll">
          <SocialRailFriendsSection
            friends={friends}
            visibleFriends={visibleFriends}
            autoAllowCount={autoAllowCount}
            activeAutoOnly={activeAutoOnly}
            plazaAvailable={plazaAvailable}
            loading={loading}
            mobile={mobile}
            query={query}
            hasKnocks={hasKnocks}
            incomingCount={incomingCount}
            selection={selection}
            onToggleAutoOnly={() => setAutoOnly((prev) => !prev)}
            onSelect={onSelect}
            onOpenFriendTopic={onOpenFriendTopic}
            onProbeFriend={onProbeFriend}
          />
        </div>
      ) : activeTab === "plaza" && plazaAvailable ? (
        <div className="social-rail-scroll thin-scroll">
          <SocialPlazaCirclesSection
            circles={visibleCircles}
            selection={selection}
            onSelect={onSelect}
          />
        </div>
      ) : (
        <SocialRailMeSection
          myName={myName}
          myAvatar={myAvatar}
          plazaAvailable={plazaAvailable}
          loadingCard={loadingCard}
          onSelectMe={() => onSelect({ kind: "me" })}
          onOpenCard={onOpenCard}
        />
      )}
    </aside>
  );
}
