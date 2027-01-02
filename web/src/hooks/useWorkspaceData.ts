import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  api,
  type Agent,
  type GroupResult,
  type Project,
  type Topic,
} from "../lib/api";
import { applyProjectGroupToTopics, NO_PROJECT_GROUP_ID } from "../lib/sidebarView";
import { forgetPlaces } from "../lib/navHistory";
import type { FocusContext } from "../lib/notifications";
import { createTopicRefreshCoalescer } from "../lib/topicRefreshCoalescer";
import {
  applyFetchedExternalTopic,
  applyKnownTopicUpdate,
  mergeTopicListByRead,
  mergeTopicsSnapshotList,
  pickDefaultWorkspaceTopicId,
  reconcileTopicList,
  removeKnownTopicFromCache,
  syncKnownTopicRead,
  syncPingNotesAfterRefresh,
} from "../lib/topicFilter";
import { stabilizeStringMap } from "../lib/topicLink";
import { useArchivedTopicsCache } from "./useArchivedTopicsCache";
import { useWorkspaceSecondaryResources } from "./useWorkspaceSecondaryResources";

export interface UseWorkspaceDataOptions {
  activeTopicId: string | null;
  creatingNewTopic: boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  creatingNewTopicRef: React.RefObject<boolean>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>;
  getCurrentFocusContext: () => FocusContext;
  isInSocialSpace: () => boolean;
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

  const commitTopicRead = useCallback(
    async (topicId: string, upToSeq?: number): Promise<boolean> => {
      try {
        const updated = await api.markTopicRead(topicId, upToSeq);
        syncKnownTopicRead(knownTopicsRef.current, updated, lastPingNoteByTopicRef.current);
        setTopics((prev) => mergeTopicListByRead(prev, updated));
        return true;
      } catch {
        return false;
      }
    },
    [knownTopicsRef, lastPingNoteByTopicRef, setTopics],
  );

  const markReadIfVisible = useCallback(
    async (topicId: string, upToSeq?: number): Promise<boolean> => {
      if (manuallyUnreadTopicIdRef.current === topicId) return false;
      const ctx = getCurrentFocusContext();
      if (!ctx.windowFocused || ctx.viewedTopicId !== topicId) return false;
      return commitTopicRead(topicId, upToSeq);
    },
    [getCurrentFocusContext, commitTopicRead],
  );

  const markSecondaryTopicReadIfFocused = useCallback(
    async (topicId: string, upToSeq?: number): Promise<boolean> => {
      if (manuallyUnreadTopicIdRef.current === topicId) return false;
      if (!getCurrentFocusContext().windowFocused) return false;
      return commitTopicRead(topicId, upToSeq);
    },
    [getCurrentFocusContext, commitTopicRead],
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
    markSecondaryTopicReadIfFocused,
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
  isInSocialSpace: () => boolean;
}) {
  const {
    activeTopicId, creatingNewTopic, topics, archivedTopics, topicsLoaded,
    topicsRef, externalTopic, externalTopicRef, applyFetchedTopic, setExternalTopic, setActiveTopicId,
    isInSocialSpace,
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
          forgetPlaces((place) => place.id === activeTopicId);
          setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
          setActiveTopicId((curr) =>
            curr !== activeTopicId
              ? curr
              : isInSocialSpace()
                ? null
                : pickDefaultWorkspaceTopicId(topicsRef.current, activeTopicId),
          );
        }
      });
    return () => { cancelled = true; };
  }, [activeTopicId, creatingNewTopic, topics, topicsLoaded, setActiveTopicId, setExternalTopic, applyFetchedTopic, externalTopicRef, topicsRef, isInSocialSpace]);

  const prevTopicTitlesRef = useRef<Map<string, string>>(new Map());
  const topicTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, title] of Object.entries(extraTopicTitles)) if (title) map.set(id, title);
    for (const t of archivedTopics) if (t.title) map.set(t.id, t.title);
    for (const t of topics) if (t.title) map.set(t.id, t.title);
    if (externalTopic?.title) map.set(externalTopic.id, externalTopic.title);
    const stable = stabilizeStringMap(prevTopicTitlesRef.current, map);
    prevTopicTitlesRef.current = stable;
    return stable;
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

