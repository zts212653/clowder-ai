import { CirclePlus, Laptop, Plus, QrCode, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type CatGroupSnapshot,
  type CatGroupView,
  type FriendsSnapshot,
  type FriendView,
  type Topic,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useMobileDismiss } from "../../lib/mobileBack";
import {
  buildMobileFriendSections,
  filterMobileConversations,
  type MobileFriendSections,
  type MobileFriendsSubTab,
  type MobileSocialConversationItem,
} from "../../lib/mobileFriends";
import type { RelayHostState } from "../../lib/relayClient";
import { isDirectFriendGroup } from "../../lib/sidebarCatGroups";
import { mergeTopicListByRead, upsertActiveTopic } from "../../lib/topicFilter";
import { useUserProfile } from "../../lib/uiStyle";
import { FriendDetailPane, MyProfilePane, SocialKnocksPane } from "../FriendsView";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { MobileCreateGroupDrawer, MobileGroupDetailDrawer } from "./MobileFriendsDrawers";
import {
  MobileChatsStream,
  MobileContactsDirectory,
  MobileConversationActionSheet,
  MobileFriendsSearchResults,
  MobileGroupsList,
} from "./MobileFriendsLists";
import { MobileOfflineBanner, MobileUnpairedEmpty } from "./MobileTabChrome";
import { MobileWxHeader } from "./MobileWeChatChrome";
import "./MobileFriendsSheet.css";

export interface MobileFriendsSheetProps {
  activeHost: RelayHostState | undefined;
  hostConnecting: boolean;
  hostDataLoading?: boolean;
  hostConfirmedOffline: boolean;
  hostLoadError: string;
  agents: Agent[];
  topics: Topic[];
  friendsSnapshot: FriendsSnapshot | null;
  groupsSnapshot: CatGroupSnapshot | null;
  friendSections?: MobileFriendSections;
  topicPendingCounts: ReadonlyMap<string, number>;
  onFriendsSnapshotChange: (next: FriendsSnapshot) => void;
  onGroupsSnapshotChange: (next: CatGroupSnapshot) => void;
  onTopicsChange: React.Dispatch<React.SetStateAction<Topic[]>>;
  onOpenTopic: (topicId: string) => void;
  onOpenFriendTopic: (topic: Topic) => void;
  onOpenDevices: () => void;
  onRetryConnection: () => void;
  showToast: (msg: string) => void;
}

type ActiveDrawer =
  | null
  | { kind: "mycard"; returnFriendId?: string }
  | { kind: "requests" }
  | { kind: "groups" }
  | { kind: "createGroup" }
  | { kind: "friend"; deviceId: string }
  | { kind: "group"; groupId: string }
  | { kind: "actions"; itemKey: string };

