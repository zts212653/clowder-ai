import { clearHiddenQuotaTarget, openUsageViewFlow } from "./lib/quotaDisplay";
import type React from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AppWorkspaceShell } from "./components/app/AppWorkspaceShell";
import { DesktopTitlebar } from "./components/DesktopTitlebar";
import { HostSwitcher } from "./components/HostSwitcher";
import { GlobalToast } from "./ui/GlobalToast";
import { GlobalTooltip } from "./ui/GlobalTooltip";
import { usePluginSlots } from "./ui/PluginViewFrame";
import { TopicLinkProvider } from "./ui/TopicLinkContext";
import { useAppModals } from "./hooks/useAppModals";
import { useAppPreferences } from "./hooks/useAppPreferences";
import { useCompanionAndExtras } from "./hooks/useCompanionAndExtras";
import { useDesktopMultiHost } from "./hooks/useDesktopMultiHost";
import { useDesktopWindowAndBadges } from "./hooks/useDesktopWindowAndBadges";
import { useGlobalEventStream } from "./hooks/useGlobalEventStream";
import { useTopicActions } from "./hooks/useTopicActions";
import { useTopicStream } from "./hooks/useTopicStream";
import { useTopicWorkbench } from "./hooks/useTopicWorkbench";
import { useTopicWorktrees } from "./hooks/useTopicWorktrees";
import { useWorkspaceData } from "./hooks/useWorkspaceData";
import { isCompanionDailyTopic, isSocialSidebarTopic, type Approval, type Topic } from "./lib/api";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "./lib/cliUpdate";
import {
  getDesktopPlatform,
  hasCustomDesktopTitlebar,
  isDesktopApp,
  supportsEmbeddedBrowser,
} from "./lib/desktopBridge";
import {
  consumeOpenLocalDevicesSettings,
  consumePendingHostJump,
  mergeCrossHostPendingEntries,
} from "./lib/desktopHostSync";
import { I18nContext } from "./lib/i18n";
import type { FocusContext } from "./lib/notifications";
import { openQuickBrowserLink } from "./lib/openRouter";
import { SCENE_OVERLAY_BREAKPOINT_PX } from "./lib/paneWidth";
import { persistTopicSelection, readInitialTopicSelection } from "./lib/scrollMemory";
import { UIStyleContext } from "./lib/uiStyle";
import { prefetchSocialState } from "./lib/socialPlaza";
import { VIEW_CACHE_KEYS, deleteCachedByPrefix } from "./lib/viewCache";
import { makeWorkCenterTab } from "./lib/workbenchTabs";

interface AppNavigationActionsParams {
  activeTopicIdRef: React.RefObject<string | null>;
  creatingNewTopicRef: React.RefObject<boolean>;
  navFlagsRef: React.RefObject<{
    worksOpen: boolean;
    libraryOpen: boolean;
    usageOpen: boolean;
    dataOpen: boolean;
    schedulesOpen: boolean;
    friendsOpen: boolean;
    pluginNavKey: string | null;
  }>;
  windowFocusedRef: React.RefObject<boolean>;
  closeRefPickerRef: React.RefObject<() => void>;
  setWorksOpen: (v: boolean) => void;
  setLibraryOpen: (v: boolean) => void;
  setUsageOpen: (v: boolean) => void;
  setDataOpen: (v: boolean) => void;
  setSchedulesOpen: (v: boolean) => void;
  setFriendsOpen: (v: boolean) => void;
  setPluginNavKey: (v: string | null) => void;
  setInboxOpen: (v: boolean) => void;
  setCreatingNewTopic: (v: boolean) => void;
  setActiveWorkId: (v: string | null) => void;
  setActiveWorkVersion: (v: number | null) => void;
  setNewTopicPresetProject: React.Dispatch<
    React.SetStateAction<{ projectId: string | null; tick: number } | null>
  >;
  setNewTopicFocusTick: React.Dispatch<React.SetStateAction<number>>;
}

