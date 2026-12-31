import { isHiddenSubtopic, selectionAfterDelete } from "../lib/topicFilter";
import { useCallback, useEffect, useRef } from "react";
import type { useAppPreferences } from "./useAppPreferences";
import type { useCompanionAndExtras } from "./useCompanionAndExtras";
import type { useTopicWorktrees } from "./useTopicWorktrees";
import type { useWorkspaceData } from "./useWorkspaceData";
import { subscribeGlobalEvents, type Topic, type WorkOpenEvent } from "../lib/api";
import { deleteTopicDraft } from "../lib/draftStore";
import { purgeOptimisticMessagesForTopic } from "../lib/optimisticMessages";
import { resolveTopicPrimaryAttentionMessageId } from "../lib/inbox";
import {
  NotificationDispatcher,
  detectTopicAlert,
  detectWorkAlert,
  refreshDesktopPermissionState,
  type FocusContext,
} from "../lib/notifications";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import { isSilentScheduleTopic } from "../lib/scheduleTopics";
import { prefetchSocialState } from "../lib/socialPlaza";
import {
  mergeTopicsReorder,
  resolveTopicUpdate,
  syncKnownTopicsSortOrder,
} from "../lib/topicFilter";
import { mergeQuotasPreservingHistory } from "../lib/quotaTrend";
import type { UsageQuotasResponse } from "../lib/api";
import { getCached, VIEW_CACHE_KEYS, deleteCachedByPrefix, setCached, type HostRelayPolicyCache } from "../lib/viewCache";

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
  isInSocialSpace?: () => boolean;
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

function sharesProject(a?: Topic["projects"], b?: Topic["projects"]): boolean {
  return Boolean(a?.length && b?.length && a.some((pa) => b.some((pb) => pa.id === pb.id || pa.path === pb.path)));
}

function shouldRefreshWorktreesOnTopicUpdate(
  prev: Topic | undefined,
  resolved: Topic,
  curTopicId: string,
  curTopic: Topic | undefined,
): boolean {
  const isRelated =
    resolved.id === curTopicId ||
    sharesProject(resolved.projects, curTopic?.projects) ||
    sharesProject(prev?.projects, curTopic?.projects);
  if (!isRelated) return false;
  if (!prev) return true;
  const sameProjects =
    prev.projects.length === resolved.projects.length &&
    prev.projects.every((p, i) => p.id === resolved.projects[i].id && p.path === resolved.projects[i].path);
  const prevAgents = prev.activeAgentIds ?? [];
  const nextAgents = resolved.activeAgentIds ?? [];
  const sameAgents =
    prevAgents.length === nextAgents.length && prevAgents.every((id, i) => id === nextAgents[i]);
  return prev.status !== resolved.status || prev.archived !== resolved.archived || !sameProjects || !sameAgents;
}