function useMobileFriendsActions({
  onFriendsSnapshotChange, onTopicsChange, onOpenTopic, onOpenFriendTopic, setDrawer, showToast, L,
}: {
  onFriendsSnapshotChange: (next: FriendsSnapshot) => void;
  onTopicsChange: React.Dispatch<React.SetStateAction<Topic[]>>;
  onOpenTopic: (topicId: string) => void;
  onOpenFriendTopic: (topic: Topic) => void;
  setDrawer: (next: ActiveDrawer) => void;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
}) {
  const [openingDeviceId, setOpeningDeviceId] = useState<string | null>(null);
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const copyText = useCallback((text: string, okText: string) => {
    void navigator.clipboard.writeText(text).then(() => showToast(okText)).catch(() => showToast(L("复制失败，请手动复制", "Copy failed")));
  }, [showToast, L]);

  const openFriendChat = useCallback(async (deviceId: string) => {
    if (openingDeviceId) return;
    setOpeningDeviceId(deviceId);
    try {
      const topic = await api.ensureFriendTopic(deviceId);
      setDrawer(null);
      onOpenFriendTopic(topic);
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("打开对话失败", "Failed to open chat"));
    } finally { setOpeningDeviceId(null); }
  }, [openingDeviceId, onOpenFriendTopic, setDrawer, showToast, L]);

  const openConversation = useCallback((item: MobileSocialConversationItem) => {
    if (item.topicId) onOpenTopic(item.topicId);
    else if (item.friendDeviceId) void openFriendChat(item.friendDeviceId);
  }, [onOpenTopic, openFriendChat]);

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    if (actionBusy) return;
    setActionBusy(true);
    try { await fn(); } catch (err) {
      showToast(err instanceof Error ? err.message : L("操作失败", "Action failed"));
    } finally { setActionBusy(false); }
  }, [actionBusy, showToast, L]);

  const togglePin = useCallback((item: MobileSocialConversationItem) => {
    if (!item.topicId) return;
    void runAction(async () => {
      const updated = await api.updateTopic(item.topicId!, { pinned: !item.pinned });
      onTopicsChange((prev) => upsertActiveTopic(prev, updated));
      setDrawer(null);
      showToast(updated.pinned ? L("已置顶对话", "Conversation pinned") : L("已取消置顶", "Conversation unpinned"));
    });
  }, [runAction, onTopicsChange, setDrawer, showToast, L]);

  const applyMute = useCallback(async (target: { topicId?: string; friendDeviceId?: string; muted: boolean; closeDrawer?: boolean }) => {
    if (!target.topicId && !target.friendDeviceId) return;
    const nextMuted = !target.muted;
    await runAction(async () => {
      if (target.topicId) {
        const updated = await api.updateTopic(target.topicId, { muted: nextMuted });
        onTopicsChange((prev) => upsertActiveTopic(prev, updated));
      } else if (target.friendDeviceId) {
        onFriendsSnapshotChange(await api.updateFriend(target.friendDeviceId, { muted: nextMuted }));
      }
      if (target.closeDrawer) setDrawer(null);
      showToast(nextMuted ? L("已开启消息免打扰", "Notifications muted") : L("已恢复消息提醒", "Notifications unmuted"));
    });
  }, [runAction, onTopicsChange, onFriendsSnapshotChange, setDrawer, showToast, L]);

  const toggleRead = useCallback((item: MobileSocialConversationItem) => {
    if (!item.topicId) return;
    void runAction(async () => {
      const updated = item.unread > 0 ? await api.markTopicRead(item.topicId!) : await api.markTopicUnread(item.topicId!);
      onTopicsChange((prev) => mergeTopicListByRead(prev, updated));
      setDrawer(null);
      showToast(item.unread > 0 ? L("已标为已读", "Marked as read") : L("已标为未读", "Marked as unread"));
    });
  }, [runAction, onTopicsChange, setDrawer, showToast, L]);

  const saveProfile = useCallback(async (patch: Parameters<typeof api.updateFriendsProfile>[0], okText?: string): Promise<boolean> => {
    try {
      onFriendsSnapshotChange(await api.updateFriendsProfile(patch));
      if (okText) showToast(okText);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("保存失败", "Save failed"));
      return false;
    }
  }, [onFriendsSnapshotChange, showToast, L]);

  const handleRequest = useCallback(async (deviceId: string, accept: boolean) => {
    if (busyRequestId) return;
    setBusyRequestId(deviceId);
    try {
      if (accept) {
        const res = await api.acceptFriendRequest(deviceId);
        onFriendsSnapshotChange(res.snapshot);
        showToast(L(`已同意好友「${res.friend.name}」`, `Accepted ${res.friend.name}`));
      } else {
        onFriendsSnapshotChange(await api.rejectFriendRequest(deviceId));
        showToast(L("已拒绝该好友申请", "Friend request declined"));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : L("操作失败", "Action failed"));
    } finally { setBusyRequestId(null); }
  }, [busyRequestId, onFriendsSnapshotChange, showToast, L]);

  return {
    openingDeviceId, busyRequestId, actionBusy, copyText, openFriendChat, openConversation,
    togglePin, applyMute, toggleRead, saveProfile,
    acceptRequest: (id: string) => void handleRequest(id, true),
    rejectRequest: (id: string) => void handleRequest(id, false),
  };
}

