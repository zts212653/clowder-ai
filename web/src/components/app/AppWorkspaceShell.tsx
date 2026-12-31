import React, { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from "react";
import { NavRail } from "../NavRail";
import { NewTopicDraft } from "../NewTopicDraft";
import { PaneResizer } from "../../ui/PaneResizer";
import { PluginViewFrame } from "../../ui/PluginViewFrame";
import { Sidebar } from "../Sidebar";

const DataView = lazy(() =>
  import("../DataView").then((m) => ({ default: m.DataView })),
);
const LibraryView = lazy(() =>
  import("../LibraryView").then((m) => ({ default: m.LibraryView })),
);
const UsagePage = lazy(() =>
  import("../UsagePage").then((m) => ({ default: m.UsagePage })),
);
const WorksLibrary = lazy(() =>
  import("../WorksLibrary").then((m) => ({ default: m.WorksLibrary })),
);
const FriendsView = lazy(() =>
  import("../FriendsView").then((m) => ({ default: m.FriendsView })),
);
const SchedulesView = lazy(() =>
  import("../SchedulesView").then((m) => ({ default: m.SchedulesView })),
);
import { AppModals } from "./AppModals";
import { TopicWorkbenchPane } from "./TopicWorkbenchPane";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { DesktopMultiHostState } from "../../hooks/useDesktopMultiHost";
import type { useDesktopWindowAndBadges } from "../../hooks/useDesktopWindowAndBadges";
import type { useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicStream } from "../../hooks/useTopicStream";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { useTopicWorktrees } from "../../hooks/useTopicWorktrees";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import { api, isSocialChatTopic, type Approval, type Topic, type Work } from "../../lib/api";
import { toast } from "../../lib/toast";
import { loopDraftText } from "../../lib/loopDraft";
import { getTopicDraft, EMPTY_DRAFT, newTopicDraftKey, insertDraftInlineTokens, draftForCreatedTopic, recoverFailedSend, reportTopicRefreshFailure, updateTopicDraft } from "../../lib/draftStore";
import { relayClient } from "../../lib/relayClient";
import { SIDEBAR_WIDTH_SPEC, writeSavedPaneWidth } from "../../lib/paneWidth";
import {
  SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX,
  shouldCollapseSocialRailForThread,
} from "../../lib/socialThreadPane";
import type { SidebarSocialItem } from "../../lib/sidebarCatGroups";
import type { SocialHubTab } from "../../lib/socialPlaza";
import { mergeTopicSnapshot } from "../../lib/topicFilter";
import { buildTopicDeepLink } from "../../lib/topicLink";

export interface AppWorkspaceShellProps {
  nav: {
    chatViewActive: boolean;
    worksOpen: boolean;
    libraryOpen: boolean;
    libraryCount: number;
    setLibraryCount: (n: number) => void;
    usageOpen: boolean;
    dataOpen: boolean;
    schedulesOpen: boolean;
    friendsOpen: boolean;
    friendsSubTab: SocialHubTab;
    setFriendsSubTab: (tab: SocialHubTab) => void;
    friendsUnreadCount: number;
    friendsHasAttention: boolean;
    socialItems: SidebarSocialItem[];
    activeSidebarSlot: { key: string; pluginId: string; entry: string; title: string } | null;
    clearPluginNav: () => void;
    inboxOpen: boolean;
    setInboxOpen: React.Dispatch<React.SetStateAction<boolean>>;
    inboxButtonRef: React.RefObject<HTMLButtonElement | null>;
    activeInboxKey: string | null;
    setActiveInboxKey: (key: string) => void;
    activeWorkId: string | null;
    activeWorkVersion: number | null;
    setActiveWork: (id: string | null, version?: number | null) => void;
    activeTopicId: string | null;
    setActiveTopicId: (id: string | null) => void;
    reportChatCanvasMounted: (topicId: string | null, expectedPrevId?: string) => void;
    setCreatingNewTopic: (v: boolean) => void;
    loopDraftKey?: string;
    newTopicFocusTick: number;
    newTopicPresetProject: { projectId: string | null; tick: number } | null;
    resolvingTopic: boolean;
    showDraftCanvas: boolean;
    cliUpdatableCount: number;
    customDesktopTitlebar: boolean;
    openTopicById: (id: string, topicHint?: Pick<Topic, "externalKey"> | null) => void;
    openWorkLibrary: (workId?: string | null, version?: number | null) => void;
    openLibraryView: () => void;
    openUsageView: () => void;
    openDataView: () => void;
    openLibraryMemory: () => void;
    openSchedulesView: () => void;
    openFriendsView: () => void;
    openPluginSlot: (slotKey: string) => void;
    returnToChatView: () => void;
    toggleInboxDrawer: () => void;
    startNewTopic: (projectId?: string | null, loop?: string) => void;
  };
  activeTopic: Topic | null;
  activeTopicWorks: Work[];
  approvalsById: Map<string, Approval>;
  onMigrationStarted: (topic: Topic) => void;
  onOpenTopic: (topicId: string) => void;
  workspace: ReturnType<typeof useWorkspaceData>;
  displayTopics: Topic[];
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  stream: ReturnType<typeof useTopicStream>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  actions: ReturnType<typeof useTopicActions>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
  multiHost: DesktopMultiHostState;
  inboxPendingCount: number;
  topHostSwitcher?: React.ReactNode;
}

type SidebarSlotProps = Pick<
  AppWorkspaceShellProps,
  "nav" | "workspace" | "displayTopics" | "prefs" | "modals" | "extras" | "actions" | "windowState" | "inboxPendingCount" | "topHostSwitcher"
> & {
  onTogglePin: (t: Topic) => Promise<void>;
  onToggleMuteTopic: (t: Topic) => Promise<void>;
  locateTopicRef: React.MutableRefObject<((topic: Topic) => void) | null>;
};

function buildSidebarHandlers(props: Pick<SidebarSlotProps, "nav" | "workspace" | "extras">) {
  const { nav, workspace, extras } = props;
  return {
    onOpenCompanion: () => {
      void (async () => {
        let snap = extras.companion;
        if (!snap || !snap.config.topicId) {
          try {
            snap = await api.getCompanion();
            extras.setCompanion(snap);
          } catch {
            return;
          }
        }
        const tid = snap.config.topicId;
        if (!tid) return;
        if (!workspace.topics.some((t) => t.id === tid)) await workspace.refreshTopics();
        nav.openTopicById(tid);
      })();
    },
    onRenameTopic: async (t: Topic, nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed) return;
      const updated = await api.updateTopic(t.id, { title: trimmed });
      if (updated.archived) {
        workspace.setArchivedTopics((prev) =>
          prev.map((item) => (item.id === updated.id ? mergeTopicSnapshot(item, updated) : item)),
        );
        workspace.setExternalTopic((prev) =>
          prev?.id === updated.id ? mergeTopicSnapshot(prev, updated) : prev,
        );
      } else {
        workspace.setTopics((prev) =>
          prev.map((item) => (item.id === updated.id ? mergeTopicSnapshot(item, updated) : item)),
        );
      }
    },
    onInsertTopicRef: (t: Topic) => {
      const targetDraftKey = nav.showDraftCanvas ? nav.loopDraftKey ?? newTopicDraftKey(relayClient.getActiveHostId()) : nav.activeTopicId;
      if (targetDraftKey) insertDraftInlineTokens(targetDraftKey, [buildTopicDeepLink(t.id)]);
    },
  };
}

