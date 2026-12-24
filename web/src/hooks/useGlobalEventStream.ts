import { useCallback, useEffect, useRef } from "react";
import type { useAppPreferences } from "./useAppPreferences";
import type { useCompanionAndExtras } from "./useCompanionAndExtras";
import type { useTopicWorktrees } from "./useTopicWorktrees";
import type { useWorkspaceData } from "./useWorkspaceData";
import { subscribeGlobalEvents, type Topic, type WorkOpenEvent } from "../lib/api";
import { deleteTopicDraft } from "../lib/draftStore";
import { resolveTopicPrimaryAttentionMessageId } from "../lib/inbox";
import {
  NotificationDispatcher,
  detectTopicAlert,
  detectWorkAlert,
  refreshDesktopPermissionState,
  type FocusContext,
} from "../lib/notifications";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import {
  isTopicSnapshotStale,
  mergeTopicsReorder,
  syncKnownTopicsSortOrder,
} from "../lib/topicFilter";
import { VIEW_CACHE_KEYS, deleteCachedByPrefix, setCached, type HostRelayPolicyCache } from "../lib/viewCache";

export interface UseGlobalEventStreamOptions {
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  openTopicById: (id: string) => void;
  onFocusMessage?: (topicId: string, messageId?: string | null) => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  onWorkOpen?: (ev: WorkOpenEvent) => void;
  setSceneExpanded: (v: boolean) => void;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  getCurrentFocusContext: () => FocusContext;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  onCommonsChanged: () => void;
}