function MobileFriendsPlusPopover({
  open,
  canCreateGroup,
  L,
  onClose,
  onCreateGroup,
  onOpenMyCard,
  onOpenDevices,
}: {
  open: boolean;
  canCreateGroup: boolean;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onCreateGroup: () => void;
  onOpenMyCard: () => void;
  onOpenDevices: () => void;
}) {
  if (!open) return null;
  return (
    <>
      <div className="m-wx-plus-scrim" onClick={onClose} />
      <div className="m-wx-plus-menu" role="menu">
        {canCreateGroup && (
          <button type="button" role="menuitem" className="m-wx-plus-item" onClick={() => { onClose(); onCreateGroup(); }}>
            <Users size={16} strokeWidth={1.9} /><span>{L("发起猫猫群", "Start Cat Group")}</span>
          </button>
        )}
        <button type="button" role="menuitem" className="m-wx-plus-item" onClick={() => { onClose(); onOpenMyCard(); }}>
          <QrCode size={16} strokeWidth={1.9} /><span>{L("我的名片与接待猫", "My Card & Cats")}</span>
        </button>
        <button type="button" role="menuitem" className="m-wx-plus-item" onClick={() => { onClose(); onOpenDevices(); }}>
          <Laptop size={16} strokeWidth={1.9} /><span>{L("切换电脑", "Switch Computer")}</span>
        </button>
      </div>
    </>
  );
}

function MobileFriendsContactsSheets({
  drawer,
  agents,
  friends,
  sortedGroups,
  conversationsByGroupId,
  hubAvailable,
  friendsSnapshot,
  actions,
  onClose,
  onSetDrawer,
  onFriendsSnapshotChange,
  onOpenTopic,
  showToast,
}: {
  drawer: ActiveDrawer;
  agents: Agent[];
  friends: FriendView[];
  sortedGroups: CatGroupView[];
  conversationsByGroupId: ReadonlyMap<string, MobileSocialConversationItem>;
  hubAvailable: boolean;
  friendsSnapshot: FriendsSnapshot | null;
  actions: ReturnType<typeof useMobileFriendsActions>;
  onClose: () => void;
  onSetDrawer: (next: ActiveDrawer) => void;
  onFriendsSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenTopic: (topicId: string) => void;
  showToast: (msg: string) => void;
}) {
  const { L } = useI18n();
  const exposedIds = friendsSnapshot?.profile.exposedCatIds ?? [];
  const exposedSet = useMemo(() => new Set(exposedIds), [exposedIds]);
  const localExposedAgents = useMemo(() => agents.filter((a) => exposedSet.has(a.id)), [agents, exposedSet]);
  const defaultLocalAgent = useMemo(
    () => agents.find((a) => a.id === friendsSnapshot?.profile.defaultCatId) ?? localExposedAgents[0] ?? agents[0] ?? null,
    [agents, localExposedAgents, friendsSnapshot?.profile.defaultCatId],
  );
  const returnFriend = drawer?.kind === "mycard" && drawer.returnFriendId
    ? friends.find((f) => f.deviceId === drawer.returnFriendId) ?? null : null;

  return (
    <>
      <MobileBottomSheet
        open={drawer?.kind === "requests"}
        onClose={onClose}
        ariaLabel={L("新的朋友", "New Friends")}
        header={<><h3>{L("新的朋友", "New Friends")}</h3><button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}><X size={16} /></button></>}
      >
        <SocialKnocksPane
          plazaAvailable={false} remoteMode snapshot={friendsSnapshot} busyRequestId={actions.busyRequestId}
          onAcceptRequest={actions.acceptRequest} onRejectRequest={actions.rejectRequest}
        />
      </MobileBottomSheet>

      <MobileBottomSheet
        open={drawer?.kind === "groups"}
        onClose={onClose}
        ariaLabel={L("猫猫群", "Cat Groups")}
        header={
          <>
            <h3>{L("猫猫群", "Cat Groups")}</h3>
            <div className="m-bs-head-right">
              {hubAvailable && (
                <button type="button" className="icon-btn" aria-label={L("拉一个猫猫群", "Start a Cat Group")} onClick={() => onSetDrawer({ kind: "createGroup" })}>
                  <Plus size={16} />
                </button>
              )}
              <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}><X size={16} /></button>
            </div>
          </>
        }
      >
        <MobileGroupsList
          groups={sortedGroups} conversationsByGroupId={conversationsByGroupId} hubAvailable={hubAvailable} L={L}
          onOpenGroupChat={(tid) => { onClose(); onOpenTopic(tid); }}
          onOpenGroupDrawer={(groupId) => onSetDrawer({ kind: "group", groupId })}
          onOpenCreateGroup={() => onSetDrawer({ kind: "createGroup" })}
        />
      </MobileBottomSheet>

      <MobileBottomSheet
        open={drawer?.kind === "mycard"}
        onClose={onClose}
        ariaLabel={L("我的名片与接待猫", "My Card & Reception Cats")}
        header={<><h3>{L("我的名片与接待猫", "My Card & Reception Cats")}</h3><button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}><X size={16} /></button></>}
      >
        <MyProfilePane
          agents={agents} snapshot={friendsSnapshot} remoteMode plazaAvailable={false} socialState={null} circles={[]}
          localExposedAgents={localExposedAgents} defaultLocalAgent={defaultLocalAgent} loadingCard={false}
          highlightExposedCats={Boolean(returnFriend)} returnFriendName={returnFriend?.name ?? null}
          onReturnToFriend={returnFriend ? () => onSetDrawer({ kind: "friend", deviceId: returnFriend.deviceId }) : undefined}
          onOpenCard={() => {}} onCopyText={actions.copyText}
          onRefresh={() => void api.getFriends().then(onFriendsSnapshotChange).catch(() => {})}
          onSaveProfile={actions.saveProfile} onSocialStateChange={() => {}} onOpenEditProfile={() => {}}
          onFlashNotice={(text) => showToast(text)}
        />
      </MobileBottomSheet>
    </>
  );
}

