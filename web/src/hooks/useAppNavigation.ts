import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { isDesktopApp } from "../lib/desktopBridge";
import { consumePendingHostJump } from "../lib/desktopHostSync";
import type { FocusContext } from "../lib/notifications";
import { persistTopicSelection, readInitialTopicSelection } from "../lib/scrollMemory";
import { resolveViewedChatTopicId, type SocialHubTab } from "../lib/socialPlaza";
import { usePluginSlots } from "../ui/PluginViewFrame";

export type SecondaryNavView =
  | null
  | "works"
  | "library"
  | "usage"
  | "data"
  | "schedules"
  | "friends"
  | `plugin:${string}`;

export interface SpaceMemoryState {
  activeTopicIsSocialChat: boolean;
  lastWorkTopicId: string | null;
  lastWorkWasNewTopic: boolean;
  lastSocialChatTopicId: string | null;
}

export function useAppNavigationState(hostScope: string) {
  const [secondaryView, setSecondaryView] = useState<SecondaryNavView>(null);
  const [libraryCount, setLibraryCount] = useState(0);
  const [friendsSubTab, setFriendsSubTab] = useState<SocialHubTab>("chats");

  const pluginNavKey = secondaryView?.startsWith("plugin:") ? secondaryView.slice(7) : null;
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
  const [activeWork, setActiveWorkState] = useState<{ id: string | null; version: number | null }>({
    id: null,
    version: null,
  });

  const [activeTopicId, setActiveTopicId] = useState<string | null>(initialNav.selection.activeTopicId);
  const [mountedChatTopicId, setMountedChatTopicId] = useState<string | null>(null);
  const mountedChatTopicIdRef = useRef<string | null>(null);
  const reportChatCanvasMounted = useCallback((topicId: string | null, expectedPrevId?: string) => {
    if (topicId === null && expectedPrevId !== undefined && mountedChatTopicIdRef.current !== expectedPrevId) {
      return;
    }
    mountedChatTopicIdRef.current = topicId;
    setMountedChatTopicId(topicId);
  }, []);
  const [creatingNewTopic, setCreatingNewTopic] = useState(initialNav.selection.creatingNewTopic);
  const [loopDraft, setLoopDraft] = useState<{ key: string; title: string }>();
  useEffect(() => {
    if (!creatingNewTopic) setLoopDraft(undefined);
  }, [creatingNewTopic]);
  const [newTopicFocusTick, setNewTopicFocusTick] = useState(0);
  const [newTopicPresetProject, setNewTopicPresetProject] = useState<{
    projectId: string | null;
    tick: number;
  } | null>(null);

  const activeTopicIdRef = useRef<string | null>(activeTopicId);
  activeTopicIdRef.current = activeTopicId;
  const creatingNewTopicRef = useRef<boolean>(creatingNewTopic);
  creatingNewTopicRef.current = creatingNewTopic;
  const spaceMemoryRef = useRef<SpaceMemoryState>({
    activeTopicIsSocialChat: false,
    lastWorkTopicId: null,
    lastWorkWasNewTopic: initialNav.selection.creatingNewTopic,
    lastSocialChatTopicId: null,
  });
  const navFlagsRef = useRef({ secondaryView, friendsSubTab });
  navFlagsRef.current = { secondaryView, friendsSubTab };
  const windowFocusedRef = useRef<boolean>(true);
  const closeRefPickerRef = useRef<() => void>(() => {});
  const onLeaveSocialSpaceRef = useRef<(restoreDraft?: boolean) => void>(() => {});

  const getCurrentFocusContext = useCallback((): FocusContext => {
    const domVisible = typeof document !== "undefined" && document.visibilityState === "visible";
    const windowFocusedNow = isDesktopApp()
      ? windowFocusedRef.current || (domVisible && document.hasFocus())
      : domVisible && document.hasFocus();
    const { secondaryView: view, friendsSubTab: subTab } = navFlagsRef.current;
    return {
      windowFocused: windowFocusedNow,
      viewedTopicId: resolveViewedChatTopicId({
        activeTopicId: activeTopicIdRef.current,
        mountedChatTopicId: mountedChatTopicIdRef.current,
        secondaryView: view,
        friendsSubTab: subTab,
        creatingNewTopic: creatingNewTopicRef.current,
        isActiveSocialChat: spaceMemoryRef.current.activeTopicIsSocialChat,
      }),
    };
  }, []);

  const resetSecondaryViews = useCallback(() => {
    setSecondaryView(null);
    closeRefPickerRef.current();
  }, []);

  const openSecondaryView = useCallback(
    (view: Exclude<SecondaryNavView, null>, keepSocialTopic = false) => {
      if (!keepSocialTopic) onLeaveSocialSpaceRef.current(false);
      setInboxOpen(false);
      setCreatingNewTopic(false);
      closeRefPickerRef.current();
      setSecondaryView(view);
    },
    [],
  );

  const openWorkLibrary = useCallback(
    (workId?: string | null, version?: number | null) => {
      openSecondaryView("works");
      setActiveWorkState({ id: workId ?? null, version: version ?? null });
    },
    [openSecondaryView],
  );
  const openLibraryView = useCallback(() => openSecondaryView("library"), [openSecondaryView]);
  const openUsageView = useCallback(() => openSecondaryView("usage"), [openSecondaryView]);
  const openDataView = useCallback(() => openSecondaryView("data"), [openSecondaryView]);
  const openSchedulesSecondaryView = useCallback(() => openSecondaryView("schedules"), [openSecondaryView]);
  const openPluginSlot = useCallback(
    (slotKey: string) => openSecondaryView(`plugin:${slotKey}`),
    [openSecondaryView],
  );
  const returnToChatView = useCallback(() => {
    onLeaveSocialSpaceRef.current(true);
    setInboxOpen(false);
    resetSecondaryViews();
  }, [resetSecondaryViews]);

  const startNewTopic = useCallback(
    (projectId?: string | null, loop?: typeof loopDraft) => {
      setLoopDraft(loop);
      onLeaveSocialSpaceRef.current(false);
      setInboxOpen(false);
      resetSecondaryViews();
      setCreatingNewTopic(true);
      setNewTopicPresetProject((prev) =>
        projectId === undefined ? null : { projectId, tick: (prev?.tick ?? 0) + 1 },
      );
      setNewTopicFocusTick((t) => t + 1);
    },
    [resetSecondaryViews],
  );

  const setActiveWorkId = useCallback((next: SetStateAction<string | null>) => {
    setActiveWorkState((prev) => {
      const id = typeof next === "function" ? next(prev.id) : next;
      return prev.id === id ? prev : { ...prev, id };
    });
  }, []);
  const setActiveWorkVersion = useCallback((version: number | null) => {
    setActiveWorkState((prev) => (prev.version === version ? prev : { ...prev, version }));
  }, []);

  useEffect(() => {
    persistTopicSelection({ activeTopicId, creatingNewTopic }, hostScope || undefined);
  }, [activeTopicId, creatingNewTopic, hostScope]);

  useEffect(() => {
    if (pluginNavKey && !activeSidebarSlot) setSecondaryView(null);
  }, [pluginNavKey, activeSidebarSlot]);

  const worksOpen = secondaryView === "works";
  const libraryOpen = secondaryView === "library";
  const usageOpen = secondaryView === "usage";
  const dataOpen = secondaryView === "data";
  const schedulesOpen = secondaryView === "schedules";
  const friendsOpen = secondaryView === "friends";
  const chatViewActive = secondaryView === null;

  return {
    secondaryView, setSecondaryView,
    worksOpen, libraryOpen, libraryCount, setLibraryCount, usageOpen, dataOpen,
    schedulesOpen, friendsOpen, friendsSubTab, setFriendsSubTab, activeSidebarSlot,
    clearPluginNav: resetSecondaryViews,
    inboxOpen, setInboxOpen, inboxButtonRef, activeInboxKey, setActiveInboxKey,
    activeWorkId: activeWork.id, setActiveWorkId,
    activeWorkVersion: activeWork.version, setActiveWorkVersion,
    activeTopicId, setActiveTopicId, mountedChatTopicId, reportChatCanvasMounted, creatingNewTopic, setCreatingNewTopic,
    loopDraft: creatingNewTopic ? loopDraft : undefined, newTopicFocusTick, newTopicPresetProject,
    activeTopicIdRef, creatingNewTopicRef, spaceMemoryRef, navFlagsRef,
    windowFocusedRef, closeRefPickerRef, onLeaveSocialSpaceRef,
    initialJump: initialNav.jump,
    getCurrentFocusContext, resetSecondaryViews, openSecondaryView,
    openWorkLibrary, openLibraryView, openUsageView, openDataView,
    openSchedulesSecondaryView, returnToChatView, openPluginSlot, startNewTopic,
    chatViewActive,
  };
}