function useAppNavigationActions(params: AppNavigationActionsParams) {
  const {
    activeTopicIdRef, creatingNewTopicRef, navFlagsRef, windowFocusedRef, closeRefPickerRef,
    setWorksOpen, setLibraryOpen, setUsageOpen, setDataOpen, setSchedulesOpen, setFriendsOpen,
    setPluginNavKey, setInboxOpen, setCreatingNewTopic, setActiveWorkId, setActiveWorkVersion,
    setNewTopicPresetProject, setNewTopicFocusTick,
  } = params;

  const getCurrentFocusContext = useCallback((): FocusContext => {
    const domVisible = typeof document !== "undefined" && document.visibilityState === "visible";
    const windowFocusedNow = isDesktopApp()
      ? windowFocusedRef.current || (domVisible && document.hasFocus())
      : domVisible && document.hasFocus();
    const f = navFlagsRef.current;
    const viewingChat =
      !f.worksOpen && !f.libraryOpen && !f.usageOpen && !f.dataOpen &&
      !f.schedulesOpen && !f.friendsOpen && !f.pluginNavKey && !creatingNewTopicRef.current;
    return { windowFocused: windowFocusedNow, viewedTopicId: viewingChat ? activeTopicIdRef.current : null };
  }, [activeTopicIdRef, creatingNewTopicRef, navFlagsRef, windowFocusedRef]);

  const resetSecondaryViews = useCallback(() => {
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setPluginNavKey(null);
    closeRefPickerRef.current();
  }, [closeRefPickerRef, setDataOpen, setFriendsOpen, setLibraryOpen, setPluginNavKey, setSchedulesOpen, setUsageOpen, setWorksOpen]);

  const openWorkLibrary = useCallback(
    (workId?: string | null, version?: number | null) => {
      setInboxOpen(false);
      setCreatingNewTopic(false);
      resetSecondaryViews();
      setWorksOpen(true);
      setActiveWorkId(workId ?? null);
      setActiveWorkVersion(version ?? null);
    },
    [resetSecondaryViews, setActiveWorkId, setActiveWorkVersion, setCreatingNewTopic, setInboxOpen, setWorksOpen],
  );

  const openSimpleView = useCallback(
    (setter: (v: boolean) => void) => {
      setInboxOpen(false);
      setCreatingNewTopic(false);
      resetSecondaryViews();
      setter(true);
    },
    [resetSecondaryViews, setCreatingNewTopic, setInboxOpen],
  );

  const openLibraryView = useCallback(() => {
    setInboxOpen(false);
    openSimpleView(setLibraryOpen);
  }, [openSimpleView, setInboxOpen, setLibraryOpen]);
  const openUsageView = useCallback(() => openSimpleView(setUsageOpen), [openSimpleView, setUsageOpen]);
  const openDataView = useCallback(() => openSimpleView(setDataOpen), [openSimpleView, setDataOpen]);
  const returnToChatView = useCallback(() => {
    setInboxOpen(false);
    resetSecondaryViews();
  }, [resetSecondaryViews, setInboxOpen]);

  const openPluginSlot = useCallback(
    (slotKey: string) => {
      setInboxOpen(false);
      setCreatingNewTopic(false);
      resetSecondaryViews();
      setPluginNavKey(slotKey);
    },
    [resetSecondaryViews, setCreatingNewTopic, setInboxOpen, setPluginNavKey],
  );

  const startNewTopic = useCallback(
    (projectId?: string | null) => {
      setInboxOpen(false);
      resetSecondaryViews();
      setCreatingNewTopic(true);
      setNewTopicPresetProject((prev) =>
        projectId === undefined ? null : { projectId, tick: (prev?.tick ?? 0) + 1 },
      );
      setNewTopicFocusTick((t) => t + 1);
    },
    [resetSecondaryViews, setCreatingNewTopic, setInboxOpen, setNewTopicFocusTick, setNewTopicPresetProject],
  );

  return {
    getCurrentFocusContext, resetSecondaryViews, openSimpleView, openWorkLibrary,
    openLibraryView, openUsageView, openDataView, returnToChatView, openPluginSlot, startNewTopic,
  };
}