export function handleTopicUpdatedEvent(
  updated: Topic,
  ctx: {
    workspace: Pick<
      ReturnType<typeof useWorkspaceData>,
      | "knownTopicsRef"
      | "externalTopicRef"
      | "initialTopicsSeededRef"
      | "suppressedStopUntilRef"
      | "lastPingNoteByTopicRef"
      | "updateKnownTopic"
    > & {
      schedulesRef?: ReturnType<typeof useWorkspaceData>["schedulesRef"];
    };
    prefs: Pick<ReturnType<typeof useAppPreferences>, "notificationPrefsRef">;
    worktrees: Pick<ReturnType<typeof useTopicWorktrees>, "worktreeTopicRef" | "scheduleWorktreeRefresh">;
    dispatcherRef: React.RefObject<Pick<NotificationDispatcher, "dispatch"> | null>;
    getCurrentFocusContext: () => FocusContext;
  },
) {
  const { workspace, prefs, worktrees, dispatcherRef, getCurrentFocusContext } = ctx;
  const prev = workspace.knownTopicsRef.current.get(updated.id);
  const resolved = resolveTopicUpdate(prev, updated, workspace.externalTopicRef.current);
  if (!resolved) return;
  if (workspace.initialTopicsSeededRef.current) {
    const stopUntil = workspace.suppressedStopUntilRef.current.get(resolved.id) ?? 0;
    const suppressedStop = stopUntil > Date.now();
    if (!suppressedStop && stopUntil > 0) workspace.suppressedStopUntilRef.current.delete(resolved.id);
    const alert = detectTopicAlert(prev, resolved, {
      suppressedStop,
      suppressedDone: isSilentScheduleTopic(resolved, workspace.schedulesRef?.current ?? []),
      lastPingNote: workspace.lastPingNoteByTopicRef.current.get(resolved.id),
    });
    const trimmedPingNote = (resolved.needsReplyNote ?? "").trim();
    if (trimmedPingNote) workspace.lastPingNoteByTopicRef.current.set(resolved.id, trimmedPingNote);
    else workspace.lastPingNoteByTopicRef.current.delete(resolved.id);
    if (alert) {
      dispatcherRef.current?.dispatch(alert, prefs.notificationPrefsRef.current, getCurrentFocusContext());
    }
  }
  workspace.updateKnownTopic(resolved);
  const curWorktreeTopicId = worktrees.worktreeTopicRef.current;
  if (curWorktreeTopicId) {
    const curTopic =
      workspace.knownTopicsRef.current.get(curWorktreeTopicId) ??
      (workspace.externalTopicRef.current?.id === curWorktreeTopicId ? workspace.externalTopicRef.current : undefined);
    if (shouldRefreshWorktreesOnTopicUpdate(prev, resolved, curWorktreeTopicId, curTopic)) {
      worktrees.scheduleWorktreeRefresh(curWorktreeTopicId);
    }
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
  isInSocialSpace?: () => boolean;
}) {
  const { workspace, prefs, extras, worktrees, dispatcherRef, onCommonsChangedRef, onWorkOpenRef, setActiveTopicId, getCurrentFocusContext, isInSocialSpace } = params;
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
    void prefetchSocialState(true);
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
    onSocialUpdated: () => {
      void prefetchSocialState(true);
    },
    onRelayStatusUpdated: (st: { remoteDisabled?: boolean; publicRelayDisabled?: boolean }) => {
      setCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, {
        remoteDevicesDisabled: Boolean(st.remoteDisabled),
        publicRelayDisabled: Boolean(st.publicRelayDisabled),
      });
      void prefetchSocialState(true);
    },
    onGroupsChanged: workspace.applyGroups,
    onProjectsChanged: ({ projects: nextProjects, deletedProjectId }: { projects?: Parameters<typeof workspace.setProjects>[0]; deletedProjectId?: string }) => {
      if (Array.isArray(nextProjects)) workspace.setProjects(nextProjects);
      else void workspace.refreshProjects();
      if (deletedProjectId) void workspace.refreshTopics();
    },
    onUsageQuotasUpdated: (next: UsageQuotasResponse) => {
      const key = VIEW_CACHE_KEYS.usageQuotas;
      setCached(key, mergeQuotasPreservingHistory(getCached<UsageQuotasResponse>(key) ?? null, next));
    },
    onAgentsChanged: ({ agents: nextAgents }: { agents?: Parameters<typeof workspace.setAgents>[0] }) => {
      if (nextAgents) workspace.setAgents(nextAgents);
      else void workspace.refreshAgents();
      void extras.refreshHarnesses(false);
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
      const topics = workspace.topicsRef.current;
      workspace.removeKnownTopic(topicId);
      deleteTopicScrollSnapshot(topicId);
      deleteTopicDraft(topicId);
      purgeOptimisticMessagesForTopic(topicId);
      workspace.removeTopicApprovals(topicId);
      setActiveTopicId((curr) =>
        curr === topicId ? selectionAfterDelete(topics, topicId, isInSocialSpace?.()) : curr,
      );
    },
    onWorkPublished: (work: Parameters<typeof workspace.upsertWork>[0]) => {
      workspace.upsertWork(work);
      if (workspace.initialTopicsSeededRef.current) {
        const topic = work.topicId ? workspace.knownTopicsRef.current.get(work.topicId) : undefined;
        if (topic && (topic.muted || isHiddenSubtopic(topic))) return;
        const alert = detectWorkAlert(work, topic?.title);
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
  isInSocialSpace,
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

  const latestRef = useRef({ workspace, prefs, extras, worktrees, setActiveTopicId, getCurrentFocusContext, isInSocialSpace });
  latestRef.current = { workspace, prefs, extras, worktrees, setActiveTopicId, getCurrentFocusContext, isInSocialSpace };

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
