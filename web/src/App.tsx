import { clearHiddenQuotaTarget, openUsageViewFlow } from "./lib/quotaDisplay";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { AppWorkspaceShell } from "./components/app/AppWorkspaceShell";
import { DesktopTitlebar } from "./components/DesktopTitlebar";
import { getScenePane } from "./components/app/scenePane";
import { IcedAmericanoHost } from "./components/IcedAmericanoHost";
import { HostSwitcher } from "./components/HostSwitcher";
import { GlobalContextMenu } from "./ui/GlobalContextMenu";
import { GlobalToast } from "./ui/GlobalToast";
import { GlobalTooltip } from "./ui/GlobalTooltip";
import { TopicLinkProvider } from "./ui/TopicLinkContext";
import { useAppModals } from "./hooks/useAppModals";
import { useAppNavigationState } from "./hooks/useAppNavigation";
import { useSocialHubCoordination, useSocialSpaceRouter } from "./hooks/useSocialSpace";
import { useAppPreferences } from "./hooks/useAppPreferences";
import { useCompanionAndExtras } from "./hooks/useCompanionAndExtras";
import { useDesktopMultiHost } from "./hooks/useDesktopMultiHost";
import { useDesktopWindowAndBadges, useDesktopWindowFocus } from "./hooks/useDesktopWindowAndBadges";
import { useGlobalEventStream } from "./hooks/useGlobalEventStream";
import { useNavigationHistory } from "./hooks/useNavigationHistory";
import { useTopicActions } from "./hooks/useTopicActions";
import { useTopicStream } from "./hooks/useTopicStream";
import { useTopicWorkbench } from "./hooks/useTopicWorkbench";
import { useTopicWorktrees } from "./hooks/useTopicWorktrees";
import { useWorkspaceData } from "./hooks/useWorkspaceData";
import { isCompanionDailyTopic, isGlobalEventsConnected, isSocialChatTopic, type Approval, type Topic, type Work } from "./lib/api";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "./lib/cliUpdate";
import {
  getDesktopPlatform,
  hasCustomDesktopTitlebar,
  supportsEmbeddedBrowser,
} from "./lib/desktopBridge";
import {
  consumeOpenLocalDevicesSettings,
  mergeCrossHostPendingEntries,
} from "./lib/desktopHostSync";
import { I18nContext } from "./lib/i18n";
import { projectTopicsForDisplay } from "./lib/inbox";
import { openQuickBrowserLink } from "./lib/openRouter";
import { SCENE_OVERLAY_BREAKPOINT_PX } from "./lib/paneWidth";
import { resolveViewedChatTopicId } from "./lib/socialPlaza";
import { UIStyleContext } from "./lib/uiStyle";
import { VIEW_CACHE_KEYS, deleteCachedByPrefix } from "./lib/viewCache";
import { makeWorkCenterTab } from "./lib/workbenchTabs";

const EMPTY_TOPIC_WORKS: Work[] = [];

