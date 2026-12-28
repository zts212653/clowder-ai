import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  api,
  type Agent,
  type Approval,
  type GroupResult,
  type PaseoSchedulePreview,
  type Project,
  type Schedule,
  type Topic,
  type Work,
} from "../lib/api";
import type { FocusContext } from "../lib/notifications";
import { isReopenableApproval } from "../lib/approvalCard";
import { collectActiveScheduleTopicIds } from "../lib/scheduleTopics";
import { createTopicRefreshCoalescer } from "../lib/topicRefreshCoalescer";
import {
  applyArchivedTopicDeleted,
  applyArchivedTopicUpdated,
  applyFetchedExternalTopic,
  applyKnownTopicUpdate,
  mergeTopicListByRead,
  mergeTopicsSnapshotList,
  reconcileTopicList,
  removeKnownTopicFromCache,
  syncKnownTopicRead,
  syncPingNotesAfterRefresh,
} from "../lib/topicFilter";

export interface UseWorkspaceDataOptions {
  activeTopicId: string | null;
  creatingNewTopic: boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  creatingNewTopicRef: React.RefObject<boolean>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>;
  getCurrentFocusContext: () => FocusContext;
}

function useTopicReadState(params: {
  activeTopicIdRef: React.RefObject<string | null>;
  knownTopicsRef: React.RefObject<Map<string, Topic>>;
  lastPingNoteByTopicRef: React.RefObject<Map<string, string>>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  getCurrentFocusContext: () => FocusContext;
}) {
  const { activeTopicIdRef, knownTopicsRef, lastPingNoteByTopicRef, setTopics, getCurrentFocusContext } = params;
  const [manuallyUnreadTopicId, setManuallyUnreadTopicId] = useState<string | null>(null);
  const manuallyUnreadTopicIdRef = useRef<string | null>(null);

  const handleMarkTopicUnread = useCallback(
    async (t: Topic) => {
      if (t.id === activeTopicIdRef.current) {
        manuallyUnreadTopicIdRef.current = t.id;
        setManuallyUnreadTopicId(t.id);
      }
      try {
        const updated = await api.markTopicUnread(t.id);
        syncKnownTopicRead(knownTopicsRef.current, updated, lastPingNoteByTopicRef.current);
        setTopics((prev) => mergeTopicListByRead(prev, updated));
      } catch {
        if (manuallyUnreadTopicIdRef.current === t.id) {
          manuallyUnreadTopicIdRef.current = null;
          setManuallyUnreadTopicId(null);
        }
      }
    },
    [activeTopicIdRef, knownTopicsRef, lastPingNoteByTopicRef, setTopics],
  );

  const handleMarkTopicRead = useCallback(async (t: Topic) => {
    if (manuallyUnreadTopicIdRef.current === t.id) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
    try {
      const updated = await api.markTopicRead(t.id);
      syncKnownTopicRead(knownTopicsRef.current, updated, lastPingNoteByTopicRef.current);
      setTopics((prev) => mergeTopicListByRead(prev, updated));
    } catch {
      // ignore transient read-sync errors
    }
  }, [knownTopicsRef, lastPingNoteByTopicRef, setTopics]);

  const handleMarkTopicsRead = useCallback(async (topicIds: string[]) => {
    const ids = Array.from(new Set(topicIds.map((id) => id.trim()).filter(Boolean)));
    if (ids.length === 0) return [];
    const prevManuallyUnread = manuallyUnreadTopicIdRef.current;
    const clearedManual = Boolean(prevManuallyUnread && ids.includes(prevManuallyUnread));
    if (clearedManual) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
    try {
      const updated = await api.markTopicsReadBatch(ids);
      if (updated.length > 0) {
        syncKnownTopicRead(knownTopicsRef.current, updated, lastPingNoteByTopicRef.current);
        setTopics((prev) => mergeTopicListByRead(prev, updated));
      }
      return updated;
    } catch (err) {
      if (clearedManual && manuallyUnreadTopicIdRef.current === null) {
        manuallyUnreadTopicIdRef.current = prevManuallyUnread;
        setManuallyUnreadTopicId(prevManuallyUnread);
      }
      throw err;
    }
  }, [knownTopicsRef, lastPingNoteByTopicRef, setTopics]);

  const markReadIfVisible = useCallback(
    async (topicId: string, upToSeq?: number): Promise<boolean> => {
      if (manuallyUnreadTopicIdRef.current === topicId) return false;
      const ctx = getCurrentFocusContext();
      if (!ctx.windowFocused || ctx.viewedTopicId !== topicId) return false;
      try {
        const updated = await api.markTopicRead(topicId, upToSeq);
        syncKnownTopicRead(knownTopicsRef.current, updated, lastPingNoteByTopicRef.current);
        setTopics((prev) => mergeTopicListByRead(prev, updated));
        return true;
      } catch {
        return false;
      }
    },
    [getCurrentFocusContext, knownTopicsRef, lastPingNoteByTopicRef, setTopics],
  );

  const clearManualUnread = useCallback(() => {
    if (manuallyUnreadTopicIdRef.current !== null) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
  }, []);

  return {
    manuallyUnreadTopicId,
    clearManualUnread,
    handleMarkTopicUnread,
    handleMarkTopicRead,
    handleMarkTopicsRead,
    markReadIfVisible,
  };
}