function AppSidebarSlot({
  nav,
  workspace,
  displayTopics,
  prefs,
  modals,
  extras,
  actions,
  windowState,
  inboxPendingCount,
  topHostSwitcher,
  onTogglePin,
  onToggleMuteTopic,
  locateTopicRef,
}: SidebarSlotProps) {
  const handlers = buildSidebarHandlers({ nav, workspace, extras });
  const companionTopic = extras.companion?.config.topicId
    ? workspace.topics.find((t) => t.id === extras.companion?.config.topicId) ?? null
    : null;

  return (
    <>
      <Sidebar
        onOpenMemberSettings={modals.openMemberSettings}
        onGroupsChanged={workspace.applyGroups}
        onSetPrimaryProject={actions.handleSetTopicPrimaryProject}
        onRegisterProjectPath={actions.handleRegisterProjectPath}
        projects={workspace.projects}
        unassignedTopicGroups={workspace.unassignedTopicGroups}
        width={prefs.effectiveSidebarWidth}
        topics={displayTopics}
        archivedTopics={workspace.archivedTopics}
        archivedTopicsCount={workspace.archivedTopicsCount}
        archivedTopicsLoading={workspace.archivedTopicsLoading}
        onEnsureArchivedTopics={workspace.ensureArchivedTopicsLoaded}
        agents={workspace.agents}
        activeTopicId={nav.activeTopicId}
        chatViewActive={nav.chatViewActive}
        newTopicActive={nav.showDraftCanvas}
        inboxActive={nav.inboxOpen}
        inboxPendingCount={inboxPendingCount}
        inboxButtonRef={nav.inboxButtonRef}
        companion={extras.companion}
        companionTopic={companionTopic}
        onOpenCompanion={handlers.onOpenCompanion}
        friends={extras.friendsSnapshot?.friends ?? []}
        topicPendingCounts={windowState.topicPendingCounts}
        activeScheduleTopicIds={workspace.activeScheduleTopicIds}
        notificationsMuted={prefs.notificationPrefs.muted}
        onToggleMute={() => prefs.setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))}
        hideTopSearchBar={nav.customDesktopTitlebar}
        topHostSwitcher={topHostSwitcher}
        newTopicButtonPosition={prefs.newTopicButtonPosition}
        onSelectTopic={nav.openTopicById}
        onToggleInbox={nav.toggleInboxDrawer}
        onNewTopic={() => nav.startNewTopic()}
        onTogglePin={onTogglePin}
        onToggleMuteTopic={onToggleMuteTopic}
        locateTopicRef={locateTopicRef}
        onRenameTopic={handlers.onRenameTopic}
        onInsertTopicRef={handlers.onInsertTopicRef}
        onMarkTopicUnread={(t) => void workspace.handleMarkTopicUnread(t)}
        onMarkTopicRead={(t) => void workspace.handleMarkTopicRead(t)}
        onMarkTopicsRead={(ids) => workspace.handleMarkTopicsRead(ids)}
        manuallyUnreadTopicId={workspace.manuallyUnreadTopicId}
        onReorderTopics={(ids) => actions.handleReorderTopics(ids)}
        onArchiveTopic={(t) => void actions.handleArchiveTopic(t)}
        onUnarchiveTopic={(t) => void actions.handleUnarchiveTopic(t.id)}
        onDeleteTopic={(t) => void actions.handleDeleteTopicPermanently(t.id)}
        onSpawnSubtopic={(src) => void actions.handleSpawnSubtopic(src)}
        onDetachTopic={(t) => void actions.handleDetachTopic(t)}
        onNewTopicWithProject={(projectId) => nav.startNewTopic(projectId)}
        onDeleteProject={actions.handleDeleteProject}
        onOpenSearch={(q) => modals.openSearch(q)}
        onSearchQueryChange={modals.setSidebarQuery}
      />

      <PaneResizer
        side="left"
        variant="gutter"
        width={prefs.effectiveSidebarWidth}
        defaultWidth={SIDEBAR_WIDTH_SPEC.defaultWidth}
        minWidth={SIDEBAR_WIDTH_SPEC.minWidth}
        maxWidth={prefs.sidebarMaxWidth}
        label={prefs.i18nCtxValue.L("调整侧边栏宽度", "Resize sidebar")}
        onChange={(next) => {
          nav.setInboxOpen(false);
          prefs.setSidebarWidthPref(next);
        }}
        onCommit={(finalWidth) => prefs.setSidebarWidthPref(writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, finalWidth))}
        onReset={() => prefs.setSidebarWidthPref(writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, SIDEBAR_WIDTH_SPEC.defaultWidth))}
      />
    </>
  );
}

