import { Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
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
import {
  buildMobileFriendSections,
  filterMobileConversations,
  reconcileMobileFriendsSubTab,
  type MobileFriendSections,
  type MobileFriendsSubTab,
  type MobileSocialConversationItem,
} from "../../lib/mobileFriends";
import { isDirectFriendGroup, summarizeSocialSection } from "../../lib/sidebarCatGroups";
import type { RelayHostState } from "../../lib/relayClient";
import { mergeTopicListByRead, upsertActiveTopic } from "../../lib/topicFilter";
import { useUserProfile } from "../../lib/uiStyle";
import { HumanAvatar } from "../../ui/HumanAvatar";
import { SearchField } from "../../ui/SearchField";
import { FriendDetailPane, MyProfilePane, SocialKnocksPane } from "../FriendsView";
import { MobileBottomSheet } from "./MobileBottomSheet";
import {
  MobileCreateGroupDrawer,
  MobileGroupDetailDrawer,
} from "./MobileFriendsDrawers";
import {
  MobileChatsStream,
  MobileConversationActionSheet,
  MobileFriendsDirectory,
  MobileGroupsList,
} from "./MobileFriendsLists";
import { MobileHostPill, MobileOfflineBanner, MobileUnpairedEmpty } from "./MobileTabChrome";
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
  | { kind: "createGroup" }
  | { kind: "friend"; deviceId: string }
  | { kind: "group"; groupId: string }
  | { kind: "actions"; itemKey: string };

function useMobileFriendsActions({
  onFriendsSnapshotChange,
  onTopicsChange,
  onOpenTopic,
  onOpenFriendTopic,
  setDrawer,
  showToast,
  L,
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

  const copyText = useCallback(
    (text: string, okText: string) => {
      void navigator.clipboard
        .writeText(text)
        .then(() => showToast(okText))
        .catch(() => showToast(L("复制失败，请手动复制", "Copy failed")));
    },
    [showToast, L],
  );

  const openFriendChat = useCallback(
    async (deviceId: string) => {
      if (openingDeviceId) return;
      setOpeningDeviceId(deviceId);
      try {
        const topic = await api.ensureFriendTopic(deviceId);
        setDrawer(null);
        onOpenFriendTopic(topic);
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("打开对话失败", "Failed to open chat"));
      } finally {
        setOpeningDeviceId(null);
      }
    },
    [openingDeviceId, onOpenFriendTopic, setDrawer, showToast, L],
  );

  const openConversation = useCallback(
    (item: MobileSocialConversationItem) => {
      if (item.topicId) onOpenTopic(item.topicId);
      else if (item.friendDeviceId) void openFriendChat(item.friendDeviceId);
    },
    [onOpenTopic, openFriendChat],
  );

  const togglePin = useCallback(
    async (item: MobileSocialConversationItem) => {
      if (!item.topicId || actionBusy) return;
      setActionBusy(true);
      try {
        const updated = await api.updateTopic(item.topicId, { pinned: !item.pinned });
        onTopicsChange((prev) => upsertActiveTopic(prev, updated));
        setDrawer(null);
        showToast(updated.pinned ? L("已置顶对话", "Conversation pinned") : L("已取消置顶", "Conversation unpinned"));
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("操作失败", "Action failed"));
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, onTopicsChange, setDrawer, showToast, L],
  );

  const toggleRead = useCallback(
    async (item: MobileSocialConversationItem) => {
      if (!item.topicId || actionBusy) return;
      setActionBusy(true);
      try {
        const updated =
          item.unread > 0
            ? await api.markTopicRead(item.topicId)
            : await api.markTopicUnread(item.topicId);
        onTopicsChange((prev) => mergeTopicListByRead(prev, updated));
        setDrawer(null);
        showToast(item.unread > 0 ? L("已标为已读", "Marked as read") : L("已标为未读", "Marked as unread"));
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("操作失败", "Action failed"));
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, onTopicsChange, setDrawer, showToast, L],
  );

  const archiveConversation = useCallback(
    async (item: MobileSocialConversationItem) => {
      if (!item.topicId || actionBusy) return;
      setActionBusy(true);
      try {
        await api.updateTopic(item.topicId, { archived: true });
        onTopicsChange((prev) => prev.filter((t) => t.id !== item.topicId));
        setDrawer(null);
        showToast(L("已归档好友事项", "Friend thread archived"));
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("操作失败", "Action failed"));
      } finally {
        setActionBusy(false);
      }
    },
    [actionBusy, onTopicsChange, setDrawer, showToast, L],
  );

  const saveProfile = useCallback(
    async (patch: Parameters<typeof api.updateFriendsProfile>[0], okText?: string): Promise<boolean> => {
      try {
        onFriendsSnapshotChange(await api.updateFriendsProfile(patch));
        if (okText) showToast(okText);
        return true;
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("保存失败", "Save failed"));
        return false;
      }
    },
    [onFriendsSnapshotChange, showToast, L],
  );

  const acceptRequest = useCallback(
    async (deviceId: string) => {
      if (busyRequestId) return;
      setBusyRequestId(deviceId);
      try {
        const res = await api.acceptFriendRequest(deviceId);
        onFriendsSnapshotChange(res.snapshot);
        showToast(L(`已同意好友「${res.friend.name}」`, `Accepted ${res.friend.name}`));
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("同意申请失败", "Failed to accept"));
      } finally {
        setBusyRequestId(null);
      }
    },
    [busyRequestId, onFriendsSnapshotChange, showToast, L],
  );

  const rejectRequest = useCallback(
    async (deviceId: string) => {
      if (busyRequestId) return;
      setBusyRequestId(deviceId);
      try {
        onFriendsSnapshotChange(await api.rejectFriendRequest(deviceId));
        showToast(L("已拒绝该好友申请", "Friend request declined"));
      } catch (err) {
        showToast(err instanceof Error ? err.message : L("操作失败", "Action failed"));
      } finally {
        setBusyRequestId(null);
      }
    },
    [busyRequestId, onFriendsSnapshotChange, showToast, L],
  );

  return {
    openingDeviceId,
    busyRequestId,
    actionBusy,
    copyText,
    openFriendChat,
    openConversation,
    togglePin,
    toggleRead,
    archiveConversation,
    saveProfile,
    acceptRequest,
    rejectRequest,
  };
}

