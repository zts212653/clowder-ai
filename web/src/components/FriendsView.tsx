import { Plus, Users } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ChatBubbleIcon } from "../ui/ChatBubbleIcon";
import type { Agent, FriendsSnapshot, Topic } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { reconcileSocialQueryOnFocus } from "../lib/mobileFriends";
import type { SidebarSocialItem } from "../lib/sidebarCatGroups";
import {
  isSocialPlazaAvailable,
  resolveSeedCircles,
  resolveSocialHubTab,
  resolveSocialPlazaMode,
  type SocialHubTab,
} from "../lib/socialPlaza";
import { toast } from "../lib/toast";
import { useUserProfile } from "../lib/uiStyle";
import { DockPane } from "../ui/DockPane";
import type { PersistedPaneWidth } from "../ui/PaneResizer";
import { TopicContextMenu, type TopicContextMenuState } from "../ui/TopicContextMenu";
export { FriendDetailPane } from "./friends/FriendDetailPane";
export { MyProfilePane } from "./friends/MyProfilePane";
export { SocialKnocksPane } from "./friends/SocialKnocksPane";
export { formatFriendStatusLabel } from "./friends/friendsUtils";
import { FriendsDetailContent, FriendsViewModals } from "./friends/FriendsViewSlots";
import { SocialRailPane } from "./friends/SocialRailPane";
import {
  useFriendsActions,
  useFriendsViewModalsState,
  useFriendsViewSelection,
  useSocialPlazaState,
} from "./friends/useFriendsHubState";
import "./FriendsView.css";
import "./friends/SocialRailPane.css";
import "./friends/SocialPlaza.css";

const GroupCreateModal = lazy(() =>
  import("./groups/GroupCreateModal").then((m) => ({ default: m.GroupCreateModal })),
);

interface FriendsViewProps {
  remoteMode?: boolean;
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  openingFriendDeviceId?: string | null;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
  onScoutInCompanion?: (promptText: string) => void | Promise<void>;
  activeTab: SocialHubTab;
  onActiveTabChange: (tab: SocialHubTab) => void;
  socialItems?: SidebarSocialItem[];
  chatsUnreadCount?: number;
  activeChatTopicId?: string | null;
  manuallyUnreadTopicId?: string | null;
  hubAvailable?: boolean;
  hideRail?: boolean;
  railResize?: PersistedPaneWidth;
  chatSlot?: ReactNode;
  onSelectChatTopic?: (topicId: string) => void;
  onGroupCreated?: (topicId: string) => void;
  onTogglePinTopic?: (topic: Topic) => void | Promise<void>;
  onToggleMuteTopic?: (topic: Topic) => void | Promise<void>;
  onMarkTopicUnread?: (topic: Topic) => void;
  onMarkTopicRead?: (topic: Topic) => void;
  onArchiveTopic?: (topic: Topic) => void;
  onDeleteTopic?: (topic: Topic) => void;
}

function EmptySocialChatPane({
  hubAvailable,
  hasFriends,
  onGoToFriends,
  onOpenCreateGroup,
  onOpenAdd,
}: {
  hubAvailable: boolean;
  hasFriends: boolean;
  onGoToFriends: () => void;
  onOpenCreateGroup: () => void;
  onOpenAdd: () => void;
}) {
  const { L } = useI18n();
  return (
    <section className="friends-chat-empty">
      <div className="friends-chat-empty-ico" aria-hidden="true">
        <ChatBubbleIcon size={22} strokeWidth={1.7} />
      </div>
      <h3 className="friends-chat-empty-title">
        {L("选择一段对话，或发起新聊", "Pick a chat or start a new one")}
      </h3>
      <p className="friends-chat-empty-desc">
        {L(
          "1 对 1 好友对话与多人猫猫群都在这里汇合；默认纯人聊，需要时 @ 自己或好友的猫即可协作。",
          "All 1-on-1 friend chats and Cat Groups live here. Chat directly with friends and @mention cats whenever you want them to jump in.",
        )}
      </p>
      <div className="friends-chat-empty-acts">
        {hasFriends ? (
          <button type="button" className="btn primary" onClick={onGoToFriends}>
            <Users size={14} strokeWidth={1.85} />
            <span>{L("去好友列表开聊", "Open from Friends")}</span>
          </button>
        ) : (
          <button type="button" className="btn primary" onClick={onOpenAdd}>
            <Plus size={14} strokeWidth={2} />
            <span>{L("加好友", "Add Friend")}</span>
          </button>
        )}
        {hubAvailable && (
          <button type="button" className="btn subtle" onClick={onOpenCreateGroup}>
            <Users size={14} strokeWidth={1.85} />
            <span>{L("发起猫猫群", "Start Cat Group")}</span>
          </button>
        )}
      </div>
    </section>
  );
}