function useNotificationDispatcherLifecycle(params: {
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  openTopicById: (id: string) => void;
  onFocusMessage?: (topicId: string, messageId?: string | null) => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  setSceneExpanded: (v: boolean) => void;
  knownTopicsRef: React.RefObject<Map<string, import("../lib/api").Topic>>;
  pendingApprovalsRef: React.RefObject<import("../lib/api").Approval[]>;
}) {
  const {
    activeTopicId, viewingActiveChat, openTopicById, onFocusMessage, openWorkLibrary,
    setSceneExpanded, knownTopicsRef, pendingApprovalsRef,
  } = params;
  const dispatcherRef = useRef<NotificationDispatcher | null>(null);
  const onFocusMessageRef = useRef(onFocusMessage);
  onFocusMessageRef.current = onFocusMessage;

  useEffect(() => {
    const dispatcher = new NotificationDispatcher((alert) => {
      if (alert.kind === "work" && alert.workId) {
        openWorkLibrary(alert.workId, alert.workVersion ?? null);
        return;
      }
      if (alert.topicId) {
        openTopicById(alert.topicId);
        setSceneExpanded(false);
        if (alert.kind === "ping" || alert.kind === "error") {
          const tp = knownTopicsRef.current.get(alert.topicId);
          const targetMsgId = resolveTopicPrimaryAttentionMessageId(tp, pendingApprovalsRef.current);
          onFocusMessageRef.current?.(alert.topicId, targetMsgId ?? null);
        }
      }
    });
    dispatcherRef.current = dispatcher;
    return () => {
      dispatcher.destroy();
      if (dispatcherRef.current === dispatcher) dispatcherRef.current = null;
    };
  }, [openTopicById, openWorkLibrary, setSceneExpanded, knownTopicsRef, pendingApprovalsRef]);

  useEffect(() => {
    const syncNativePerm = () => {
      if (document.visibilityState === "visible") void refreshDesktopPermissionState();
    };
    window.addEventListener("focus", syncNativePerm);
    document.addEventListener("visibilitychange", syncNativePerm);
    return () => {
      window.removeEventListener("focus", syncNativePerm);
      document.removeEventListener("visibilitychange", syncNativePerm);
    };
  }, []);

  useEffect(() => {
    if (!activeTopicId || !viewingActiveChat) return;
    dispatcherRef.current?.clearTopicPopup(activeTopicId);
    const onFocus = () => {
      if (document.visibilityState === "visible") dispatcherRef.current?.clearTopicPopup(activeTopicId);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [activeTopicId, viewingActiveChat]);

  return dispatcherRef;
}

export function handleTopicUpdatedEvent(
  updated: Topic,
  ctx: {
    workspace: Pick<
      ReturnType<typeof useWorkspaceData>,
      | "knownTopicsRef"
      | "initialTopicsSeededRef"
      | "suppressedStopUntilRef"
      | "lastPingNoteByTopicRef"
      | "updateKnownTopic"
    >;
    prefs: Pick<ReturnType<typeof useAppPreferences>, "notificationPrefsRef">;
    worktrees: Pick<ReturnType<typeof useTopicWorktrees>, "worktreeTopicRef" | "scheduleWorktreeRefresh">;
    dispatcherRef: React.RefObject<Pick<NotificationDispatcher, "dispatch"> | null>;
    getCurrentFocusContext: () => FocusContext;
  },
) {
  const { workspace, prefs, worktrees, dispatcherRef, getCurrentFocusContext } = ctx;
  const prev = workspace.knownTopicsRef.current.get(updated.id);
  if (isTopicSnapshotStale(prev, updated)) return;
  if (workspace.initialTopicsSeededRef.current) {
    const stopUntil = workspace.suppressedStopUntilRef.current.get(updated.id) ?? 0;
    const suppressedStop = stopUntil > Date.now();
    if (!suppressedStop && stopUntil > 0) workspace.suppressedStopUntilRef.current.delete(updated.id);
    const alert = detectTopicAlert(prev, updated, {
      suppressedStop,
      lastPingNote: workspace.lastPingNoteByTopicRef.current.get(updated.id),
    });
    const trimmedPingNote = (updated.needsReplyNote ?? "").trim();
    if (trimmedPingNote) workspace.lastPingNoteByTopicRef.current.set(updated.id, trimmedPingNote);
    else workspace.lastPingNoteByTopicRef.current.delete(updated.id);
    if (alert) {
      dispatcherRef.current?.dispatch(alert, prefs.notificationPrefsRef.current, getCurrentFocusContext());
    }
  }
  workspace.updateKnownTopic(updated);
  if (worktrees.worktreeTopicRef.current) {
    worktrees.scheduleWorktreeRefresh(worktrees.worktreeTopicRef.current);
  }
}

function buildGlobalEventHandlers(params: {
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  dispatcherRef: React.RefObject<NotificationDispatcher | null>;
  onCommonsChangedRef: React.RefObject<() => void>;
  onWorkOpenRef: React.RefObject<((ev: WorkOpenEvent) => void) | undefined>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  getCurrentFocusContext: () => FocusContext;
}) {
  const { workspace, prefs, extras, worktrees, dispatcherRef, onCommonsChangedRef, onWorkOpenRef, setActiveTopicId, getCurrentFocusContext } = params;
  let sawDisconnectBeforeFirstReady = false;
  const syncAfterReconnect = () => {
    void prefs.refreshUIStyle();
    void workspace.refreshAgents();
    void workspace.refreshProjects();
    void workspace.refreshTopics();
    void workspace.refreshWorks();
    deleteCachedByPrefix(VIEW_CACHE_KEYS.commonsRowsPrefix);
    void extras.refreshCommonsCount(true);
    void workspace.refreshSchedules();
    void workspace.refreshInbox();
    void extras.refreshCompanion();
    extras.setCommonsRevision((n) => n + 1);
  };
  return {
    onReady: () => {
      if (sawDisconnectBeforeFirstReady) {
        sawDisconnectBeforeFirstReady = false;
        syncAfterReconnect();
      }
    },
    onDisconnect: () => { sawDisconnectBeforeFirstReady = true; },
    onReconnect: () => {
      sawDisconnectBeforeFirstReady = false;
      syncAfterReconnect();
    },
    onUIStyleChanged: (snap: Parameters<typeof prefs.applyUIStyleSnapshot>[0]) => {
      prefs.applyUIStyleSnapshot(snap);
      if (!snap.agents) void workspace.refreshAgents();
      if (!snap.presets?.length) void prefs.refreshUIStyle();
    },
    onUserProfileUpdated: prefs.applyUserProfile,
    onCompanionUpdated: extras.setCompanion,
    onFriendsUpdated: extras.setFriendsSnapshot,
    onGroupsUpdated: extras.setGroupsSnapshot,
    onGroupWorking: extras.applyGroupWorking,
    onRelayStatusUpdated: (st: { remoteDisabled?: boolean; publicRelayDisabled?: boolean }) => {
      setCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, {
        remoteDevicesDisabled: Boolean(st.remoteDisabled),
        publicRelayDisabled: Boolean(st.publicRelayDisabled),
      });
    },
    onGroupsChanged: workspace.applyGroups,
    onProjectsChanged: ({ projects: nextProjects, deletedProjectId }: { projects?: Parameters<typeof workspace.setProjects>[0]; deletedProjectId?: string }) => {
      if (Array.isArray(nextProjects)) workspace.setProjects(nextProjects);
      else void workspace.refreshProjects();
      if (deletedProjectId) void workspace.refreshTopics();
    },
    onAgentsChanged: ({ agents: nextAgents }: { agents?: Parameters<typeof workspace.setAgents>[0] }) => {
      if (nextAgents) workspace.setAgents(nextAgents);
      else void workspace.refreshAgents();
    },
    onPluginsUpdated: ({ presets }: { presets?: Parameters<typeof prefs.setCatPresets>[0] }) => {
      if (presets && presets.length > 0) prefs.setCatPresets(presets);
      else void prefs.refreshUIStyle();
      extras.setHarnessesRefreshTick((n) => n + 1);
      void workspace.refreshAgents();
    },
    onTopicUpdated: (updated: Parameters<typeof handleTopicUpdatedEvent>[0]) =>
      handleTopicUpdatedEvent(updated, { workspace, prefs, worktrees, dispatcherRef, getCurrentFocusContext }),
    onTopicsReordered: ({ topics: reordered }: { topics?: import("../lib/api").Topic[] }) => {
      if (!Array.isArray(reordered)) return;
      syncKnownTopicsSortOrder(workspace.knownTopicsRef.current, reordered);
      workspace.setTopics((prev) => mergeTopicsReorder(prev, reordered));
    },
    onTopicDeleted: ({ topicId }: { topicId: string }) => {
      const prevTopic = workspace.knownTopicsRef.current.get(topicId);
      workspace.knownTopicsRef.current.delete(topicId);
      workspace.lastPingNoteByTopicRef.current.delete(topicId);
      workspace.suppressedStopUntilRef.current.delete(topicId);
      deleteTopicScrollSnapshot(topicId);
      deleteTopicDraft(topicId);
      workspace.removeTopicApprovals(topicId);
      workspace.setTopics((prev) => {
        const next = prev.filter((t) => t.id !== topicId);
        setActiveTopicId((curr) => (curr === topicId ? next[0]?.id ?? null : curr));
        return next;
      });
      workspace.syncArchivedTopicDeleted(prevTopic, topicId);
      workspace.setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
    },
    onWorkPublished: (work: Parameters<typeof workspace.upsertWork>[0]) => {
      workspace.upsertWork(work);
      if (workspace.initialTopicsSeededRef.current) {
        const topicTitle = work.topicId ? workspace.knownTopicsRef.current.get(work.topicId)?.title : undefined;
        const alert = detectWorkAlert(work, topicTitle);
        dispatcherRef.current?.dispatch(alert, prefs.notificationPrefsRef.current, getCurrentFocusContext());
      }
    },
    onWorkOpen: (ev: WorkOpenEvent) => {
      workspace.upsertWork(ev.work);
      onWorkOpenRef.current?.(ev);
    },
    onWorkUpdated: workspace.upsertWork,
    onWorkDeleted: ({ id }: { id: string }) => workspace.removeWork(id),
    onCommonsChanged: () => onCommonsChangedRef.current(),
    onSchedulesChanged: () => {
      workspace.setSchedulesRevision((n) => n + 1);
      void workspace.refreshSchedules();
    },
    onApprovalUpdated: workspace.upsertApproval,
  };
}

export function useGlobalEventStream({
  activeTopicId,
  viewingActiveChat,
  openTopicById,
  onFocusMessage,
  openWorkLibrary,
  onWorkOpen,
  setSceneExpanded,
  setActiveTopicId,
  getCurrentFocusContext,
  workspace,
  prefs,
  extras,
  worktrees,
  onCommonsChanged,
}: UseGlobalEventStreamOptions) {
  const onCommonsChangedRef = useRef(onCommonsChanged);
  onCommonsChangedRef.current = onCommonsChanged;
  const onWorkOpenRef = useRef(onWorkOpen);
  onWorkOpenRef.current = onWorkOpen;

  const dispatcherRef = useNotificationDispatcherLifecycle({
    activeTopicId,
    viewingActiveChat,
    openTopicById,
    onFocusMessage,
    openWorkLibrary,
    setSceneExpanded,
    knownTopicsRef: workspace.knownTopicsRef,
    pendingApprovalsRef: workspace.pendingApprovalsRef,
  });

  useEffect(() => {
    void prefs.refreshUIStyle();
    void workspace.refreshAgents();
    void workspace.refreshProjects();
    void workspace.refreshTopics();
    void workspace.refreshWorks();
    void extras.refreshCommonsCount();
    void workspace.refreshSchedules();
    void workspace.refreshInbox();
    void extras.refreshCompanion();
  }, [
    prefs.refreshUIStyle,
    workspace.refreshAgents,
    workspace.refreshProjects,
    workspace.refreshTopics,
    workspace.refreshWorks,
    extras.refreshCommonsCount,
    workspace.refreshSchedules,
    workspace.refreshInbox,
    extras.refreshCompanion,
  ]);

  const latestRef = useRef({ workspace, prefs, extras, worktrees, setActiveTopicId, getCurrentFocusContext });
  latestRef.current = { workspace, prefs, extras, worktrees, setActiveTopicId, getCurrentFocusContext };

  useEffect(() => {
    const cur = latestRef.current;
    return subscribeGlobalEvents(
      buildGlobalEventHandlers({
        ...cur,
        dispatcherRef,
        onCommonsChangedRef,
        onWorkOpenRef,
      }),
    );
  }, [
    prefs.applyUIStyleSnapshot,
    prefs.applyUserProfile,
    workspace.applyGroups,
    prefs.refreshUIStyle,
    workspace.refreshAgents,
    workspace.refreshProjects,
    workspace.refreshTopics,
    workspace.refreshWorks,
    extras.refreshCommonsCount,
    workspace.refreshSchedules,
    workspace.refreshInbox,
    extras.refreshCompanion,
    workspace.upsertWork,
    workspace.removeWork,
    workspace.upsertApproval,
    workspace.removeTopicApprovals,
    worktrees.scheduleWorktreeRefresh,
    getCurrentFocusContext,
    dispatcherRef,
  ]);

  const onTopicUpdated = useCallback((updated: Topic) => {
    const cur = latestRef.current;
    handleTopicUpdatedEvent(updated, {
      workspace: cur.workspace,
      prefs: cur.prefs,
      worktrees: cur.worktrees,
      dispatcherRef,
      getCurrentFocusContext: cur.getCurrentFocusContext,
    });
  }, [dispatcherRef]);

  return { onTopicUpdated };
}