type SecondaryViewProps = Pick<
  AppWorkspaceShellProps,
  "nav" | "workspace" | "modals" | "extras" | "workbench" | "actions"
> & {
  socialChatSlot: React.ReactNode;
  hideSocialRail: boolean;
  onSocialChatSelected: () => void;
  onTogglePin: (t: Topic) => Promise<void>;
  onToggleMuteTopic: (t: Topic) => Promise<void>;
};

function AppKnowledgeSecondaryView({
  nav,
  workspace,
  modals,
  extras,
  actions,
  jumpToTopic,
}: Omit<
  SecondaryViewProps,
  "workbench" | "socialChatSlot" | "hideSocialRail" | "onSocialChatSelected" | "onTogglePin" | "onToggleMuteTopic"
> & {
  jumpToTopic: (topicId: string, msgId?: string) => void;
}) {
  if (nav.dataOpen) {
    return (
      <DataView
        onOpenStorage={() => {
          modals.setSettingsInitialTab("storage");
          modals.setSettingsOpen(true);
        }}
        refreshRevision={extras.commonsRevision}
        onTableCountChange={extras.setCommonsTableCount}
        agents={workspace.agents}
        projects={workspace.projects}
        memorySettingsTick={extras.memorySettingsTick}
        onMemorySettingsConsumed={() => extras.setMemorySettingsTick(0)}
        memoryFocusTick={extras.memoryFocusTick}
        onMemoryFocusConsumed={extras.consumeMemoryFocus}
        onOpenMemberSettings={() => modals.openMemberSettings()}
      />
    );
  }
  if (nav.usageOpen) {
    return (
      <UsagePage
        quotaTarget={modals.quotaTarget}
        onQuotaLocated={modals.clearQuotaTarget}
        onOpenAccountSettings={(target) => {
          modals.setSettingsProvider(target);
          modals.setSettingsInitialTab("accounts");
          modals.setSettingsOpen(true);
        }}
        agents={workspace.agents}
        onJumpToTopic={jumpToTopic}
      />
    );
  }
  if (nav.libraryOpen) {
    return (
      <LibraryView
        workspaceProjects={workspace.projects}
        onSummaryChange={nav.setLibraryCount}
        agents={workspace.agents}
        onOpenMemorySettings={() => {
          extras.setMemorySettingsTick((n) => n + 1);
          nav.openLibraryMemory();
        }}
        onOpenMemory={nav.openLibraryMemory}
        onOpenWorks={() => nav.openWorkLibrary()}
        onOpenCLITools={() => {
          modals.setSettingsFocusMemberAdd(false);
          modals.setSettingsInitialTab("cli");
          modals.setSettingsOpen(true);
        }}
      />
    );
  }
  const catGroupsHubAvailable = extras.groupsSnapshot
    ? extras.groupsSnapshot.hubAvailable !== false
    : !(extras.friendsSnapshot?.publicRelayDisabled && !extras.friendsSnapshot?.relayUrl);
  const directFriendUsesGroup = catGroupsHubAvailable && !extras.groupsSnapshot?.preferDirectFriendTopic;
  return (
    <WorksLibrary
      works={workspace.works}
      agents={workspace.agents}
      activeWorkId={nav.activeWorkId}
      activeWorkVersion={nav.activeWorkVersion}
      onSelectWork={(workId, version) => nav.setActiveWork(workId, version ?? null)}
      onJumpToTopic={jumpToTopic}
      onOpenPreviewPlugins={modals.openPreviewPlugins}
      onQuoteWork={actions.handleQuoteWork}
      onWorkUpdated={workspace.upsertWork}
      onWorkDeleted={workspace.removeWork}
      shareContext={{
        friends: extras.friendsSnapshot?.friends ?? [],
        catGroups: extras.groupsSnapshot?.groups ?? [],
        myDeviceId: extras.groupsSnapshot?.myDeviceId ?? extras.friendsSnapshot?.deviceId ?? "",
        catGroupsHubAvailable: directFriendUsesGroup,
        onJumpToTopic: jumpToTopic,
      }}
    />
  );
}