function useAppTopicCoordination(params: {
  nav: ReturnType<typeof useAppNavigationState>;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
  activeTopic: Topic | null;
  viewingActiveChat: boolean;
  isActiveSocialChat: boolean;
  socialHasAlerts: boolean;
  isInSocialSpace: () => boolean;
  openTopicById: (id: string, topicHint?: Pick<Topic, "externalKey"> | null) => void;
}) {
  const { nav, workspace, prefs, modals, extras, windowState, activeTopic, viewingActiveChat, isActiveSocialChat, socialHasAlerts, isInSocialSpace, openTopicById } = params;
  const streamCallbacksRef = useRef<{
    scheduleWorktreeRefresh: (topicId: string | null) => void;
    onTopicUpdated: (updated: Topic) => void;
  }>({ scheduleWorktreeRefresh: () => {}, onTopicUpdated: () => {} });
  const scheduleWorktreeRefreshProxy = useCallback((topicId: string | null) => {
    streamCallbacksRef.current.scheduleWorktreeRefresh(topicId);
  }, []);
  const handleTopicUpdatedProxy = useCallback((updated: Topic) => {
    streamCallbacksRef.current.onTopicUpdated(updated);
  }, []);

  const stream = useTopicStream({
    activeTopic, activeTopicId: nav.activeTopicId, activeTopicIdRef: nav.activeTopicIdRef,
    creatingNewTopicRef: nav.creatingNewTopicRef, topicsRef: workspace.topicsRef,
    externalTopicRef: workspace.externalTopicRef, activeViewedTopicId: windowState.activeViewedTopicId,
    manuallyUnreadTopicId: workspace.manuallyUnreadTopicId,
    topics: workspace.topics,
    setActiveTopicId: nav.setActiveTopicId, setLoginRequest: modals.setLoginRequest,
    markReadIfVisible: workspace.markReadIfVisible,
    scheduleWorktreeRefresh: scheduleWorktreeRefreshProxy, onTopicUpdated: handleTopicUpdatedProxy,
    removeKnownTopic: workspace.removeKnownTopic, isInSocialSpace,
  });

  const worktrees = useTopicWorktrees({
    viewingActiveChat, activeTopic, activeTopicId: nav.activeTopicId,
    creatingNewTopic: nav.creatingNewTopic, fsReconnectTick: stream.fsReconnectTick,
  });
  streamCallbacksRef.current.scheduleWorktreeRefresh = worktrees.scheduleWorktreeRefresh;

  const approvalsById = useMemo(() => {
    const map = new Map<string, Approval>();
    for (const a of stream.topicApprovals) map.set(a.id, a);
    for (const a of workspace.handledApprovals) map.set(a.id, a);
    for (const a of workspace.pendingApprovals) map.set(a.id, a);
    return map;
  }, [stream.topicApprovals, workspace.pendingApprovals, workspace.handledApprovals]);

  const workbench = useTopicWorkbench({
    activeTopic, activeTopicId: nav.activeTopicId, works: workspace.works, approvalsById,
    companion: extras.companion, viewportWidth: prefs.viewportWidth, sceneMaxWidth: prefs.sceneMaxWidth,
    comfortableReaderWidth: prefs.comfortableReaderWidth, defaultSceneWidthPref: prefs.defaultSceneWidthPref,
    onOpenSearch: () => modals.openSearch(),
  });
  nav.closeRefPickerRef.current = () => workbench.setRefPickerOpen(false);

  const needsWorks = Boolean(
    nav.worksOpen ||
      workbench.sceneOpen ||
      activeTopic?.endlessMode ||
      stream.resolvedTopicMessages.some(
        (m) => (m.workRefs?.length ?? 0) > 0 || m.content.includes("work:"),
      ),
  );
  useEffect(() => {
    if (needsWorks) workspace.ensureWorksLoaded();
  }, [needsWorks, workspace.ensureWorksLoaded]);

  const needsSocialAvatars = Boolean(
    nav.friendsOpen || isActiveSocialChat || workbench.sceneOpen || socialHasAlerts,
  );
  useEffect(() => {
    if (needsSocialAvatars) extras.ensureSocialAvatarsLoaded();
  }, [needsSocialAvatars, extras.ensureSocialAvatarsLoaded]);

  const { setFocusComposerTick } = workbench;
  const { setInboxOpen } = nav;
  const { setSettingsOpen } = modals;
  const handleFocusComposer = useCallback(() => setFocusComposerTick((t) => t + 1), [setFocusComposerTick]);
  const handleCloseInboxAndSettings = useCallback(() => {
    setInboxOpen(false);
    setSettingsOpen(false);
  }, [setSettingsOpen, setInboxOpen]);

  function startNewTopic(projectId?: string | null, loop?: typeof nav.loopDraftKey) {
    if (projectId === undefined && activeTopic && !isCompanionDailyTopic(activeTopic) && !isSocialChatTopic(activeTopic)) {
      projectId = activeTopic.projects[0]?.id ?? null;
    }
    nav.startNewTopic(projectId, loop);
  }

  const actions = useTopicActions({
    activeTopic, activeTopicId: nav.activeTopicId, topics: workspace.topics,
    topicsRef: workspace.topicsRef, knownTopicsRef: workspace.knownTopicsRef,
    setTopics: workspace.setTopics, setExternalTopic: workspace.setExternalTopic,
    setActiveTopicId: nav.setActiveTopicId, updateKnownTopic: workspace.updateKnownTopic,
    removeKnownTopic: workspace.removeKnownTopic,
    refreshTopics: workspace.refreshTopics, refreshProjects: workspace.refreshProjects,
    removeTopicApprovals: workspace.removeTopicApprovals,
    openTopicById, removeTopicWorkbenchState: workbench.removeTopicWorkbenchState,
    onFocusComposer: handleFocusComposer, onStartNewTopicDraft: () => startNewTopic(),
    onCloseInboxAndSettings: handleCloseInboxAndSettings,
  });

  const globalStream = useGlobalEventStream({
    activeTopicId: nav.activeTopicId, viewingActiveChat, openTopicById,
    onFocusMessage: workbench.requestFocusMessage,
    openWorkLibrary: nav.openWorkLibrary, setSceneExpanded: workbench.setSceneExpanded,
    onWorkOpen: (ev) => {
      const targetTopicId = ev.topicId || ev.work.topicId;
      if (targetTopicId) {
        workbench.openWorkbenchTab(targetTopicId, makeWorkCenterTab(ev.work, ev.version));
      } else {
        nav.openWorkLibrary(ev.work.id, ev.version ?? null);
      }
    },
    setActiveTopicId: nav.setActiveTopicId, getCurrentFocusContext: nav.getCurrentFocusContext, isInSocialSpace,
    workspace, prefs, extras, worktrees,
    onCommonsChanged: () => {
      deleteCachedByPrefix(VIEW_CACHE_KEYS.commonsRowsPrefix);
      extras.triggerCommonsUpdatedPulse();
      void extras.refreshCommonsCount(true);
    },
  });
  streamCallbacksRef.current.onTopicUpdated = globalStream.onTopicUpdated;

  return { stream, worktrees, approvalsById, workbench, actions, startNewTopic };
}