function MobileFriendsHeader({
  activeHost,
  hostConnecting,
  hubAvailable,
  myName,
  myAvatar,
  myOnline,
  L,
  onOpenDevices,
  onOpenCreateGroup,
  onOpenMyCard,
}: {
  activeHost: RelayHostState | undefined;
  hostConnecting: boolean;
  hubAvailable: boolean;
  myName: string;
  myAvatar: string;
  myOnline: boolean;
  L: (zh: string, en: string) => string;
  onOpenDevices: () => void;
  onOpenCreateGroup: () => void;
  onOpenMyCard: () => void;
}) {
  return (
    <header className="m-page-header">
      <h1 className="m-page-title">{L("猫友", "Friends")}</h1>
      <div className="m-page-header-actions">
        <MobileHostPill activeHost={activeHost} hostConnecting={hostConnecting} L={L} onOpenDevices={onOpenDevices} />
        {activeHost?.online && hubAvailable && (
          <button
            type="button"
            className="m-hdr-icon-btn"
            onClick={onOpenCreateGroup}
            aria-label={L("拉一个猫猫群", "Start a Cat Group")}
            title={L("拉一个猫猫群", "Start a Cat Group")}
          >
            <Plus size={18} />
          </button>
        )}
        {activeHost && (
          <button
            type="button"
            className="m-fr-me-btn"
            onClick={onOpenMyCard}
            aria-label={L("打开我的名片与接待猫设置", "Open My Card & Reception Cats")}
            title={L("我的名片与接待猫", "My Card & Reception Cats")}
          >
            <HumanAvatar
              name={myName}
              avatar={myAvatar}
              size={28}
              badge={<span className={`m-fr-status-dot is-on-canvas${myOnline ? " is-online" : ""}`} />}
            />
          </button>
        )}
      </div>
    </header>
  );
}