function FriendsMainContent({
  effectiveTab,
  plazaMode,
  plazaAvailable,
  hubAvailable,
  chatSlot,
  remoteMode,
  agents,
  snapshot,
  myDeviceId,
  socialState,
  resolvedCircles,
  refreshTick,
  sel,
  actions,
  modals,
  openingFriendDeviceId,
  onOpenFriendTopic,
  onTabChange,
  onSocialStateChange,
  onSnapshotChange,
  onScoutInCompanion,
  flashNotice,
}: {
  effectiveTab: SocialHubTab;
  plazaMode: ReturnType<typeof resolveSocialPlazaMode>;
  plazaAvailable: boolean;
  hubAvailable: boolean;
  chatSlot: ReactNode;
  remoteMode: boolean;
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  myDeviceId: string;
  socialState: ReturnType<typeof useSocialPlazaState>["socialState"];
  resolvedCircles: ReturnType<typeof resolveSeedCircles>;
  refreshTick: number;
  sel: ReturnType<typeof useFriendsViewSelection>;
  actions: ReturnType<typeof useFriendsActions>;
  modals: ReturnType<typeof useFriendsViewModalsState>;
  openingFriendDeviceId: string | null;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
  onTabChange: (tab: SocialHubTab) => void;
  onSocialStateChange: ReturnType<typeof useSocialPlazaState>["setSocialState"];
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onScoutInCompanion?: (promptText: string) => void | Promise<void>;
  flashNotice: (text: string, isError?: boolean) => void;
}) {
  if (effectiveTab === "chats") {
    return chatSlot ? (
      <section className="friends-chat-stage">{chatSlot}</section>
    ) : (
      <EmptySocialChatPane
        hubAvailable={hubAvailable}
        hasFriends={(snapshot?.friends.length ?? 0) > 0}
        onGoToFriends={() => onTabChange("friends")}
        onOpenCreateGroup={() => modals.setCreateGroupOpen(true)}
        onOpenAdd={() => modals.setAddModalOpen(true)}
      />
    );
  }
  return (
    <section className="friends-detail-pane" aria-busy={effectiveTab === "plaza" && plazaMode === "loading"}>
      {effectiveTab === "plaza" && plazaMode === "loading" ? null : (
        <div
          className={`friends-detail-inner${
            plazaAvailable && effectiveTab === "plaza" ? " is-plaza" : ""
          }`}
        >
          <FriendsDetailContent
            plazaAvailable={plazaAvailable}
            socialState={socialState}
            socialSelection={sel.socialSelection}
            selectedFriend={sel.selectedFriend}
            resolvedCircles={resolvedCircles}
            activeCircle={sel.activeCircle}
            myDeviceId={myDeviceId}
            remoteMode={remoteMode}
            agents={agents}
            snapshot={snapshot}
            localExposedAgents={sel.localExposedAgents}
            defaultLocalAgent={sel.defaultLocalAgent}
            highlightExposedCats={sel.highlightExposedCats}
            returnFriend={sel.returnFriend}
            refreshTick={refreshTick}
            loadingCard={actions.loadingCard}
            probingId={actions.probingId}
            openingTopicId={openingFriendDeviceId}
            busyRequestId={actions.busyRequestId}
            onOpenCard={() => void actions.handleOpenCard()}
            onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
            onRefreshFriends={() => void actions.refresh()}
            onSaveProfile={actions.saveProfile}
            onAcceptRequest={(id) => void actions.handleAcceptRequest(id)}
            onRejectRequest={(id) => void actions.handleRejectRequest(id)}
            onCancelRequest={(id) => void actions.handleCancelRequest(id)}
            onProbe={(id) => void actions.handleProbe(id)}
            onOpenTopic={(id) => void onOpenFriendTopic(id)}
            onSocialStateChange={onSocialStateChange}
            onSelectSocial={sel.setSocialSelection}
            onSelectFriend={sel.selectFriendById}
            onGoToMyProfile={sel.handleGoToMyProfile}
            onReturnToFriend={sel.handleReturnToFriend}
            onOpenCompose={() => modals.setComposeOpen(true)}
            onOpenEditProfile={() => modals.setEditProfileOpen(true)}
            onPeekMember={modals.setPeekTarget}
            onOpenReport={(targetType, targetId, label) =>
              modals.setReportTarget({ targetType, targetId, label })
            }
            onSnapshotChange={onSnapshotChange}
            onScoutInCompanion={onScoutInCompanion}
            onFlashNotice={flashNotice}
          />
        </div>
      )}
    </section>
  );
}