function AppSecondaryView(props: SecondaryViewProps) {
  const {
    nav, workspace, extras, workbench, actions,
    socialChatSlot, hideSocialRail, onSocialChatSelected, onTogglePin, onToggleMuteTopic,
  } = props;
  const jumpToTopic = (topicId: string, msgId?: string) => {
    nav.openTopicById(topicId);
    workbench.setSceneExpanded(false);
    workbench.requestFocusMessage(topicId, msgId);
  };

  if (nav.activeSidebarSlot) {
    return (
      <PluginViewFrame
        mode="sidebar_nav"
        pluginId={nav.activeSidebarSlot.pluginId}
        entry={nav.activeSidebarSlot.entry}
        title={nav.activeSidebarSlot.title}
        onClose={nav.clearPluginNav}
      />
    );
  }
  if (nav.friendsOpen) {
    const catGroupsHubAvailable = extras.groupsSnapshot
      ? extras.groupsSnapshot.hubAvailable !== false
      : !(extras.friendsSnapshot?.publicRelayDisabled && !extras.friendsSnapshot?.relayUrl);
    return (
      <Suspense fallback={null}>
        <FriendsView
          agents={workspace.agents}
          snapshot={extras.friendsSnapshot}
          onSnapshotChange={extras.setFriendsSnapshot}
          activeTab={nav.friendsSubTab}
          onActiveTabChange={nav.setFriendsSubTab}
          socialItems={nav.socialItems}
          chatsUnreadCount={nav.friendsUnreadCount}
          activeChatTopicId={nav.activeTopicId}
          manuallyUnreadTopicId={workspace.manuallyUnreadTopicId}
          hubAvailable={catGroupsHubAvailable}
          hideRail={hideSocialRail}
          chatSlot={socialChatSlot}
          onSelectChatTopic={(tid) => {
            onSocialChatSelected();
            nav.openTopicById(tid);
          }}
          onGroupCreated={(tid) => {
            void extras.refreshGroups();
            void workspace.refreshTopics();
            nav.openTopicById(tid, { externalKey: "clowder:group:" });
          }}
          onTogglePinTopic={onTogglePin}
          onToggleMuteTopic={onToggleMuteTopic}
          onMarkTopicUnread={(t) => void workspace.handleMarkTopicUnread(t)}
          onMarkTopicRead={(t) => void workspace.handleMarkTopicRead(t)}
          onArchiveTopic={(t) => void actions.handleArchiveTopic(t)}
          onDeleteTopic={(t) => void actions.handleDeleteTopicPermanently(t.id)}
          onOpenFriendTopic={async (deviceId) => {
            const tp = await api.ensureFriendTopic(deviceId);
            workspace.updateKnownTopic(tp);
            await Promise.all([workspace.refreshTopics(), extras.refreshGroups()]);
            nav.openTopicById(tp.id, tp);
          }}
          onScoutInCompanion={async (promptText) => {
            let snap = extras.companion;
            if (!snap || !snap.config.topicId) {
              try {
                snap = await api.getCompanion();
                extras.setCompanion(snap);
              } catch {
                return;
              }
            }
            const tid = snap.config.topicId;
            if (!tid) return;
            if (!workspace.topics.some((t) => t.id === tid)) await workspace.refreshTopics();
            updateTopicDraft(tid, (prev) => ({ ...prev, text: promptText }));
            nav.openTopicById(tid);
          }}
        />
      </Suspense>
    );
  }
  if (nav.schedulesOpen) {
    return (
      <Suspense fallback={null}>
        <SchedulesView
          agents={workspace.agents}
          projects={workspace.projects}
          topics={workspace.topics}
          schedules={workspace.schedules}
          paseoAvailable={workspace.paseoAvailable}
          refreshRevision={workspace.schedulesRevision}
          onRefresh={workspace.refreshSchedules}
          onJumpToTopic={jumpToTopic}
        />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <AppKnowledgeSecondaryView {...props} jumpToTopic={jumpToTopic} />
    </Suspense>
  );
}

function AppNavRailSlot({
  nav,
  workspace,
  modals,
  extras,
  multiHost,
  inboxPendingCount,
}: Pick<AppWorkspaceShellProps, "nav" | "workspace" | "modals" | "extras" | "multiHost" | "inboxPendingCount">) {
  const toggleView = (active: boolean, open: () => void) =>
    active ? nav.returnToChatView() : open();

  return (
    <NavRail
      workspaceActive={nav.chatViewActive}
      workspaceAttentionCount={inboxPendingCount}
      worksActive={nav.worksOpen}
      worksCount={workspace.works.length}
      libraryActive={nav.libraryOpen}
      libraryCount={nav.libraryCount}
      usageActive={nav.usageOpen}
      dataActive={nav.dataOpen}
      dataCount={extras.commonsTableCount}
      dataLivePulse={extras.commonsJustUpdated}
      schedulesActive={nav.schedulesOpen}
      schedulesCount={workspace.schedulesActiveCount}
      schedulesRunning={workspace.schedulesRunning}
      schedulesErrorCount={workspace.schedulesErrorCount}
      friendsActive={nav.friendsOpen}
      friendsCount={extras.friendsSnapshot?.friends.length ?? 0}
      friendsOnlineCount={extras.friendsOnlineCount}
      friendsPendingCount={extras.friendsSnapshot?.incomingRequests?.length ?? 0}
      friendsUnreadCount={nav.friendsUnreadCount}
      friendsHasAttention={nav.friendsHasAttention}
      activePluginKey={nav.activeSidebarSlot?.key ?? null}
      settingsOpen={modals.settingsOpen}
      cliUpdatableCount={multiHost.isRestrictedRemote ? 0 : nav.cliUpdatableCount}
      onOpenWorkspace={nav.returnToChatView}
      onOpenWorks={() => toggleView(nav.worksOpen, () => nav.openWorkLibrary(null, null))}
      onOpenLibrary={
        multiHost.isRestrictedRemote ? undefined : () => toggleView(nav.libraryOpen, nav.openLibraryView)
      }
      onOpenUsage={() => toggleView(nav.usageOpen, nav.openUsageView)}
      onOpenData={() => toggleView(nav.dataOpen, nav.openDataView)}
      onOpenSchedules={() => toggleView(nav.schedulesOpen, nav.openSchedulesView)}
      onOpenFriends={nav.openFriendsView}
      onOpenPluginSlot={(slot) =>
        toggleView(nav.activeSidebarSlot?.key === slot.key, () => nav.openPluginSlot(slot.key))
      }
      onOpenSettings={() => {
        if (multiHost.isRestrictedRemote) {
          multiHost.openLocalDevicesSettings(() => modals.openSettingsTab("devices"));
          return;
        }
        modals.setSettingsFocusMemberAdd(false);
        modals.setSettingsInitialTab("general");
        modals.setSettingsOpen(true);
      }}
    />
  );
}

function AppNewTopicDraftSlot({
  nav,
  workspace,
  modals,
  extras,
  actions,
}: Pick<
  AppWorkspaceShellProps,
  "nav" | "workspace" | "modals" | "extras" | "actions"
>) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return (
    <NewTopicDraft
      loopDraftKey={nav.loopDraftKey}
      projects={workspace.projects}
      agents={workspace.agents}
      harnesses={extras.harnesses}
      harnessesError={extras.harnessesError}
      onRefreshHarnesses={extras.refreshHarnesses}
      topics={workspace.topics}
      works={workspace.works}
      companionGreeting={extras.companion?.config.greeting ?? null}
      onClearGreeting={async () => {
        extras.setCompanion(await api.clearCompanionGreeting());
      }}
      focusTick={nav.newTopicFocusTick}
      presetProject={nav.newTopicPresetProject}
      onRegisterProjectPath={actions.handleRegisterProjectPath}
      onDeleteProject={actions.handleDeleteProject}
      onAgentsChanged={workspace.refreshAgents}
      onOpenMemberSettings={() => {
        modals.setSettingsFocusMemberAdd(false);
        modals.setSettingsMemberOpenTemplates(false);
        modals.setSettingsInitialTab("members");
        modals.setSettingsOpen(true);
      }}
      onOpenMemberTemplates={(memberId) => modals.openMemberTemplates(memberId)}
      onOpenSettingsTab={(tab, focusAdapter) => modals.openSettingsTab(tab, focusAdapter)}
      onRequestHarnessLogin={(req) => modals.setLoginRequest(req)}
      onOpenWork={(workId, version) => nav.openWorkLibrary(workId, version)}
      onOpenWorks={() => nav.openWorkLibrary(null, null)}
      onCreateAndSend={async ({
        title, projectId, leadAgentId, endlessMode, agentEfforts, firstMessage, attachmentIds, snapshot,
      }) => {
        const created = await api.createTopic({
          title: title || "", leadAgentId, endlessMode,
          projectIds: projectId ? [projectId] : [], agentEfforts,
        });
        try {
          await api.postMessage(created.id, firstMessage, { attachmentIds });
        } catch (error) {
          recoverFailedSend(created.id, draftForCreatedTopic(created.id, snapshot), error);
        }
        workspace.updateKnownTopic(created);
        if (mounted.current) {
          nav.setCreatingNewTopic(false);
          nav.setActiveTopicId(created.id);
        }
        void workspace.refreshTopics(error => reportTopicRefreshFailure(created.id, error));
      }}
    />
  );
}