function matterAlertDotClass(items: readonly MobileSocialConversationItem[]): string | undefined {
  const s = summarizeSocialSection(items);
  if (s.hasError) return "is-error";
  if (s.hasAttention) return "is-needs-reply";
  if (s.hasWorking) return "is-working";
  if (s.totalUnread > 0) return "is-unread";
  return undefined;
}

function MobileFriendsSubTabs({
  subTab,
  counts,
  mattersDotClass,
  hasIncoming,
  query,
  L,
  onSelectSubTab,
  onQueryChange,
}: {
  subTab: MobileFriendsSubTab;
  counts: { chats: number; matters: number; groups: number; friends: number; requests: number };
  mattersDotClass?: string;
  hasIncoming: boolean;
  query: string;
  L: (zh: string, en: string) => string;
  onSelectSubTab: (next: MobileFriendsSubTab) => void;
  onQueryChange: (next: string) => void;
}) {
  const tabs: [MobileFriendsSubTab, string, number, string | undefined][] = [
    ["chats", L("会话", "Chats"), counts.chats, undefined],
    ...(counts.matters > 0
      ? [["matters", L("好友事项", "Friend Threads"), counts.matters, mattersDotClass] as [MobileFriendsSubTab, string, number, string | undefined]]
      : []),
    ["groups", L("猫群", "Groups"), counts.groups, undefined],
    ["friends", L("好友", "Friends"), counts.friends, undefined],
    ["requests", L("申请", "Requests"), counts.requests, hasIncoming ? "is-needs-reply" : undefined],
  ];
  return (
    <>
      <div className="m-fr-pills no-scrollbar" role="tablist" aria-label={L("猫友视图切换", "Friends views")}>
        {tabs.map(([id, label, count, dotClass]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={subTab === id}
            className={`m-fr-pill${subTab === id ? " is-active" : ""}`}
            onClick={() => onSelectSubTab(id)}
          >
            <span>{label}</span>
            {count > 0 && <span className="m-fr-pill-cnt">{count}</span>}
            {dotClass && <span className={`m-dot ${dotClass}`} />}
          </button>
        ))}
      </div>

      {subTab !== "requests" && (
        <div className="m-search-bar-wrap">
          <SearchField
            value={query}
            onChange={onQueryChange}
            variant="card"
            size="lg"
            fullWidth
            placeholder={
              subTab === "chats"
                ? L("搜索猫群、好友对话或猫名…", "Search chats, groups, or cats…")
                : subTab === "matters"
                  ? L("搜索好友事项、发送好友或猫名…", "Search friend threads, friends, or cats…")
                  : subTab === "groups"
                    ? L("搜索猫猫群或成员…", "Search groups or members…")
                    : L("搜索好友或开放猫…", "Search friends or exposed cats…")
            }
            ariaLabel={L("搜索猫友列表", "Search friends list")}
          />
        </div>
      )}
    </>
  );
}