function FriendsViewOverlays({
  plazaAvailable,
  hubAvailable,
  socialState,
  resolvedCircles,
  activeCircleId,
  defaultDisplayName,
  snapshot,
  agents,
  actions,
  modals,
  sel,
  ctxMenu,
  liveCtxTopic,
  manuallyUnreadTopicId,
  onCloseCtxMenu,
  onSnapshotChange,
  onSocialStateChange,
  onBumpRefresh,
  onGroupCreated,
  onTogglePinTopic,
  onToggleMuteTopic,
  onMarkTopicUnread,
  onMarkTopicRead,
  onArchiveTopic,
  onDeleteTopic,
  flashNotice,
}: {
  plazaAvailable: boolean;
  hubAvailable: boolean;
  socialState: ReturnType<typeof useSocialPlazaState>["socialState"];
  resolvedCircles: ReturnType<typeof resolveSeedCircles>;
  activeCircleId: string;
  defaultDisplayName: string;
  snapshot: FriendsSnapshot | null;
  agents: Agent[];
  actions: ReturnType<typeof useFriendsActions>;
  modals: ReturnType<typeof useFriendsViewModalsState>;
  sel: ReturnType<typeof useFriendsViewSelection>;
  ctxMenu: TopicContextMenuState | null;
  liveCtxTopic: Topic | undefined;
  manuallyUnreadTopicId: string | null;
  onCloseCtxMenu: () => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onSocialStateChange: ReturnType<typeof useSocialPlazaState>["setSocialState"];
  onBumpRefresh: () => void;
  onGroupCreated?: (topicId: string) => void;
  onTogglePinTopic?: (topic: Topic) => void | Promise<void>;
  onToggleMuteTopic?: (topic: Topic) => void | Promise<void>;
  onMarkTopicUnread?: (topic: Topic) => void;
  onMarkTopicRead?: (topic: Topic) => void;
  onArchiveTopic?: (topic: Topic) => void;
  onDeleteTopic?: (topic: Topic) => void;
  flashNotice: (text: string, isError?: boolean) => void;
}) {
  return (
    <>
      <FriendsViewModals
        plazaAvailable={plazaAvailable}
        socialState={socialState}
        resolvedCircles={resolvedCircles}
        activeCircleId={activeCircleId}
        defaultDisplayName={defaultDisplayName}
        snapshot={snapshot}
        cardModal={actions.cardModal}
        addModalOpen={modals.addModalOpen}
        composeOpen={modals.composeOpen}
        editProfileOpen={modals.editProfileOpen}
        peekTarget={modals.peekTarget}
        reportTarget={modals.reportTarget}
        onCloseCard={() => actions.setCardModal(null)}
        onCloseAdd={() => modals.setAddModalOpen(false)}
        onCloseCompose={() => modals.setComposeOpen(false)}
        onCloseEditProfile={() => modals.setEditProfileOpen(false)}
        onClosePeek={() => modals.setPeekTarget(null)}
        onCloseReport={() => modals.setReportTarget(null)}
        onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
        onSnapshotChange={onSnapshotChange}
        onSelectFriend={sel.selectFriendById}
        onSocialStateChange={onSocialStateChange}
        onBumpRefresh={onBumpRefresh}
        onFlashNotice={flashNotice}
      />
      {modals.createGroupOpen && hubAvailable && (
        <Suspense fallback={null}>
          <GroupCreateModal
            mode="create"
            friends={snapshot?.friends ?? []}
            agents={agents}
            onClose={() => modals.setCreateGroupOpen(false)}
            onCreated={(created) => {
              if (created.topicId) onGroupCreated?.(created.topicId);
            }}
          />
        </Suspense>
      )}
      <TopicContextMenu
        menu={ctxMenu}
        liveTopic={liveCtxTopic}
        isManuallyUnread={Boolean(liveCtxTopic && manuallyUnreadTopicId === liveCtxTopic.id)}
        canInsertToComposer={false}
        onClose={onCloseCtxMenu}
        onChooseProject={() => {}}
        onGroup={() => {}}
        onTogglePin={(tp) => {
          void onTogglePinTopic?.(tp);
        }}
        onToggleMute={
          onToggleMuteTopic
            ? (tp) => {
                void onToggleMuteTopic(tp);
              }
            : undefined
        }
        onStartRename={() => {}}
        onMarkTopicUnread={onMarkTopicUnread}
        onMarkTopicRead={onMarkTopicRead}
        onArchiveTopic={(tp) => onArchiveTopic?.(tp)}
        onDeleteTopic={onDeleteTopic}
        onNotify={(text, isError) => flashNotice(text, isError)}
      />
    </>
  );
}