function useAppRuntimeState(nav: ReturnType<typeof useAppNavigationState>) {
  const isInSocialSpace = useCallback(
    () => nav.navFlagsRef.current.secondaryView === "friends",
    [nav.navFlagsRef],
  );
  const workspace = useWorkspaceData({
    activeTopicId: nav.activeTopicId,
    creatingNewTopic: nav.creatingNewTopic,
    activeTopicIdRef: nav.activeTopicIdRef,
    creatingNewTopicRef: nav.creatingNewTopicRef,
    setActiveTopicId: nav.setActiveTopicId,
    setActiveWorkId: nav.setActiveWorkId,
    getCurrentFocusContext: nav.getCurrentFocusContext,
    isInSocialSpace,
  });
  const prefs = useAppPreferences({ onAgentsSnapshot: workspace.setAgents, friendsOpen: nav.friendsOpen });
  const modals = useAppModals();

  const { openTopicById, extrasGroupsRef } = useSocialSpaceRouter({
    nav,
    topicsRef: workspace.topicsRef,
    knownTopicsRef: workspace.knownTopicsRef,
    externalTopicRef: workspace.externalTopicRef,
    clearManualUnread: workspace.clearManualUnread,
  });

  const openSchedulesView = useCallback(() => {
    nav.openSchedulesSecondaryView();
    void workspace.refreshSchedules();
  }, [nav.openSchedulesSecondaryView, workspace.refreshSchedules]);

  const extras = useCompanionAndExtras({
    activeTopicIdRef: nav.activeTopicIdRef,
    topicsRef: workspace.topicsRef,
    openTopicById,
    refreshTopics: workspace.refreshTopics,
    closeSettings: modals.closeSettings,
  });
  extrasGroupsRef.current = extras.groupsSnapshot;

  const activeTopic =
    workspace.topics.find((t) => t.id === nav.activeTopicId) ??
    (workspace.externalTopic?.id === nav.activeTopicId ? workspace.externalTopic : null);
  const isActiveSocialChat = Boolean(activeTopic && isSocialChatTopic(activeTopic));
  nav.spaceMemoryRef.current.activeTopicIsSocialChat = isActiveSocialChat;

  const viewingActiveChat = Boolean(
    resolveViewedChatTopicId({
      activeTopicId: nav.activeTopicId,
      mountedChatTopicId: nav.mountedChatTopicId,
      secondaryView: nav.secondaryView,
      friendsSubTab: nav.friendsSubTab,
      creatingNewTopic: nav.creatingNewTopic,
      isActiveSocialChat,
    }),
  );
  const focusState = useDesktopWindowFocus({
    pendingApprovals: workspace.pendingApprovals,
    activeTopicId: nav.activeTopicId,
    viewingActiveChat,
    onToggleSearch: modals.toggleSearch,
  });
  nav.windowFocusedRef.current = focusState.windowFocused;

  const prevWindowFocusedRef = useRef(focusState.windowFocused);
  useEffect(() => {
    const wasFocused = prevWindowFocusedRef.current;
    prevWindowFocusedRef.current = focusState.windowFocused;
    if (!wasFocused && focusState.windowFocused && !isGlobalEventsConnected()) {
      void workspace.refreshInbox({ pendingOnly: true });
      void workspace.refreshTopics();
    }
  }, [focusState.windowFocused, workspace.refreshInbox, workspace.refreshTopics]);

  const displayTopics = useMemo(
    () =>
      projectTopicsForDisplay(workspace.topics, {
        activeViewedTopicId: focusState.activeViewedTopicId,
        manuallyUnreadTopicId: workspace.manuallyUnreadTopicId,
      }),
    [workspace.topics, focusState.activeViewedTopicId, workspace.manuallyUnreadTopicId],
  );

  const socialHub = useSocialHubCoordination({
    nav,
    topics: displayTopics,
    activeTopic,
    isActiveSocialChat,
    groupsSnapshot: extras.groupsSnapshot,
    friends: extras.friendsSnapshot?.friends ?? [],
    friendsDeviceId: extras.friendsSnapshot?.deviceId ?? "",
    incomingRequestsCount: extras.friendsSnapshot?.incomingRequests?.length ?? 0,
    topicPendingCounts: focusState.topicPendingCounts,
    activeViewedTopicId: focusState.activeViewedTopicId,
    manuallyUnreadTopicId: workspace.manuallyUnreadTopicId,
    refreshFriends: extras.refreshFriends,
    refreshGroups: extras.refreshGroups,
  });

  const handleChangeTrayHidePreview = useCallback(
    (hidePreview: boolean) => {
      prefs.setNotificationPrefs((prev) =>
        prev.trayFriendHidePreview === hidePreview ? prev : { ...prev, trayFriendHidePreview: hidePreview },
      );
    },
    [prefs.setNotificationPrefs],
  );

  const windowState = useDesktopWindowAndBadges({
    focusState,
    topics: displayTopics,
    manuallyUnreadTopicId: workspace.manuallyUnreadTopicId,
    pendingApprovals: workspace.pendingApprovals,
    socialItems: socialHub.socialItems,
    catPresets: prefs.catPresets,
    notificationPrefs: prefs.notificationPrefs,
    onChangeTrayHidePreview: handleChangeTrayHidePreview,
    uiStyle: prefs.uiStyle,
    resolvedLocale: prefs.resolvedLocale,
  });

  const openLibraryMemory = useCallback(() => {
    extras.setMemoryFocusTick((n) => n + 1);
    nav.openDataView();
  }, [extras.setMemoryFocusTick, nav.openDataView]);

  const toggleInboxDrawer = useCallback(
    (onOpenExtra?: () => void) => {
      nav.setInboxOpen((prev) => {
        const next = !prev;
        if (next) {
          void workspace.refreshInbox();
          if (!isGlobalEventsConnected()) void workspace.refreshTopics();
          onOpenExtra?.();
        }
        return next;
      });
    },
    [workspace.refreshInbox, workspace.refreshTopics, nav.setInboxOpen],
  );

  const { clearQuotaTarget } = modals;
  useEffect(() => {
    clearHiddenQuotaTarget(nav.usageOpen, clearQuotaTarget);
  }, [nav.usageOpen, clearQuotaTarget]);

  useEffect(() => {
    if (modals.searchOpen || modals.settingsOpen) nav.setInboxOpen(false);
  }, [modals.searchOpen, modals.settingsOpen, nav.setInboxOpen]);

  const coord = useAppTopicCoordination({
    nav, workspace, prefs, modals, extras, windowState, activeTopic, viewingActiveChat,
    isActiveSocialChat,
    socialHasAlerts: socialHub.friendsBadgeSummary.unreadMessages > 0 || socialHub.friendsBadgeSummary.hasAttention,
    isInSocialSpace, openTopicById,
  });

  return {
    workspace, displayTopics, prefs, modals, extras, windowState, ...coord, ...socialHub,
    activeTopic, isActiveSocialChat, openTopicById, openSchedulesView,
    openLibraryMemory, toggleInboxDrawer,
  };
}