function MobileFriendsEntityDrawers({
  drawer,
  agents,
  friends,
  groups,
  allStreamItems,
  friendsSnapshot,
  groupsSnapshot,
  actions,
  onClose,
  onSetDrawer,
  onFriendsSnapshotChange,
  onGroupsSnapshotChange,
  onOpenTopic,
  showToast,
}: {
  drawer: ActiveDrawer;
  agents: Agent[];
  friends: FriendView[];
  groups: CatGroupView[];
  allStreamItems: readonly MobileSocialConversationItem[];
  friendsSnapshot: FriendsSnapshot | null;
  groupsSnapshot: CatGroupSnapshot | null;
  actions: ReturnType<typeof useMobileFriendsActions>;
  onClose: () => void;
  onSetDrawer: (next: ActiveDrawer) => void;
  onFriendsSnapshotChange: (next: FriendsSnapshot) => void;
  onGroupsSnapshotChange: (next: CatGroupSnapshot) => void;
  onOpenTopic: (topicId: string) => void;
  showToast: (msg: string) => void;
}) {
  const { L } = useI18n();
  const activeFriend = drawer?.kind === "friend" ? friends.find((f) => f.deviceId === drawer.deviceId) ?? null : null;
  const activeGroup = drawer?.kind === "group" ? groups.find((g) => g.id === drawer.groupId) ?? null : null;
  const activeGroupConv = activeGroup ? allStreamItems.find((c) => c.group?.id === activeGroup.id) ?? null : null;
  const activeActionItem = drawer?.kind === "actions" ? allStreamItems.find((c) => c.key === drawer.itemKey) ?? null : null;

  return (
    <>
      <MobileConversationActionSheet
        item={activeActionItem} busy={actions.actionBusy} onClose={onClose}
        onTogglePin={actions.togglePin}
        onToggleMute={(item) => void actions.applyMute({ topicId: item.topicId, friendDeviceId: item.friendDeviceId, muted: item.muted, closeDrawer: true })}
        onToggleRead={actions.toggleRead}
        onOpenSettings={(item) => {
          if (item.group) onSetDrawer({ kind: "group", groupId: item.group.id });
          else if (item.friend) onSetDrawer({ kind: "friend", deviceId: item.friend.deviceId });
          else onClose();
        }}
      />

      <MobileBottomSheet
        open={Boolean(activeFriend)}
        onClose={onClose}
        ariaLabel={L("好友与权限", "Friend & Permissions")}
        header={<><h3>{L("好友与权限", "Friend & Permissions")}</h3><button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}><X size={16} /></button></>}
      >
        {activeFriend && (
          <FriendDetailPane
            friend={activeFriend} agents={agents} globalExposedCatIds={friendsSnapshot?.profile.exposedCatIds ?? []}
            remoteMode fallbackRelayUrl={friendsSnapshot?.relayUrl} publicRelayDisabled={Boolean(friendsSnapshot?.publicRelayDisabled)}
            probing={false} openingTopic={actions.openingDeviceId === activeFriend.deviceId}
            onOpenTopic={(id) => void actions.openFriendChat(id)}
            onGoToMyProfile={(returnId) => onSetDrawer({ kind: "mycard", returnFriendId: returnId })}
            onCopyText={actions.copyText} onSnapshotChange={onFriendsSnapshotChange}
            onAfterRemove={(next) => { onFriendsSnapshotChange(next); onClose(); }}
            onFlashNotice={(text) => showToast(text)}
          />
        )}
      </MobileBottomSheet>

      <MobileGroupDetailDrawer
        group={activeGroup} muted={Boolean(activeGroupConv?.muted)}
        myDeviceId={groupsSnapshot?.myDeviceId ?? friendsSnapshot?.deviceId ?? ""}
        agents={agents} friends={friends} onClose={onClose}
        onOpenGroupChat={(tid) => { onClose(); onOpenTopic(tid); }}
        onToggleMute={activeGroup?.topicId ? () => actions.applyMute({ topicId: activeGroup.topicId, muted: Boolean(activeGroupConv?.muted) }) : undefined}
        onGroupsSnapshotChange={onGroupsSnapshotChange} showToast={showToast}
      />

      <MobileCreateGroupDrawer
        open={drawer?.kind === "createGroup"} friends={friends} agents={agents} onClose={onClose}
        onCreated={(created) => {
          void api.getGroups().then(onGroupsSnapshotChange).catch(() => {});
          if (created.topicId) onOpenTopic(created.topicId);
        }}
        showToast={showToast}
      />
    </>
  );
}