function MobileFriendsDrawerHost({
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
  const activeFriend =
    drawer?.kind === "friend" ? friends.find((f) => f.deviceId === drawer.deviceId) ?? null : null;
  const activeGroup =
    drawer?.kind === "group" ? groups.find((g) => g.id === drawer.groupId) ?? null : null;
  const activeActionItem =
    drawer?.kind === "actions"
      ? allStreamItems.find((c) => c.key === drawer.itemKey) ?? null
      : null;
  const exposedIds = friendsSnapshot?.profile.exposedCatIds ?? [];
  const exposedSet = useMemo(() => new Set(exposedIds), [exposedIds]);
  const localExposedAgents = useMemo(() => agents.filter((a) => exposedSet.has(a.id)), [agents, exposedSet]);
  const defaultLocalAgent = useMemo(
    () => agents.find((a) => a.id === friendsSnapshot?.profile.defaultCatId) ?? localExposedAgents[0] ?? agents[0] ?? null,
    [agents, localExposedAgents, friendsSnapshot?.profile.defaultCatId],
  );
  const returnFriend =
    drawer?.kind === "mycard" && drawer.returnFriendId
      ? friends.find((f) => f.deviceId === drawer.returnFriendId) ?? null
      : null;

  return (
    <>
      <MobileConversationActionSheet
        item={activeActionItem}
        busy={actions.actionBusy}
        onClose={onClose}
        onTogglePin={(item) => void actions.togglePin(item)}
        onToggleRead={(item) => void actions.toggleRead(item)}
        onArchive={(item) => void actions.archiveConversation(item)}
        onOpenSettings={(item) => {
          if (item.group) onSetDrawer({ kind: "group", groupId: item.group.id });
          else if (item.friend) onSetDrawer({ kind: "friend", deviceId: item.friend.deviceId });
          else onClose();
        }}
      />

      <MobileBottomSheet
        open={drawer?.kind === "mycard"}
        onClose={onClose}
        ariaLabel={L("我的名片与接待猫", "My Card & Reception Cats")}
        header={
          <>
            <h3>{L("我的名片与接待猫", "My Card & Reception Cats")}</h3>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </>
        }
      >
        <MyProfilePane
          agents={agents}
          snapshot={friendsSnapshot}
          remoteMode
          plazaAvailable={false}
          socialState={null}
          circles={[]}
          localExposedAgents={localExposedAgents}
          defaultLocalAgent={defaultLocalAgent}
          loadingCard={false}
          highlightExposedCats={Boolean(returnFriend)}
          returnFriendName={returnFriend?.name ?? null}
          onReturnToFriend={
            returnFriend ? () => onSetDrawer({ kind: "friend", deviceId: returnFriend.deviceId }) : undefined
          }
          onOpenCard={() => {}}
          onCopyText={actions.copyText}
          onRefresh={() => void api.getFriends().then(onFriendsSnapshotChange).catch(() => {})}
          onSaveProfile={actions.saveProfile}
          onSocialStateChange={() => {}}
          onOpenEditProfile={() => {}}
          onFlashNotice={(text) => showToast(text)}
        />
      </MobileBottomSheet>

      <MobileBottomSheet
        open={Boolean(activeFriend)}
        onClose={onClose}
        ariaLabel={L("好友与权限", "Friend & Permissions")}
        header={
          <>
            <h3>{L("好友与权限", "Friend & Permissions")}</h3>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </>
        }
      >
        {activeFriend && (
          <FriendDetailPane
            friend={activeFriend}
            agents={agents}
            globalExposedCatIds={exposedIds}
            remoteMode
            fallbackRelayUrl={friendsSnapshot?.relayUrl}
            publicRelayDisabled={Boolean(friendsSnapshot?.publicRelayDisabled)}
            probing={false}
            openingTopic={actions.openingDeviceId === activeFriend.deviceId}
            onOpenTopic={(id) => void actions.openFriendChat(id)}
            onGoToMyProfile={(returnId) => onSetDrawer({ kind: "mycard", returnFriendId: returnId })}
            onCopyText={actions.copyText}
            onSnapshotChange={onFriendsSnapshotChange}
            onAfterRemove={(next) => {
              onFriendsSnapshotChange(next);
              onClose();
            }}
            onFlashNotice={(text) => showToast(text)}
          />
        )}
      </MobileBottomSheet>

      <MobileGroupDetailDrawer
        group={activeGroup}
        myDeviceId={groupsSnapshot?.myDeviceId ?? friendsSnapshot?.deviceId ?? ""}
        agents={agents}
        friends={friends}
        onClose={onClose}
        onOpenGroupChat={(tid) => {
          onClose();
          onOpenTopic(tid);
        }}
        onGroupsSnapshotChange={onGroupsSnapshotChange}
        showToast={showToast}
      />

      <MobileCreateGroupDrawer
        open={drawer?.kind === "createGroup"}
        friends={friends}
        agents={agents}
        onClose={onClose}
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
  const {
    activeHost, topics, friendsSnapshot, groupsSnapshot, friendSections,
    topicPendingCounts, onFriendsSnapshotChange, onGroupsSnapshotChange,
  } = props;
  const [subTab, setSubTab] = useState<MobileFriendsSubTab>("chats");
  const [query, setQuery] = useState("");
  const [autoOnly, setAutoOnly] = useState(false);

  useEffect(() => {
    if (!activeHost?.online) return;
    let active = true;
    void api.getFriends().then((snap) => { if (active) onFriendsSnapshotChange(snap); }).catch(() => {});
    void api.getGroups().then((snap) => { if (active) onGroupsSnapshotChange(snap); }).catch(() => {});
    return () => { active = false; };
  }, [activeHost?.deviceId, activeHost?.online, onFriendsSnapshotChange, onGroupsSnapshotChange]);

  const friends = friendsSnapshot?.friends ?? [];
  const groups = groupsSnapshot?.groups ?? [];
  const myDeviceId = groupsSnapshot?.myDeviceId ?? friendsSnapshot?.deviceId ?? "";
  const { conversations, matters } = useMemo(
    () =>
      friendSections ??
      buildMobileFriendSections({ groups, topics, friends, myDeviceId, topicPendingCounts }),
    [friendSections, groups, topics, friends, myDeviceId, topicPendingCounts],
  );
  const reconciled = reconcileMobileFriendsSubTab(subTab, query, matters.length);
  const effectiveSubTab = reconciled.subTab;
  const effectiveQuery = reconciled.query;

  useEffect(() => {
    if (reconciled.subTab !== subTab) setSubTab(reconciled.subTab);
    if (reconciled.query !== query) setQuery(reconciled.query);
  }, [reconciled.subTab, reconciled.query, subTab, query]);

  const selectSubTab = useCallback(
    (next: MobileFriendsSubTab) => {
      if (next === subTab) return;
      setSubTab(next);
      setQuery("");
    },
    [subTab],
  );

  const visibleStreamItems = useMemo(
    () => filterMobileConversations(effectiveSubTab === "matters" ? matters : conversations, effectiveQuery),
    [effectiveSubTab, matters, conversations, effectiveQuery],
  );
  const allStreamItems = useMemo(() => [...conversations, ...matters], [conversations, matters]);
  const mattersDotClass = useMemo(() => matterAlertDotClass(matters), [matters]);
  const conversationsByGroupId = useMemo(
    () => new Map(conversations.filter((c) => c.group).map((c) => [c.group!.id, c])),
    [conversations],
  );
  const sortedGroups = useMemo(() => {
    const order = new Map<string, number>();
    conversations.forEach((c, idx) => { if (c.group) order.set(c.group.id, idx); });
    return groups
      .filter((g) => !isDirectFriendGroup(g, myDeviceId))
      .sort((a, b) => (order.get(a.id) ?? 9999) - (order.get(b.id) ?? 9999));
  }, [groups, conversations, myDeviceId]);

  return {
    friends, groups, conversations, matters, effectiveSubTab, effectiveQuery,
    setQuery, selectSubTab, autoOnly, setAutoOnly, visibleStreamItems,
    allStreamItems, mattersDotClass, conversationsByGroupId, sortedGroups,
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
  const actions = useMobileFriendsActions({
    onFriendsSnapshotChange, onTopicsChange, onOpenTopic, onOpenFriendTopic, setDrawer, showToast, L,
  });
  const view = useMobileFriendsViewState(props);

  const incomingCount = friendsSnapshot?.incomingRequests.length ?? 0;
  const requestsTotal = incomingCount + (friendsSnapshot?.outgoingRequests.length ?? 0);
  const hubAvailable = groupsSnapshot?.hubAvailable ?? !groupsSnapshot?.publicRelayDisabled;
  const myName = userProfile.name.trim() || friendsSnapshot?.profile.displayName || L("我的名片", "My Card");
  const myAvatar = userProfile.avatar || friendsSnapshot?.profile.avatar || "";
  const myOnline = Boolean(friendsSnapshot?.lanListening || friendsSnapshot?.relayConnected);

  return (
    <div className="m-tab-page">
      <MobileFriendsHeader
        activeHost={activeHost}
        hostConnecting={hostConnecting}
        hubAvailable={hubAvailable}
        myName={myName}
        myAvatar={myAvatar}
        myOnline={myOnline}
        L={L}
        onOpenDevices={onOpenDevices}
        onOpenCreateGroup={() => setDrawer({ kind: "createGroup" })}
        onOpenMyCard={() => setDrawer({ kind: "mycard" })}
      />

      {!activeHost ? (
        <MobileUnpairedEmpty
          description={L(
            "配对电脑后即可在手机上与好友、猫猫群实时端到端加密聊天。",
            "Pair your computer to chat with Cat Friends and Groups end-to-end encrypted.",
          )}
          L={L}
          onOpenDevices={onOpenDevices}
        />
      ) : (
        <>
          <MobileFriendsSubTabs
            subTab={view.effectiveSubTab}
            counts={{
              chats: view.conversations.length,
              matters: view.matters.length,
              groups: view.sortedGroups.length,
              friends: view.friends.length,
              requests: requestsTotal,
            }}
            mattersDotClass={view.mattersDotClass}
            hasIncoming={incomingCount > 0}
            query={view.effectiveQuery}
            L={L}
            onSelectSubTab={view.selectSubTab}
            onQueryChange={view.setQuery}
          />
          <MobileOfflineBanner
            activeHost={activeHost}
            hostConfirmedOffline={hostConfirmedOffline}
            hostLoadError={hostLoadError}
            L={L}
            onRetryConnection={onRetryConnection}
          />
          <div className="m-page-scroll" key={view.effectiveSubTab}>
            {hostDataLoading ? (
              <div className="m-bs-empty">
                {hostConnecting ? L("正在连接电脑…", "Connecting…") : L("正在加载猫友…", "Loading friends…")}
              </div>
            ) : (
              <>
                {(view.effectiveSubTab === "chats" || view.effectiveSubTab === "matters") && (
                  <MobileChatsStream
                    items={view.visibleStreamItems}
                    query={view.effectiveQuery}
                    L={L}
                    resolvedLocale={resolvedLocale}
                    onOpenConversation={actions.openConversation}
                    onOpenActions={(item) => setDrawer({ kind: "actions", itemKey: item.key })}
                    onOpenFriendsTab={() => view.selectSubTab("friends")}
                  />
                )}
                {view.effectiveSubTab === "groups" && (
                  <MobileGroupsList
                    groups={view.sortedGroups}
                    conversationsByGroupId={view.conversationsByGroupId}
                    hubAvailable={hubAvailable}
                    query={view.effectiveQuery}
                    L={L}
                    onOpenGroupChat={onOpenTopic}
                    onOpenGroupDrawer={(groupId) => setDrawer({ kind: "group", groupId })}
                    onOpenCreateGroup={() => setDrawer({ kind: "createGroup" })}
                  />
                )}
                {view.effectiveSubTab === "friends" && (
                  <MobileFriendsDirectory
                    friends={view.friends}
                    query={view.effectiveQuery}
                    autoOnly={view.autoOnly}
                    openingDeviceId={actions.openingDeviceId}
                    L={L}
                    onToggleAutoOnly={() => view.setAutoOnly((v) => !v)}
                    onOpenFriendDrawer={(deviceId) => setDrawer({ kind: "friend", deviceId })}
                    onOpenFriendChat={(deviceId) => void actions.openFriendChat(deviceId)}
                  />
                )}
                {view.effectiveSubTab === "requests" && (
                  <SocialKnocksPane
                    plazaAvailable={false}
                    remoteMode
                    snapshot={friendsSnapshot}
                    busyRequestId={actions.busyRequestId}
                    onAcceptRequest={(id) => void actions.acceptRequest(id)}
                    onRejectRequest={(id) => void actions.rejectRequest(id)}
                  />
                )}
              </>
            )}
          </div>
        </>
      )}

      <MobileFriendsDrawerHost
        drawer={drawer}
        agents={agents}
        friends={view.friends}
        groups={view.groups}
        allStreamItems={view.allStreamItems}
        friendsSnapshot={friendsSnapshot}
        groupsSnapshot={groupsSnapshot}
        actions={actions}
        onClose={() => setDrawer(null)}
        onSetDrawer={setDrawer}
        onFriendsSnapshotChange={onFriendsSnapshotChange}
        onGroupsSnapshotChange={onGroupsSnapshotChange}
        onOpenTopic={onOpenTopic}
        showToast={showToast}
      />
    </div>
  );
}