function useExternalTopicAndTitles(params: {
  activeTopicId: string | null;
  creatingNewTopic: boolean;
  topics: Topic[];
  archivedTopics: Topic[];
  topicsLoaded: boolean;
  topicsRef: React.RefObject<Topic[]>;
  externalTopic: Topic | null;
  externalTopicRef: React.RefObject<Topic | null>;
  applyFetchedTopic: (fetched: Topic) => void;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
}) {
  const {
    activeTopicId, creatingNewTopic, topics, archivedTopics, topicsLoaded,
    topicsRef, externalTopic, externalTopicRef, applyFetchedTopic, setExternalTopic, setActiveTopicId,
  } = params;
  const [extraTopicTitles, setExtraTopicTitles] = useState<Record<string, string>>({});
  const fetchedTopicTitleIdsRef = useRef<Set<string>>(new Set());

  // Load topic metadata directly when viewing an archived topic (not in active sidebar list).
  useEffect(() => {
    if (!activeTopicId || creatingNewTopic || !topicsLoaded) return;
    if (topics.some((t) => t.id === activeTopicId)) {
      setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
      return;
    }
    if (externalTopicRef.current?.id === activeTopicId) return;
    let cancelled = false;
    void api
      .getTopic(activeTopicId)
      .then((res) => {
        if (cancelled) return;
        applyFetchedTopic(res.topic);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
          setActiveTopicId((curr) =>
            curr !== activeTopicId ? curr : (topicsRef.current.find((t) => t.id !== activeTopicId)?.id ?? null),
          );
        }
      });
    return () => { cancelled = true; };
  }, [activeTopicId, creatingNewTopic, topics, topicsLoaded, setActiveTopicId, setExternalTopic, applyFetchedTopic, externalTopicRef, topicsRef]);

  const topicTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, title] of Object.entries(extraTopicTitles)) if (title) map.set(id, title);
    for (const t of archivedTopics) if (t.title) map.set(t.id, t.title);
    for (const t of topics) if (t.title) map.set(t.id, t.title);
    if (externalTopic?.title) map.set(externalTopic.id, externalTopic.title);
    return map;
  }, [extraTopicTitles, archivedTopics, topics, externalTopic]);

  const ensureTopicTitles = useCallback((ids: readonly string[]) => {
    for (const rawId of ids) {
      const id = rawId.trim();
      if (!id || fetchedTopicTitleIdsRef.current.has(id)) continue;
      fetchedTopicTitleIdsRef.current.add(id);
      void api
        .getTopic(id)
        .then((res) => {
          const title = res.topic?.title?.trim();
          if (title) setExtraTopicTitles((prev) => (prev[id] === title ? prev : { ...prev, [id]: title }));
        })
        .catch(() => {
          // keep marked as attempted so missing/deleted topic IDs never refetch in a loop
        });
    }
  }, []);

  return { topicTitles, ensureTopicTitles };
}