function buildAppShellNavProp(params: {
  nav: ReturnType<typeof useAppNavigationState>;
  rt: ReturnType<typeof useAppRuntimeState>;
  resolvingTopic: boolean;
  showDraftCanvas: boolean;
  cliUpdatableCount: number;
  customDesktopTitlebar: boolean;
}) {
  const { nav, rt, resolvingTopic, showDraftCanvas, cliUpdatableCount, customDesktopTitlebar } = params;
  return {
    chatViewActive: nav.chatViewActive, worksOpen: nav.worksOpen, libraryOpen: nav.libraryOpen,
    libraryCount: nav.libraryCount, setLibraryCount: nav.setLibraryCount,
    usageOpen: nav.usageOpen, dataOpen: nav.dataOpen, schedulesOpen: nav.schedulesOpen,
    friendsOpen: nav.friendsOpen, friendsSubTab: nav.friendsSubTab, setFriendsSubTab: nav.setFriendsSubTab,
    friendsUnreadCount: rt.friendsBadgeSummary.unreadMessages,
    friendsHasAttention: rt.friendsBadgeSummary.hasAttention,
    socialItems: rt.socialItems,
    activeSidebarSlot: nav.activeSidebarSlot,
    clearPluginNav: nav.clearPluginNav, inboxOpen: nav.inboxOpen, setInboxOpen: nav.setInboxOpen,
    inboxButtonRef: nav.inboxButtonRef, activeInboxKey: nav.activeInboxKey,
    setActiveInboxKey: nav.setActiveInboxKey, activeWorkId: nav.activeWorkId,
    activeWorkVersion: nav.activeWorkVersion,
    setActiveWork: (id: string | null, version?: number | null) => {
      nav.setActiveWorkId(id);
      nav.setActiveWorkVersion(version ?? null);
    },
    activeTopicId: nav.activeTopicId, setActiveTopicId: nav.setActiveTopicId,
    reportChatCanvasMounted: nav.reportChatCanvasMounted,
    setCreatingNewTopic: nav.setCreatingNewTopic, newTopicFocusTick: nav.newTopicFocusTick, loopDraftKey: nav.loopDraftKey,
    newTopicPresetProject: nav.newTopicPresetProject, resolvingTopic, showDraftCanvas,
    cliUpdatableCount, customDesktopTitlebar, openTopicById: rt.openTopicById,
    openWorkLibrary: nav.openWorkLibrary, openLibraryView: nav.openLibraryView,
    openUsageView: () => openUsageViewFlow(rt.modals.clearQuotaTarget, nav.openUsageView), openDataView: nav.openDataView,
    openLibraryMemory: rt.openLibraryMemory, openSchedulesView: rt.openSchedulesView,
    openFriendsView: rt.openFriendsView, openPluginSlot: nav.openPluginSlot,
    returnToChatView: nav.returnToChatView, toggleInboxDrawer: rt.toggleInboxDrawer,
    startNewTopic: rt.startNewTopic,
  };
}