export function FriendsView({
  remoteMode = false,
  agents,
  snapshot,
  onSnapshotChange,
  openingFriendDeviceId = null,
  onOpenFriendTopic,
  onScoutInCompanion,
  activeTab,
  onActiveTabChange,
  socialItems = [],
  chatsUnreadCount = 0,
  activeChatTopicId = null,
  manuallyUnreadTopicId = null,
  hubAvailable = true,
  hideRail = false,
  railResize,
  chatSlot = null,
  onSelectChatTopic,
  onGroupCreated,
  onTogglePinTopic,
  onToggleMuteTopic,
  onMarkTopicUnread,
  onMarkTopicRead,
  onArchiveTopic,
  onDeleteTopic,
}: FriendsViewProps) {
  const { resolvedLocale } = useI18n();
  const { userProfile } = useUserProfile();
  const [railQuery, setRailQuery] = useState("");
  const [ctxMenu, setCtxMenu] = useState<TopicContextMenuState | null>(null);
  const modals = useFriendsViewModalsState();

  const flashNotice = useCallback((text: string, isError = false) => {
    if (isError) toast.error(text);
    else toast.success(text);
  }, []);

  const { socialState, setSocialState, socialLoadFailed, circles, refreshTick, bumpRefresh } =
    useSocialPlazaState(remoteMode);
  const plazaMode = resolveSocialPlazaMode(remoteMode, socialState, socialLoadFailed);
  const plazaAvailable = isSocialPlazaAvailable(remoteMode, socialState);
  const resolvedCircles = useMemo(() => resolveSeedCircles(circles, resolvedLocale), [circles, resolvedLocale]);
  const effectiveTab = resolveSocialHubTab(activeTab, plazaAvailable);

  const handleTabChange = useCallback(
    (next: SocialHubTab) => {
      setRailQuery("");
      onActiveTabChange(next);
    },
    [onActiveTabChange],
  );

  const prevFocusRef = useRef<{ tab: SocialHubTab; topicId: string | null }>({
    tab: effectiveTab,
    topicId: activeChatTopicId,
  });
  useEffect(() => {
    const prev = prevFocusRef.current;
    if (effectiveTab !== "chats" || !activeChatTopicId) {
      prevFocusRef.current = { tab: effectiveTab, topicId: activeChatTopicId };
      return;
    }
    if (prev.tab === "chats" && prev.topicId === activeChatTopicId) return;
    if (!socialItems.some((it) => it.topicId === activeChatTopicId)) return;
    prevFocusRef.current = { tab: effectiveTab, topicId: activeChatTopicId };
    const nextQuery = reconcileSocialQueryOnFocus(socialItems, activeChatTopicId, railQuery);
    if (nextQuery !== railQuery) setRailQuery(nextQuery);
  }, [effectiveTab, activeChatTopicId, socialItems, railQuery]);

  const selectFriendRef = useRef<(id: string) => void>(() => {});
  const actions = useFriendsActions({
    snapshot,
    onSnapshotChange,
    onSelectFriend: (id) => selectFriendRef.current(id),
    flashNotice,
  });
  const sel = useFriendsViewSelection({
    agents,
    snapshot,
    plazaAvailable,
    resolvedCircles,
    activeTab: effectiveTab,
    onActiveTabChange: handleTabChange,
    refreshFriends: actions.refresh,
  });
  selectFriendRef.current = sel.selectFriendById;

  const liveCtxTopic = useMemo(
    () => (ctxMenu ? socialItems.find((it) => it.topicId === ctxMenu.topic.id)?.topic : undefined),
    [ctxMenu, socialItems],
  );
  useEffect(() => {
    if (ctxMenu && !liveCtxTopic) setCtxMenu(null);
  }, [ctxMenu, liveCtxTopic]);

  const handleOpenTopicContextMenu = useCallback((e: MouseEvent, topic: Topic) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ topic, x: e.clientX, y: e.clientY, returnFocusEl: e.currentTarget as HTMLElement });
  }, []);

  const myDeviceId = socialState?.deviceId || snapshot?.deviceId || "";
  const defaultDisplayName = userProfile.name.trim() || snapshot?.profile.displayName || "";

  return (
    <div className="friends-view">
      <DockPane open={!hideRail} side="left" size={remoteMode ? undefined : railResize?.width} className="friends-rail-dock">
        {!hideRail && (
          <SocialRailPane
            snapshot={snapshot} socialState={socialState} plazaAvailable={plazaAvailable} hubAvailable={hubAvailable}
            loading={actions.loading} mobile={remoteMode} activeTab={effectiveTab} onActiveTabChange={handleTabChange}
            socialItems={socialItems} chatsUnreadCount={chatsUnreadCount} activeChatTopicId={activeChatTopicId}
            circles={resolvedCircles} selection={sel.socialSelection} query={railQuery} loadingCard={actions.loadingCard}
            onQueryChange={setRailQuery} onSelect={sel.setSocialSelection}
            onSelectChatTopic={(tid) => onSelectChatTopic?.(tid)}
            onOpenTopicContextMenu={handleOpenTopicContextMenu}
            onOpenFriendTopic={(id) => void onOpenFriendTopic(id)}
            onProbeFriend={(id) => void actions.handleProbe(id)}
            onOpenCard={() => void actions.handleOpenCard()}
            onOpenAdd={() => modals.setAddModalOpen(true)}
            onOpenCreateGroup={hubAvailable ? () => modals.setCreateGroupOpen(true) : undefined}
            railResize={railResize}
          />
        )}
      </DockPane>

      <FriendsMainContent
        effectiveTab={effectiveTab}
        plazaMode={plazaMode}
        plazaAvailable={plazaAvailable}
        hubAvailable={hubAvailable}
        chatSlot={chatSlot}
        remoteMode={remoteMode}
        agents={agents}
        snapshot={snapshot}
        myDeviceId={myDeviceId}
        socialState={socialState}
        resolvedCircles={resolvedCircles}
        refreshTick={refreshTick}
        sel={sel}
        actions={actions}
        modals={modals}
        openingFriendDeviceId={openingFriendDeviceId}
        onOpenFriendTopic={onOpenFriendTopic}
        onTabChange={handleTabChange}
        onSocialStateChange={setSocialState}
        onSnapshotChange={onSnapshotChange}
        onScoutInCompanion={onScoutInCompanion}
        flashNotice={flashNotice}
      />

      <FriendsViewOverlays
        plazaAvailable={plazaAvailable}
        hubAvailable={hubAvailable}
        socialState={socialState}
        resolvedCircles={resolvedCircles}
        activeCircleId={sel.activeCircle?.id || resolvedCircles[0]?.id || "rsi"}
        defaultDisplayName={defaultDisplayName}
        snapshot={snapshot}
        agents={agents}
        actions={actions}
        modals={modals}
        sel={sel}
        ctxMenu={ctxMenu}
        liveCtxTopic={liveCtxTopic}
        manuallyUnreadTopicId={manuallyUnreadTopicId}
        onCloseCtxMenu={() => setCtxMenu(null)}
        onSnapshotChange={onSnapshotChange}
        onSocialStateChange={setSocialState}
        onBumpRefresh={bumpRefresh}
        onGroupCreated={onGroupCreated}
        onTogglePinTopic={onTogglePinTopic}
        onToggleMuteTopic={onToggleMuteTopic}
        onMarkTopicUnread={onMarkTopicUnread}
        onMarkTopicRead={onMarkTopicRead}
        onArchiveTopic={onArchiveTopic}
        onDeleteTopic={onDeleteTopic}
        flashNotice={flashNotice}
      />
    </div>
  );
}