function useMobileFriendsViewState(props: MobileFriendsSheetProps) {
  const { activeHost, topics, friendsSnapshot, groupsSnapshot, friendSections, topicPendingCounts, onFriendsSnapshotChange, onGroupsSnapshotChange } = props;
  const [subTab, setSubTab] = useState<MobileFriendsSubTab>("chats");
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [autoOnly, setAutoOnly] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!activeHost?.online) return;
    let active = true;
    void api.getFriends().then((snap) => { if (active) onFriendsSnapshotChange(snap); }).catch(() => {});
    void api.getGroups().then((snap) => { if (active) onGroupsSnapshotChange(snap); }).catch(() => {});
    return () => { active = false; };
  }, [activeHost?.deviceId, activeHost?.online, onFriendsSnapshotChange, onGroupsSnapshotChange]);

  const closeSearch = useCallback(() => {
    searchInputRef.current?.blur();
    setSearchOpen(false);
    setQuery("");
  }, []);
  useMobileDismiss(searchOpen, closeSearch);
  useMobileDismiss(plusOpen, () => setPlusOpen(false));
  useEffect(() => { if (searchOpen) searchInputRef.current?.focus(); }, [searchOpen]);

  const friends = friendsSnapshot?.friends ?? [];
  const groups = groupsSnapshot?.groups ?? [];
  const myDeviceId = groupsSnapshot?.myDeviceId ?? friendsSnapshot?.deviceId ?? "";
  const { conversations } = useMemo(
    () => friendSections ?? buildMobileFriendSections({ groups, topics, friends, myDeviceId, topicPendingCounts }),
    [friendSections, groups, topics, friends, myDeviceId, topicPendingCounts],
  );
  const selectSubTab = useCallback((next: MobileFriendsSubTab) => {
    setPlusOpen(false);
    if (next === subTab) return;
    setSubTab(next);
    setSearchOpen(false);
    setQuery("");
  }, [subTab]);
  const visibleStreamItems = useMemo(() => filterMobileConversations(conversations, query), [conversations, query]);
  const conversationsByGroupId = useMemo(() => new Map(conversations.filter((c) => c.group).map((c) => [c.group!.id, c])), [conversations]);
  const sortedGroups = useMemo(() => {
    const order = new Map<string, number>();
    conversations.forEach((c, idx) => { if (c.group) order.set(c.group.id, idx); });
    return groups.filter((g) => !isDirectFriendGroup(g, myDeviceId)).sort((a, b) => (order.get(a.id) ?? 9999) - (order.get(b.id) ?? 9999));
  }, [groups, conversations, myDeviceId]);

  return {
    friends, groups, conversations, subTab, searchOpen, setSearchOpen, closeSearch, searchInputRef,
    query, setQuery, selectSubTab, autoOnly, setAutoOnly, plusOpen, setPlusOpen,
    visibleStreamItems, conversationsByGroupId, sortedGroups,
  };
}