function useAppNavigationState(hostScope: string) {
  const [worksOpen, setWorksOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryCount, setLibraryCount] = useState(0);
  const [usageOpen, setUsageOpen] = useState(false);
  const [dataOpen, setDataOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [friendsOpen, setFriendsOpen] = useState(false);
  const [pluginNavKey, setPluginNavKey] = useState<string | null>(null);
  const activeSidebarSlot =
    usePluginSlots("sidebar_nav").find((slot) => slot.key === pluginNavKey) ?? null;

  const [inboxOpen, setInboxOpen] = useState(false);
  const inboxButtonRef = useRef<HTMLButtonElement | null>(null);
  const [initialNav] = useState(() => {
    const jump = consumePendingHostJump(hostScope);
    return {
      jump,
      selection: jump
        ? { activeTopicId: jump.topicId, creatingNewTopic: false }
        : readInitialTopicSelection(hostScope || undefined),
    };
  });
  const [activeInboxKey, setActiveInboxKey] = useState<string | null>(initialNav.jump?.approvalKey ?? null);
  const [activeWorkId, setActiveWorkId] = useState<string | null>(null);
  const [activeWorkVersion, setActiveWorkVersion] = useState<number | null>(null);

  const [activeTopicId, setActiveTopicId] = useState<string | null>(initialNav.selection.activeTopicId);
  const [creatingNewTopic, setCreatingNewTopic] = useState(initialNav.selection.creatingNewTopic);
  const [newTopicFocusTick, setNewTopicFocusTick] = useState(0);
  const [newTopicPresetProject, setNewTopicPresetProject] = useState<{
    projectId: string | null;
    tick: number;
  } | null>(null);

  const activeTopicIdRef = useRef<string | null>(activeTopicId);
  activeTopicIdRef.current = activeTopicId;
  const creatingNewTopicRef = useRef<boolean>(creatingNewTopic);
  creatingNewTopicRef.current = creatingNewTopic;
  const navFlagsRef = useRef({
    worksOpen, libraryOpen, usageOpen, dataOpen, schedulesOpen, friendsOpen, pluginNavKey,
  });
  navFlagsRef.current = {
    worksOpen, libraryOpen, usageOpen, dataOpen, schedulesOpen, friendsOpen, pluginNavKey,
  };
  const windowFocusedRef = useRef<boolean>(true);
  const closeRefPickerRef = useRef<() => void>(() => {});

  const actions = useAppNavigationActions({
    activeTopicIdRef, creatingNewTopicRef, navFlagsRef, windowFocusedRef, closeRefPickerRef,
    setWorksOpen, setLibraryOpen, setUsageOpen, setDataOpen, setSchedulesOpen, setFriendsOpen,
    setPluginNavKey, setInboxOpen, setCreatingNewTopic, setActiveWorkId, setActiveWorkVersion,
    setNewTopicPresetProject, setNewTopicFocusTick,
  });

  const chatViewActive =
    !worksOpen && !libraryOpen && !usageOpen && !dataOpen && !schedulesOpen && !friendsOpen && !activeSidebarSlot;

  useEffect(() => {
    persistTopicSelection({ activeTopicId, creatingNewTopic }, hostScope || undefined);
  }, [activeTopicId, creatingNewTopic, hostScope]);

  useEffect(() => {
    if (pluginNavKey && !activeSidebarSlot) setPluginNavKey(null);
  }, [pluginNavKey, activeSidebarSlot]);

  useLayoutEffect(() => {
    if (pluginNavKey && (worksOpen || libraryOpen || usageOpen || dataOpen || schedulesOpen || friendsOpen || creatingNewTopic)) {
      setPluginNavKey(null);
    }
  }, [pluginNavKey, worksOpen, libraryOpen, usageOpen, dataOpen, schedulesOpen, friendsOpen, creatingNewTopic]);

  return {
    worksOpen, libraryOpen, libraryCount, setLibraryCount, usageOpen, dataOpen,
    schedulesOpen, setSchedulesOpen, friendsOpen, setFriendsOpen, activeSidebarSlot,
    clearPluginNav: () => setPluginNavKey(null),
    inboxOpen, setInboxOpen, inboxButtonRef, activeInboxKey, setActiveInboxKey,
    activeWorkId, setActiveWorkId, activeWorkVersion, setActiveWorkVersion,
    activeTopicId, setActiveTopicId, creatingNewTopic, setCreatingNewTopic,
    newTopicFocusTick, newTopicPresetProject,
    activeTopicIdRef, creatingNewTopicRef, windowFocusedRef, closeRefPickerRef,
    initialJump: initialNav.jump,
    ...actions, chatViewActive,
  };
}

function useAppTopicCoordination(params: {
  nav: ReturnType<typeof useAppNavigationState>;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
  activeTopic: Topic | null;
  viewingActiveChat: boolean;
  openTopicById: (id: string) => void;
}) {
  const { nav, workspace, prefs, modals, extras, windowState, activeTopic, viewingActiveChat, openTopicById } = params;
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
    markReadIfVisible: workspace.markReadIfVisible, refreshTopics: workspace.refreshTopics,
    scheduleWorktreeRefresh: scheduleWorktreeRefreshProxy, onTopicUpdated: handleTopicUpdatedProxy,
    removeKnownTopic: workspace.removeKnownTopic,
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

  const { setFocusComposerTick } = workbench;
  const { setInboxOpen } = nav;
  const { setSettingsOpen } = modals;
  const handleFocusComposer = useCallback(() => setFocusComposerTick((t) => t + 1), [setFocusComposerTick]);
  const handleCloseInboxAndSettings = useCallback(() => {
    setInboxOpen(false);
    setSettingsOpen(false);
  }, [setSettingsOpen, setInboxOpen]);

  function startNewTopic(projectId?: string | null) {
    if (projectId === undefined && activeTopic && !isCompanionDailyTopic(activeTopic) && !isSocialSidebarTopic(activeTopic)) {
      projectId = activeTopic.projects[0]?.id ?? null;
    }
    nav.startNewTopic(projectId);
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
    setActiveTopicId: nav.setActiveTopicId, getCurrentFocusContext: nav.getCurrentFocusContext,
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
  const workspace = useWorkspaceData({
    activeTopicId: nav.activeTopicId,
    creatingNewTopic: nav.creatingNewTopic,
    activeTopicIdRef: nav.activeTopicIdRef,
    creatingNewTopicRef: nav.creatingNewTopicRef,
    setActiveTopicId: nav.setActiveTopicId,
    setActiveWorkId: nav.setActiveWorkId,
    getCurrentFocusContext: nav.getCurrentFocusContext,
  });

  const prefs = useAppPreferences({ onAgentsSnapshot: workspace.setAgents });
  const modals = useAppModals();

  const {
    clearManualUnread,
    refreshSchedules,
    refreshInbox,
  } = workspace;
  const { resetSecondaryViews, openSimpleView, setInboxOpen, setCreatingNewTopic, setActiveTopicId } = nav;

  const openTopicById = useCallback(
    (id: string) => {
      clearManualUnread();
      setInboxOpen(false);
      resetSecondaryViews();
      setCreatingNewTopic(false);
      setActiveTopicId(id);
    },
    [
      clearManualUnread,
      resetSecondaryViews,
      setInboxOpen,
      setCreatingNewTopic,
      setActiveTopicId,
    ],
  );

  const openSchedulesView = useCallback(() => {
    setInboxOpen(false);
    openSimpleView(nav.setSchedulesOpen);
    void refreshSchedules();
  }, [setInboxOpen, openSimpleView, nav.setSchedulesOpen, refreshSchedules]);

  const extras = useCompanionAndExtras({
    activeTopicIdRef: nav.activeTopicIdRef,
    topicsRef: workspace.topicsRef,
    openTopicById,
    refreshTopics: workspace.refreshTopics,
    closeSettings: modals.closeSettings,
  });

  const openFriendsView = useCallback(() => {
    openSimpleView(nav.setFriendsOpen);
    void extras.refreshFriends();
    void prefetchSocialState();
  }, [openSimpleView, nav.setFriendsOpen, extras.refreshFriends]);

  const { setMemoryFocusTick } = extras;
  const { openDataView } = nav;
  const openLibraryMemory = useCallback(() => {
    setMemoryFocusTick((n) => n + 1);
    openDataView();
  }, [setMemoryFocusTick, openDataView]);

  const toggleInboxDrawer = useCallback(
    (onOpenExtra?: () => void) => {
      setInboxOpen((prev) => {
        const next = !prev;
        if (next) {
          void refreshInbox();
          onOpenExtra?.();
        }
        return next;
      });
    },
    [refreshInbox, setInboxOpen],
  );

  const viewingActiveChat = Boolean(nav.activeTopicId && !nav.creatingNewTopic && nav.chatViewActive);
  const windowState = useDesktopWindowAndBadges({
    topics: workspace.topics,
    pendingApprovals: workspace.pendingApprovals,
    activeTopicId: nav.activeTopicId,
    viewingActiveChat,
    notificationPrefs: prefs.notificationPrefs,
    uiStyle: prefs.uiStyle,
    resolvedLocale: prefs.resolvedLocale,
    onToggleSearch: modals.toggleSearch,
  });
  nav.windowFocusedRef.current = windowState.windowFocused;

  const { clearQuotaTarget } = modals;
  useEffect(() => {
    clearHiddenQuotaTarget(nav.usageOpen, clearQuotaTarget);
  }, [nav.usageOpen, clearQuotaTarget]);

  useEffect(() => {
    if (modals.searchOpen || modals.settingsOpen) setInboxOpen(false);
  }, [modals.searchOpen, modals.settingsOpen, setInboxOpen]);

  const activeTopic =
    workspace.topics.find((t) => t.id === nav.activeTopicId) ??
    (workspace.externalTopic?.id === nav.activeTopicId ? workspace.externalTopic : null);

  const coord = useAppTopicCoordination({
    nav, workspace, prefs, modals, extras, windowState, activeTopic, viewingActiveChat, openTopicById,
  });

  return {
    workspace, prefs, modals, extras, windowState, ...coord,
    activeTopic, openTopicById, openSchedulesView, openFriendsView,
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
    friendsOpen: nav.friendsOpen, activeSidebarSlot: nav.activeSidebarSlot,
    clearPluginNav: nav.clearPluginNav, inboxOpen: nav.inboxOpen, setInboxOpen: nav.setInboxOpen,
    inboxButtonRef: nav.inboxButtonRef, activeInboxKey: nav.activeInboxKey,
    setActiveInboxKey: nav.setActiveInboxKey, activeWorkId: nav.activeWorkId,
    activeWorkVersion: nav.activeWorkVersion,
    setActiveWork: (id: string | null, version?: number | null) => {
      nav.setActiveWorkId(id);
      nav.setActiveWorkVersion(version ?? null);
    },
    activeTopicId: nav.activeTopicId, setActiveTopicId: nav.setActiveTopicId,
    setCreatingNewTopic: nav.setCreatingNewTopic, newTopicFocusTick: nav.newTopicFocusTick,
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
  const topicLinkCtxValue = useMemo(
    () => ({
      topicTitles: rt.workspace.topicTitles,
      onSelectTopic: openTopicLink,
      onEnsureTopicTitles: rt.workspace.ensureTopicTitles,
      loopTitles: rt.extras.loopTitles,
      onSelectLoop: rt.extras.companion ? rt.extras.handleSelectCompanionLoop : undefined,
      onOpenMemberSettings: openKnownMemberSettings,
      knownMemberIds,
    }),
    [
      rt.workspace.topicTitles, openTopicLink, rt.workspace.ensureTopicTitles,
      rt.extras.loopTitles, rt.extras.companion, rt.extras.handleSelectCompanionLoop,
      openKnownMemberSettings, knownMemberIds,
    ],
  );

  const activeTopicWorks = useMemo(
    () => (rt.activeTopic ? rt.workspace.works.filter((w) => w.topicId === rt.activeTopic!.id) : []),
    [rt.workspace.works, rt.activeTopic],
  );
  const resolvingTopic =
    !nav.creatingNewTopic && !rt.activeTopic && (!rt.workspace.topicsLoaded || Boolean(nav.activeTopicId));
  const showDraftCanvas = nav.chatViewActive && !resolvingTopic && (nav.creatingNewTopic || !rt.activeTopic);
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
          <GlobalTooltip />
          <GlobalToast hasDesktopTitlebar={customDesktopTitlebar} />
        </TopicLinkProvider>
      </UIStyleContext.Provider>
    </I18nContext.Provider>
  );
}