export function useWorkspaceData({
  activeTopicId,
  creatingNewTopic,
  activeTopicIdRef,
  creatingNewTopicRef,
  setActiveTopicId,
  setActiveWorkId,
  getCurrentFocusContext,
  isInSocialSpace,
}: UseWorkspaceDataOptions) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [unassignedTopicGroups, setUnassignedTopicGroups] = useState<string[]>([]);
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
    if (project.id === NO_PROJECT_GROUP_ID) setUnassignedTopicGroups(project.topicGroups ?? []);
    else setProjects((prev) => prev.map((p) => (p.id === project.id ? project : p)));
    setTopics((prev) => applyProjectGroupToTopics(prev, project, changes));
    setArchivedTopics((prev) => applyProjectGroupToTopics(prev, project, changes));
  }, [setArchivedTopics]);

  const refreshProjects = useCallback(async () => {
    const result = await api.listProjects();
    setProjects(result.projects);
    setUnassignedTopicGroups(result.unassignedTopicGroups ?? []);
  }, []);

  // Single-flight coalescer for refreshTopics: concurrent triggers (e.g. message_created bursts
  // across many topics) share one in-flight listTopicsWithMeta request, and any trigger during
  // that flight schedules exactly one follow-up refresh after it settles. Each caller's
  // onFailure callback is preserved and invoked when the refresh it joined fails.
  const runRefreshTopicsOnce = useCallback(async (onFailures: Array<((error: unknown) => void) | undefined>): Promise<void> => {
    const before = new Map(knownTopicsRef.current);
    try {
      const { topics: list, archivedCount } = await api.listTopicsWithMeta({ slim: true });
      const { known: nextKnown, items: activeMerged } = reconcileTopicList(
        before, knownTopicsRef.current, list, "active",
      );
      syncPingNotesAfterRefresh(nextKnown, lastPingNoteByTopicRef.current, activeMerged);
      knownTopicsRef.current = nextKnown;
      initialTopicsSeededRef.current = true;
      setTopics((prev) => mergeTopicsSnapshotList(prev, activeMerged).filter((t) => !t.archived));
      setArchivedCount(archivedCount);
      setActiveTopicId((prev) =>
        prev || creatingNewTopicRef.current || isInSocialSpace()
          ? prev
          : pickDefaultWorkspaceTopicId(activeMerged),
      );
      setTopicsLoaded(true);
      if (archivedTopicsLoadedRef.current) {
        void refreshArchivedTopics();
      }
    } catch (error) {
      for (const onFailure of onFailures) onFailure?.(error);
      // Keep topicsLoaded unchanged on transient startup/restart errors.
    }
  }, [archivedTopicsLoadedRef, creatingNewTopicRef, isInSocialSpace, refreshArchivedTopics, setActiveTopicId, setArchivedCount]);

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
    forgetPlaces((place) => place.id === topicId);
    removeKnownTopicFromCache({
      knownTopicsRef, lastPingNoteByTopicRef, suppressedStopUntilRef,
      setTopics, setExternalTopic, syncArchivedTopicDeleted,
    }, topicId);
  }, [syncArchivedTopicDeleted]);

  const secondary = useWorkspaceSecondaryResources(setActiveWorkId);
  const { topicTitles, ensureTopicTitles } = useExternalTopicAndTitles({
    activeTopicId, creatingNewTopic, topics, archivedTopics, topicsLoaded,
    topicsRef, externalTopic, externalTopicRef, applyFetchedTopic, setExternalTopic, setActiveTopicId,
    isInSocialSpace,
  });
  const readState = useTopicReadState({
    activeTopicIdRef, knownTopicsRef, lastPingNoteByTopicRef, setTopics, getCurrentFocusContext,
  });

  return {
    agents, setAgents, refreshAgents, projects, unassignedTopicGroups, setProjects, refreshProjects, applyGroups,
    topics, setTopics, archivedTopics, setArchivedTopics, archivedTopicsCount,
    archivedTopicsLoaded, archivedTopicsLoading, ensureArchivedTopicsLoaded, refreshArchivedTopics,
    syncArchivedTopicUpdated, syncArchivedTopicDeleted, topicsLoaded, externalTopic,
    setExternalTopic, externalTopicRef, topicsRef, knownTopicsRef, initialTopicsSeededRef,
    suppressedStopUntilRef, lastPingNoteByTopicRef, refreshTopics, updateKnownTopic, removeKnownTopic,
    ...secondary, topicTitles, ensureTopicTitles, ...readState,
  };
}