function buildDesktopHostSwitchers(params: {
  multiHost: ReturnType<typeof useDesktopMultiHost>;
  countByHost: Record<string, number>;
  otherHostsCount: number;
  customDesktopTitlebar: boolean;
  desktopPlatform: string;
  onManageDevices: () => void;
}) {
  const { multiHost, countByHost, otherHostsCount, customDesktopTitlebar, desktopPlatform, onManageDevices } = params;
  if (multiHost.localHost.remoteDisabled) return { titlebarHostSwitcher: undefined, sidebarHostSwitcher: undefined };
  const shortcutLabel = desktopPlatform === "darwin" ? "⌘⇧D" : "Ctrl+Shift+D";
  const shared = {
    activeHostId: multiHost.activeHostId,
    activeHostName: multiHost.activeHostName,
    isRemoteHost: multiHost.isRemoteHost,
    localHost: multiHost.localHost,
    hosts: multiHost.hosts,
    countByHost,
    otherHostsCount,
    shortcutLabel,
    onSelectHost: multiHost.switchHost,
    onManageDevices,
  };
  return {
    titlebarHostSwitcher: customDesktopTitlebar ? <HostSwitcher {...shared} /> : undefined,
    sidebarHostSwitcher:
      !customDesktopTitlebar && (multiHost.hosts.length > 0 || multiHost.isRemoteHost)
        ? <HostSwitcher variant="sidebar" {...shared} />
        : undefined,
  };
}