export function AppWorkspaceShell(props: AppWorkspaceShellProps) {
  const {
    nav, activeTopic, activeTopicWorks, approvalsById, onMigrationStarted, onOpenTopic,
    workspace, displayTopics, prefs, modals, extras, workbench, stream, worktrees, actions, windowState,
    multiHost, inboxPendingCount, topHostSwitcher,
  } = props;
  const hasSecondaryView = Boolean(
    nav.activeSidebarSlot || nav.friendsOpen || nav.schedulesOpen ||
    nav.dataOpen || nav.usageOpen || nav.libraryOpen || nav.worksOpen,
  );
  const sidebarLocateRef = useRef<((topic: Topic) => void) | null>(null);
  const [socialThreadOpen, setSocialThreadOpen] = useState(false);
  const [narrowSocialRailOpen, setNarrowSocialRailOpen] = useState(false);
  useEffect(() => {
    if (!nav.friendsOpen || !socialThreadOpen) setNarrowSocialRailOpen(false);
  }, [nav.friendsOpen, socialThreadOpen]);
  const hideSocialRail =
    nav.friendsOpen &&
    nav.friendsSubTab === "chats" &&
    shouldCollapseSocialRailForThread(prefs.viewportWidth, socialThreadOpen, narrowSocialRailOpen);
  const showSocialRailToggle =
    nav.friendsOpen &&
    nav.friendsSubTab === "chats" &&
    socialThreadOpen &&
    prefs.viewportWidth <= SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX;
  const { L } = prefs.i18nCtxValue;
  const handleTogglePin = async (t: Topic) => {
    try {
      const updated = await api.updateTopic(t.id, { pinned: !t.pinned });
      workspace.updateKnownTopic(updated);
      await workspace.refreshTopics();
      const isSocialChat = isSocialChatTopic(updated);
      const title = updated.pinned ? L("已置顶", "Pinned") : L("已取消置顶", "Unpinned");
      const label = updated.pinned && !isSocialChat ? L("去置顶区", "Go to Pinned") : L("定位", "Locate");
      toast.dismiss("sidebar:pin-toggle");
      toast.success(title, {
        id: "sidebar:pin-toggle",
        placement: "below-topbar",
        durationMs: isSocialChat ? 2600 : 5200,
        action: isSocialChat ? undefined : { label, onClick: () => sidebarLocateRef.current?.(updated) },
      });
    } catch {
      toast.dismiss("sidebar:pin-toggle");
      toast.error(L("置顶操作失败，请重试", "Failed to update pin. Retry."), {
        id: "sidebar:pin-toggle",
        placement: "below-topbar",
      });
    }
  };
  const handleToggleMuteTopic = async (t: Topic) => {
    try {
      const updated = await api.updateTopic(t.id, { muted: !t.muted });
      workspace.updateKnownTopic(updated);
      toast.dismiss("sidebar:mute-toggle");
      toast.success(
        updated.muted
          ? L("已开启消息免打扰", "Notifications muted")
          : L("已恢复消息提醒", "Notifications unmuted"),
        { id: "sidebar:mute-toggle", placement: "below-topbar", durationMs: 2400 },
      );
    } catch (err) {
      toast.dismiss("sidebar:mute-toggle");
      toast.error(
        err instanceof Error && err.message
          ? err.message
          : L("免打扰设置失败，请重试", "Failed to update mute setting. Retry."),
        {
          id: "sidebar:mute-toggle",
          placement: "below-topbar",
        },
      );
    }
  };

  const renderTopicPane = (topic: Topic) => (
    <TopicWorkbenchPane
      onNewTopicFromLoop={(loop) => {
        const key = newTopicDraftKey(relayClient.getActiveHostId()) + ":loop:" + loop.id;
        if (getTopicDraft(key) === EMPTY_DRAFT) {
          updateTopicDraft(key, { text: loopDraftText(loop), attachments: [] });
        }
        nav.startNewTopic(undefined, key);
      }}
      activeTopic={topic}
      activeTopicWorks={activeTopicWorks}
      approvalsById={approvalsById}
      workspace={workspace}
      prefs={prefs}
      modals={modals}
      extras={extras}
      workbench={workbench}
      stream={stream}
      worktrees={worktrees}
      actions={actions}
      openTopicById={nav.openTopicById}
      openWorkLibrary={nav.openWorkLibrary}
      onOpenTopic={onOpenTopic}
      onTogglePin={handleTogglePin}
      onToggleMute={handleToggleMuteTopic}
      onChatCanvasMounted={nav.reportChatCanvasMounted}
      windowFocused={windowState.windowFocused}
      socialRailVisible={!hideSocialRail}
      showSocialRailToggle={showSocialRailToggle}
      onToggleSocialRail={() => setNarrowSocialRailOpen((v) => !v)}
      onSocialThreadOpenChange={setSocialThreadOpen}
    />
  );

  const socialChatSlot =
    nav.friendsOpen && nav.friendsSubTab === "chats" && activeTopic && isSocialChatTopic(activeTopic)
      ? renderTopicPane(activeTopic)
      : null;

  return (
    <div className="app-shell">
      <AppNavRailSlot
        nav={nav}
        workspace={workspace}
        modals={modals}
        extras={extras}
        multiHost={multiHost}
        inboxPendingCount={inboxPendingCount}
      />

      {!nav.friendsOpen && (
        <AppSidebarSlot
          nav={nav}
          workspace={workspace}
          displayTopics={displayTopics}
          prefs={prefs}
          modals={modals}
          extras={extras}
          actions={actions}
          windowState={windowState}
          inboxPendingCount={inboxPendingCount}
          topHostSwitcher={topHostSwitcher}
          onTogglePin={handleTogglePin}
          onToggleMuteTopic={handleToggleMuteTopic}
          locateTopicRef={sidebarLocateRef}
        />
      )}

      <main
        className="main-island"
        style={{ "--reading-pref": prefs.readingWidth + "px" } as React.CSSProperties}
      >
        {hasSecondaryView ? (
          <AppSecondaryView
            nav={nav}
            workspace={workspace}
            modals={modals}
            extras={extras}
            workbench={workbench}
            actions={actions}
            socialChatSlot={socialChatSlot}
            hideSocialRail={hideSocialRail}
            onSocialChatSelected={() => setNarrowSocialRailOpen(false)}
            onTogglePin={handleTogglePin}
            onToggleMuteTopic={handleToggleMuteTopic}
          />
        ) : nav.resolvingTopic ? null : !nav.showDraftCanvas && activeTopic && !isSocialChatTopic(activeTopic) ? (
          renderTopicPane(activeTopic)
        ) : (
          <AppNewTopicDraftSlot
            key={nav.loopDraftKey}
            nav={nav}
            workspace={workspace}
            modals={modals}
            extras={extras}
            actions={actions}
          />
        )}
      </main>

      <AppModals
        inboxOpen={nav.inboxOpen}
        onCloseInbox={() => nav.setInboxOpen(false)}
        activeTopicId={nav.activeTopicId}
        activeInboxKey={nav.activeInboxKey}
        onSetActiveInboxKey={nav.setActiveInboxKey}
        inboxButtonRef={nav.inboxButtonRef}
        customDesktopTitlebar={nav.customDesktopTitlebar}
        openTopicById={nav.openTopicById}
        usageActive={nav.usageOpen} openUsageView={nav.openUsageView}
        openWorkLibrary={nav.openWorkLibrary}
        onMigrationStarted={onMigrationStarted}
        workspace={workspace}
        prefs={prefs}
        modals={modals}
        extras={extras}
        workbench={workbench}
        actions={actions}
        windowState={windowState}
        multiHost={multiHost}
      />
    </div>
  );
}