function useWorkspaceSecondaryResources(
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const [works, setWorks] = useState<Work[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<Approval[]>([]);
  const pendingApprovalsRef = useRef<Approval[]>(pendingApprovals);
  pendingApprovalsRef.current = pendingApprovals;
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [paseoAvailable, setPaseoAvailable] = useState<PaseoSchedulePreview[]>([]);
  const [schedulesRevision, setSchedulesRevision] = useState(0);

  const refreshWorks = useCallback(async () => {
    setWorks((await api.listWorks()).works ?? []);
  }, []);

  const refreshSchedules = useCallback(async () => {
    try {
      const res = await api.listSchedules();
      setSchedules(res.schedules ?? []);
      setPaseoAvailable(res.paseoAvailable ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshInbox = useCallback(async () => {
    try {
      const snap = await api.getInbox();
      setPendingApprovals(snap.pendingApprovals ?? []);
      setHandledApprovals(snap.handledApprovals ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const upsertApproval = useCallback((a: Approval) => {
    // Mirror the server inbox placement: pending cards and approved-but-failed evolution cards
    // ("needs re-confirm", reopenable) live in the pending list so a live approval_updated SSE
    // never moves such a card into history while a refresh puts it back in pending.
    if (a.status === "pending" || isReopenableApproval(a)) {
      setPendingApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)]);
      setHandledApprovals((prev) => prev.filter((item) => item.id !== a.id));
    } else {
      setPendingApprovals((prev) => prev.filter((item) => item.id !== a.id));
      setHandledApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)].slice(0, 100));
    }
  }, []);

  const removeTopicApprovals = useCallback((topicId: string) => {
    setPendingApprovals((prev) => prev.filter((item) => item.topicId !== topicId));
    setHandledApprovals((prev) => prev.filter((item) => item.topicId !== topicId));
  }, []);

  const upsertWork = useCallback((w: Work) => {
    setWorks((prev) => [w, ...prev.filter((item) => item.id !== w.id)]);
  }, []);

  const removeWork = useCallback(
    (workId: string) => {
      setWorks((prev) => prev.filter((item) => item.id !== workId));
      setActiveWorkId((curr) => (curr === workId ? null : curr));
    },
    [setActiveWorkId],
  );

  const schedulesActiveCount = useMemo(() => schedules.filter((s) => s.enabled).length, [schedules]);
  const schedulesRunning = useMemo(() => schedules.some((s) => s.lastStatus === "running"), [schedules]);
  const schedulesErrorCount = useMemo(
    () =>
      schedules.filter(
        (s) => s.enabled && (s.lastStatus === "error" || s.lastCheckStatus === "error"),
      ).length,
    [schedules],
  );
  const activeScheduleTopicIds = useMemo(() => collectActiveScheduleTopicIds(schedules), [schedules]);

  return {
    works, refreshWorks, upsertWork, removeWork,
    pendingApprovals, pendingApprovalsRef, handledApprovals, refreshInbox, upsertApproval, removeTopicApprovals,
    schedules, paseoAvailable, schedulesRevision, setSchedulesRevision,
    refreshSchedules, schedulesActiveCount, schedulesRunning, schedulesErrorCount, activeScheduleTopicIds,
  };
}

function applyProjectGroupToTopics(
  list: Topic[],
  project: Project,
  changes: Map<string, string | undefined>,
): Topic[] {
  return list.map((t) =>
    t.projects[0]?.id === project.id
      ? { ...t, projects: [project, ...t.projects.slice(1)], groupName: changes.get(t.id) ?? t.groupName }
      : t,
  );
}

function useArchivedTopicsCache(
  knownTopicsRef: React.RefObject<Map<string, Topic>>,
  lastPingNoteByTopicRef: React.RefObject<Map<string, string>>,
) {
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [archivedTopicsCount, setArchivedTopicsCount] = useState(0);
  const [archivedTopicsLoaded, setArchivedTopicsLoaded] = useState(false);
  const [archivedTopicsLoading, setArchivedTopicsLoading] = useState(false);

  const archivedTopicsRef = useRef<Topic[]>(archivedTopics);
  archivedTopicsRef.current = archivedTopics;
  const archivedTopicsCountRef = useRef(archivedTopicsCount);
  archivedTopicsCountRef.current = archivedTopicsCount;
  const archivedTopicsLoadedRef = useRef(archivedTopicsLoaded);
  archivedTopicsLoadedRef.current = archivedTopicsLoaded;
  const archivedLoadPromiseRef = useRef<Promise<void> | null>(null);
  const archivedRefreshSeqRef = useRef(0);

  const setArchivedCount = useCallback((count: number) => {
    const safe = Math.max(0, count);
    archivedTopicsCountRef.current = safe;
    setArchivedTopicsCount(safe);
  }, []);

  const refreshArchivedTopics = useCallback(async () => {
    const seq = ++archivedRefreshSeqRef.current;
    const before = new Map(knownTopicsRef.current);
    setArchivedTopicsLoading(true);
    try {
      const archivedList = await api.listTopics({ archived: "only" });
      if (seq !== archivedRefreshSeqRef.current) return;
      const { known: nextKnown, items: mergedArchived } = reconcileTopicList(
        before, knownTopicsRef.current, archivedList, "archived",
      );
      syncPingNotesAfterRefresh(nextKnown, lastPingNoteByTopicRef.current);
      knownTopicsRef.current = nextKnown;
      archivedTopicsRef.current = mergedArchived;
      archivedTopicsCountRef.current = mergedArchived.length;
      archivedTopicsLoadedRef.current = true;
      setArchivedTopics(mergedArchived);
      setArchivedTopicsCount(mergedArchived.length);
      setArchivedTopicsLoaded(true);
    } catch {
      // Keep archivedTopicsLoaded unchanged so subsequent views can retry cleanly.
    } finally {
      if (seq === archivedRefreshSeqRef.current) {
        setArchivedTopicsLoading(false);
      }
    }
  }, [knownTopicsRef, lastPingNoteByTopicRef]);

  const ensureArchivedTopicsLoaded = useCallback(() => {
    if (archivedTopicsLoadedRef.current) return Promise.resolve();
    if (archivedLoadPromiseRef.current) return archivedLoadPromiseRef.current;
    const p = refreshArchivedTopics().finally(() => {
      if (archivedLoadPromiseRef.current === p) {
        archivedLoadPromiseRef.current = null;
      }
    });
    archivedLoadPromiseRef.current = p;
    return p;
  }, [refreshArchivedTopics]);

  const applyArchivedCacheState = useCallback(
    (next: { archivedTopics: Topic[]; archivedCount: number; archivedLoaded: boolean }) => {
      archivedTopicsRef.current = next.archivedTopics;
      archivedTopicsCountRef.current = next.archivedCount;
      setArchivedTopics(next.archivedTopics);
      setArchivedTopicsCount(next.archivedCount);
    },
    [],
  );

  const syncArchivedTopicUpdated = useCallback(
    (prevTopic: Topic | undefined, updated: Topic) => {
      const next = applyArchivedTopicUpdated(
        {
          archivedTopics: archivedTopicsRef.current,
          archivedCount: archivedTopicsCountRef.current,
          archivedLoaded: archivedTopicsLoadedRef.current,
        },
        prevTopic,
        updated,
      );
      applyArchivedCacheState(next);
    },
    [applyArchivedCacheState],
  );

  const syncArchivedTopicDeleted = useCallback(
    (prevTopic: Topic | undefined, topicId: string) => {
      const next = applyArchivedTopicDeleted(
        {
          archivedTopics: archivedTopicsRef.current,
          archivedCount: archivedTopicsCountRef.current,
          archivedLoaded: archivedTopicsLoadedRef.current,
        },
        prevTopic,
        topicId,
      );
      applyArchivedCacheState(next);
    },
    [applyArchivedCacheState],
  );

  return {
    archivedTopics,
    setArchivedTopics,
    archivedTopicsCount,
    archivedTopicsLoaded,
    archivedTopicsLoading,
    archivedTopicsLoadedRef,
    setArchivedCount,
    refreshArchivedTopics,
    ensureArchivedTopicsLoaded,
    syncArchivedTopicUpdated,
    syncArchivedTopicDeleted,
  };
}

export function useWorkspaceData({
  activeTopicId,
  creatingNewTopic,
  activeTopicIdRef,
  creatingNewTopicRef,
  setActiveTopicId,
  setActiveWorkId,
  getCurrentFocusContext,
}: UseWorkspaceDataOptions) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topicsLoaded, setTopicsLoaded] = useState(false);
  const [externalTopic, setExternalTopic] = useState<Topic | null>(null);

  const externalTopicRef = useRef<Topic | null>(externalTopic);
  externalTopicRef.current = externalTopic;
  const topicsRef = useRef<Topic[]>(topics);
  topicsRef.current = topics;
  const knownTopicsRef = useRef<Map<string, Topic>>(new Map());
  const initialTopicsSeededRef = useRef(false);
  const suppressedStopUntilRef = useRef<Map<string, number>>(new Map());
  const lastPingNoteByTopicRef = useRef<Map<string, string>>(new Map());

  const archived = useArchivedTopicsCache(knownTopicsRef, lastPingNoteByTopicRef);
  const {
    archivedTopics,
    setArchivedTopics,
    archivedTopicsCount,
    archivedTopicsLoaded,
    archivedTopicsLoading,
    archivedTopicsLoadedRef,
    setArchivedCount,
    refreshArchivedTopics,
    ensureArchivedTopicsLoaded,
    syncArchivedTopicUpdated,
    syncArchivedTopicDeleted,
  } = archived;

  const refreshAgents = useCallback(async (nextAgents?: Agent[]) => {
    setAgents(nextAgents ?? (await api.listAgents()));
  }, []);

  const applyGroups = useCallback((result: Project | GroupResult) => {
    const project = "project" in result ? result.project : result;
    const changes = new Map(
      ("updatedTopics" in result ? result.updatedTopics : []).map((t) => [t.topicId, t.groupName]),
    );
    setProjects((prev) => prev.map((p) => (p.id === project.id ? project : p)));
    setTopics((prev) => applyProjectGroupToTopics(prev, project, changes));
    setArchivedTopics((prev) => applyProjectGroupToTopics(prev, project, changes));
  }, [setArchivedTopics]);

  const refreshProjects = useCallback(async () => {
    setProjects(await api.listProjects());
  }, []);

  // Single-flight coalescer for refreshTopics: concurrent triggers (e.g. message_created bursts
  // across many topics) share one in-flight listTopicsWithMeta request, and any trigger during
  // that flight schedules exactly one follow-up refresh after it settles. Each caller's
  // onFailure callback is preserved and invoked when the refresh it joined fails.
  const runRefreshTopicsOnce = useCallback(async (onFailures: Array<((error: unknown) => void) | undefined>): Promise<void> => {
    const before = new Map(knownTopicsRef.current);
    try {
      const { topics: list, archivedCount } = await api.listTopicsWithMeta();
      const { known: nextKnown, items: activeMerged } = reconcileTopicList(
        before, knownTopicsRef.current, list, "active",
      );
      syncPingNotesAfterRefresh(nextKnown, lastPingNoteByTopicRef.current, activeMerged);
      knownTopicsRef.current = nextKnown;
      initialTopicsSeededRef.current = true;
      setTopics((prev) => mergeTopicsSnapshotList(prev, activeMerged).filter((t) => !t.archived));
      setArchivedCount(archivedCount);
      setActiveTopicId((prev) => (prev || creatingNewTopicRef.current ? prev : (activeMerged[0]?.id ?? null)));
      setTopicsLoaded(true);
      if (archivedTopicsLoadedRef.current) {
        void refreshArchivedTopics();
      }
    } catch (error) {
      for (const onFailure of onFailures) onFailure?.(error);
      // Keep topicsLoaded unchanged on transient startup/restart errors.
    }
  }, [archivedTopicsLoadedRef, creatingNewTopicRef, refreshArchivedTopics, setActiveTopicId, setArchivedCount]);

  const refreshTopics = useMemo(
    () => createTopicRefreshCoalescer(runRefreshTopicsOnce),
    [runRefreshTopicsOnce],
  );

  const updateKnownTopic = useCallback((updated: Topic) => {
    applyKnownTopicUpdate({
      knownTopicsRef, lastPingNoteByTopicRef, externalTopicRef,
      setTopics, setExternalTopic, syncArchivedTopicUpdated,
    }, updated);
  }, [syncArchivedTopicUpdated]);

  const applyFetchedTopic = useCallback((fetched: Topic) => {
    applyFetchedExternalTopic({
      knownTopicsRef, lastPingNoteByTopicRef, externalTopicRef, archivedTopicsLoadedRef,
      setTopics, setExternalTopic, syncArchivedTopicUpdated,
    }, fetched);
  }, [archivedTopicsLoadedRef, syncArchivedTopicUpdated]);

  const removeKnownTopic = useCallback((topicId: string) => {
    removeKnownTopicFromCache({
      knownTopicsRef, lastPingNoteByTopicRef, suppressedStopUntilRef,
      setTopics, setExternalTopic, syncArchivedTopicDeleted,
    }, topicId);
  }, [syncArchivedTopicDeleted]);

  const secondary = useWorkspaceSecondaryResources(setActiveWorkId);
  const { topicTitles, ensureTopicTitles } = useExternalTopicAndTitles({
    activeTopicId, creatingNewTopic, topics, archivedTopics, topicsLoaded,
    topicsRef, externalTopic, externalTopicRef, applyFetchedTopic, setExternalTopic, setActiveTopicId,
  });
  const readState = useTopicReadState({
    activeTopicIdRef, knownTopicsRef, lastPingNoteByTopicRef, setTopics, getCurrentFocusContext,
  });

  return {
    agents, setAgents, refreshAgents, projects, setProjects, refreshProjects, applyGroups,
    topics, setTopics, archivedTopics, setArchivedTopics, archivedTopicsCount,
    archivedTopicsLoaded, archivedTopicsLoading, ensureArchivedTopicsLoaded, refreshArchivedTopics,
    syncArchivedTopicUpdated, syncArchivedTopicDeleted, topicsLoaded, externalTopic,
    setExternalTopic, externalTopicRef, topicsRef, knownTopicsRef, initialTopicsSeededRef,
    suppressedStopUntilRef, lastPingNoteByTopicRef, refreshTopics, updateKnownTopic, removeKnownTopic,
    ...secondary, topicTitles, ensureTopicTitles, ...readState,
  };
}