export function App() {
  const multiHost = useDesktopMultiHost();
  const nav = useAppNavigationState(multiHost.activeHostId);
  const rt = useAppRuntimeState(nav);
  const cliUpdateView = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const cliUpdatableCount = getCLIUpdateBadgeCount(cliUpdateView);

  const { initialJump } = nav;
  const { requestFocusMessage } = rt.workbench;
  useEffect(() => {
    if (initialJump?.focusMessageId) {
      requestFocusMessage(initialJump.topicId, initialJump.focusMessageId);
    }
  }, [initialJump, requestFocusMessage]);

  const { openSettingsTab } = rt.modals;
  useEffect(() => {
    if (!multiHost.isRemoteHost && consumeOpenLocalDevicesSettings()) {
      openSettingsTab("devices");
    }
  }, [multiHost.isRemoteHost, openSettingsTab]);

  const mergedInbox = useMemo(
    () =>
      mergeCrossHostPendingEntries({
        activeHostId: multiHost.activeHostId,
        activeHostName: multiHost.activeHostName,
        activePendingApprovals: rt.workspace.pendingApprovals,
        activeTopics: rt.workspace.topics,
        otherHostsEntries: multiHost.otherHostsInbox,
      }),
    [
      multiHost.activeHostId,
      multiHost.activeHostName,
      multiHost.otherHostsInbox,
      rt.workspace.pendingApprovals,
      rt.workspace.topics,
    ],
  );

  function handleMigrationStarted(topic: Topic) {
    rt.workspace.updateKnownTopic(topic);
    rt.modals.setSettingsOpen(false);
    rt.openTopicById(topic.id);
    void rt.workspace.refreshTopics();
  }

  const knownMemberIds = useMemo(
    () => new Set(rt.workspace.agents.map((a) => a.id)),
    [rt.workspace.agents],
  );
  const openKnownMemberSettings = useCallback(
    (memberId?: string) => {
      if (memberId && !knownMemberIds.has(memberId)) return;
      rt.modals.openMemberSettings(memberId);
    },
    [knownMemberIds, rt.modals.openMemberSettings],
  );
  const openTopicLink = useCallback(
    (topicId: string, messageId?: string) => {
      rt.openTopicById(topicId);
      rt.workbench.setSceneExpanded(false);
      if (messageId) {
        rt.workbench.requestFocusMessage(topicId, messageId);
      }
    },
    [rt.openTopicById, rt.workbench.setSceneExpanded, rt.workbench.requestFocusMessage],
  );
  const hasCompanion = Boolean(rt.extras.companion);
  const topicLinkCtxValue = useMemo(
    () => ({
      topicTitles: rt.workspace.topicTitles,
      onSelectTopic: openTopicLink,
      onEnsureTopicTitles: rt.workspace.ensureTopicTitles,
      loopTitles: rt.extras.loopTitles,
      onSelectLoop: hasCompanion ? rt.extras.handleSelectCompanionLoop : undefined,
      onOpenMemberSettings: openKnownMemberSettings,
      knownMemberIds,
    }),
    [
      rt.workspace.topicTitles, openTopicLink, rt.workspace.ensureTopicTitles,
      rt.extras.loopTitles, hasCompanion, rt.extras.handleSelectCompanionLoop,
      openKnownMemberSettings, knownMemberIds,
    ],
  );

  const activeTopicId = rt.activeTopic?.id ?? null;
  const activeTopicWorks = useMemo(
    () => (activeTopicId ? rt.workspace.works.filter((w) => w.topicId === activeTopicId) : EMPTY_TOPIC_WORKS),
    [rt.workspace.works, activeTopicId],
  );
  const resolvingTopic =
    (!nav.creatingNewTopic && !rt.activeTopic && (!rt.workspace.topicsLoaded || Boolean(nav.activeTopicId))) ||
    (nav.chatViewActive && !nav.creatingNewTopic && rt.isActiveSocialChat);
  const showDraftCanvas = nav.chatViewActive && !resolvingTopic && (nav.creatingNewTopic || !rt.activeTopic);
  useNavigationHistory({
    nav, activeTopicId, isActiveSocialChat: rt.isActiveSocialChat, showDraftCanvas,
    openTopicById: rt.openTopicById, openFriendsView: rt.openFriendsView, openSchedulesView: rt.openSchedulesView,
    openUsageView: () => openUsageViewFlow(rt.modals.clearQuotaTarget, nav.openUsageView),
  });
  const customDesktopTitlebar = hasCustomDesktopTitlebar();
  const desktopPlatform = getDesktopPlatform();
  const handleManageDevices = useCallback(() => {
    multiHost.openLocalDevicesSettings(() => rt.modals.openSettingsTab("devices"));
  }, [multiHost, rt.modals]);
  const { titlebarHostSwitcher, sidebarHostSwitcher } = buildDesktopHostSwitchers({
    multiHost,
    countByHost: mergedInbox.countByHost,
    otherHostsCount: mergedInbox.otherHostsCount,
    customDesktopTitlebar,
    desktopPlatform,
    onManageDevices: handleManageDevices,
  });

  const shellNav = buildAppShellNavProp({
    nav, rt, resolvingTopic, showDraftCanvas, cliUpdatableCount, customDesktopTitlebar,
  });
  shellNav.toggleInboxDrawer = () =>
    rt.toggleInboxDrawer(() => {
      void multiHost.refreshOtherHostsInbox();
    });

  // Only a chat has a right pane. Resolving counts as a chat so switching topics never blinks the toggle.
  const chatOnPage = nav.friendsOpen
    ? nav.friendsSubTab === "chats" && rt.isActiveSocialChat
    : nav.chatViewActive && !showDraftCanvas;

  const shellContent = (
    <AppWorkspaceShell
      nav={shellNav}
      activeTopic={rt.activeTopic}
      activeTopicWorks={activeTopicWorks}
      approvalsById={rt.approvalsById}
      onMigrationStarted={handleMigrationStarted}
      onOpenTopic={(topicId) => {
        rt.openTopicById(topicId);
        if (rt.prefs.viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
          rt.extras.setCompanionPanelOpen(false);
        }
      }}
      workspace={rt.workspace}
      displayTopics={rt.displayTopics}
      prefs={rt.prefs}
      modals={rt.modals}
      extras={rt.extras}
      workbench={rt.workbench}
      stream={rt.stream}
      worktrees={rt.worktrees}
      actions={rt.actions}
      windowState={rt.windowState}
      multiHost={multiHost}
      inboxPendingCount={mergedInbox.totalCount}
      topHostSwitcher={sidebarHostSwitcher}
    />
  );

  return (
    <I18nContext.Provider value={rt.prefs.i18nCtxValue}>
      <UIStyleContext.Provider value={rt.prefs.uiStyleCtxValue}>
        <TopicLinkProvider value={topicLinkCtxValue}>
          {customDesktopTitlebar ? (
            <div className="desktop-frame">
              <DesktopTitlebar
                platform={desktopPlatform}
                prefs={rt.prefs}
                onNewTopic={() => rt.startNewTopic()}
                scenePane={{ ...getScenePane(activeTopicId, rt.workbench, rt.extras), available: chatOnPage }}
                notificationsMuted={rt.prefs.notificationPrefs.muted}
                onToggleMute={() =>
                  rt.prefs.setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))
                }
                onOpenSearch={() => rt.modals.openSearch()}
                onOpenQuickBrowser={
                  supportsEmbeddedBrowser() && rt.activeTopic && !multiHost.isRemoteHost
                    ? () => void openQuickBrowserLink()
                    : undefined
                }
                hostSwitcher={titlebarHostSwitcher}
              />
              {shellContent}
            </div>
          ) : (
            shellContent
          )}
          <GlobalContextMenu />
          <GlobalTooltip />
          <GlobalToast hasDesktopTitlebar={customDesktopTitlebar} />
        </TopicLinkProvider>
      </UIStyleContext.Provider>
      <IcedAmericanoHost />
    </I18nContext.Provider>
  );
}