export default function MobileFriendsSheet(props: MobileFriendsSheetProps) {
  const {
    activeHost, hostConnecting, hostDataLoading, hostConfirmedOffline, hostLoadError,
    agents, friendsSnapshot, groupsSnapshot, onFriendsSnapshotChange, onGroupsSnapshotChange,
    onTopicsChange, onOpenTopic, onOpenFriendTopic, onOpenDevices, onRetryConnection, showToast,
  } = props;
  const { L, resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const [drawer, setDrawer] = useState<ActiveDrawer>(null);
  const actions = useMobileFriendsActions({ onFriendsSnapshotChange, onTopicsChange, onOpenTopic, onOpenFriendTopic, setDrawer, showToast, L });
  const view = useMobileFriendsViewState(props);

  const incomingRequests = friendsSnapshot?.incomingRequests ?? [];
  const incomingCount = incomingRequests.length;
  const hubAvailable = groupsSnapshot?.hubAvailable ?? !groupsSnapshot?.publicRelayDisabled;
  const myName = userProfile.name.trim() || friendsSnapshot?.profile.displayName || L("我的名片", "My Card");
  const myAvatar = userProfile.avatar || friendsSnapshot?.profile.avatar || "";
  const exposedCatCount = friendsSnapshot?.profile.exposedCatIds?.length ?? 0;

  return (
    <div className="m-tab-page">
      <MobileWxHeader
        tabs={[
          { id: "chats", label: L("消息", "Chats") },
          { id: "contacts", label: L("通讯录", "Contacts"), dot: incomingCount > 0 ? "attn" : undefined },
        ]}
        activeTab={view.subTab}
        tabListLabel={L("猫友视图切换", "Friends views")}
        activeHost={activeHost}
        hostConnecting={hostConnecting}
        searchOpen={view.searchOpen}
        searchQuery={view.query}
        searchPlaceholder={L("搜索猫群、好友对话或猫名…", "Search chats, groups, or cats…")}
        searchAriaLabel={L("搜索猫友列表", "Search friends list")}
        searchInputRef={view.searchInputRef}
        L={L}
        onSelectTab={view.selectSubTab}
        onSearchChange={view.setQuery}
        onCloseSearch={view.closeSearch}
        onOpenDevices={onOpenDevices}
        rightAction={
          activeHost && (
            <button
              type="button"
              className={`m-wx-ico-btn${view.plusOpen ? " is-active" : ""}`}
              aria-haspopup="menu"
              aria-expanded={view.plusOpen}
              aria-label={L("更多发起动作", "More actions")}
              onClick={() => view.setPlusOpen((v) => !v)}
            >
              <CirclePlus size={19} strokeWidth={1.85} />
            </button>
          )
        }
      />

      <MobileFriendsPlusPopover
        open={view.plusOpen}
        canCreateGroup={Boolean(activeHost?.online && hubAvailable)}
        L={L}
        onClose={() => view.setPlusOpen(false)}
        onCreateGroup={() => setDrawer({ kind: "createGroup" })}
        onOpenMyCard={() => setDrawer({ kind: "mycard" })}
        onOpenDevices={onOpenDevices}
      />

      {!activeHost ? (
        <MobileUnpairedEmpty
          description={L("配对电脑后即可在手机上与好友、猫猫群实时端到端加密聊天。", "Pair your computer to chat with Cat Friends and Groups end-to-end encrypted.")}
          L={L}
          onOpenDevices={onOpenDevices}
        />
      ) : (
        <>
          <MobileOfflineBanner activeHost={activeHost} hostConfirmedOffline={hostConfirmedOffline} hostLoadError={hostLoadError} L={L} onRetryConnection={onRetryConnection} />
          {hostDataLoading ? (
            <div className="m-wx-stream"><div className="m-bs-empty">{hostConnecting ? L("正在连接电脑…", "Connecting…") : L("正在加载猫友…", "Loading friends…")}</div></div>
          ) : view.searchOpen && view.query.trim() ? (
            <MobileFriendsSearchResults
              conversations={view.visibleStreamItems} friends={view.friends} query={view.query}
              L={L} resolvedLocale={resolvedLocale} onOpenConversation={actions.openConversation}
              onOpenFriendDrawer={(deviceId) => setDrawer({ kind: "friend", deviceId })}
            />
          ) : view.subTab === "chats" ? (
            <MobileChatsStream
              items={view.conversations} L={L} resolvedLocale={resolvedLocale}
              onOpenSearch={() => view.setSearchOpen(true)} onOpenConversation={actions.openConversation}
              onOpenActions={(item) => setDrawer({ kind: "actions", itemKey: item.key })}
              onOpenContactsTab={() => view.selectSubTab("contacts")}
            />
          ) : (
            <MobileContactsDirectory
              friends={view.friends} groupsCount={view.sortedGroups.length} incomingCount={incomingCount}
              firstRequesterName={incomingRequests[0]?.name ?? ""} myName={myName} myAvatar={myAvatar}
              exposedCatCount={exposedCatCount} autoOnly={view.autoOnly} openingDeviceId={actions.openingDeviceId} L={L}
              onToggleAutoOnly={() => view.setAutoOnly((v) => !v)}
              onOpenRequestsDrawer={() => setDrawer({ kind: "requests" })}
              onOpenGroupsDrawer={() => setDrawer({ kind: "groups" })}
              onOpenMyCardDrawer={() => setDrawer({ kind: "mycard" })}
              onOpenFriendDrawer={(deviceId) => setDrawer({ kind: "friend", deviceId })}
              onOpenFriendChat={(deviceId) => void actions.openFriendChat(deviceId)}
            />
          )}
        </>
      )}

      <MobileFriendsContactsSheets
        drawer={drawer} agents={agents} friends={view.friends} sortedGroups={view.sortedGroups}
        conversationsByGroupId={view.conversationsByGroupId} hubAvailable={hubAvailable}
        friendsSnapshot={friendsSnapshot} actions={actions} onClose={() => setDrawer(null)}
        onSetDrawer={setDrawer} onFriendsSnapshotChange={onFriendsSnapshotChange}
        onOpenTopic={onOpenTopic} showToast={showToast}
      />
      <MobileFriendsEntityDrawers
        drawer={drawer} agents={agents} friends={view.friends} groups={view.groups}
        allStreamItems={view.conversations} friendsSnapshot={friendsSnapshot} groupsSnapshot={groupsSnapshot}
        actions={actions} onClose={() => setDrawer(null)} onSetDrawer={setDrawer}
        onFriendsSnapshotChange={onFriendsSnapshotChange} onGroupsSnapshotChange={onGroupsSnapshotChange}
        onOpenTopic={onOpenTopic} showToast={showToast}
      />
    </div>
  );
}
