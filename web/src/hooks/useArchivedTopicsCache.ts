import { useCallback, useRef, useState } from "react";
import { api, type Topic } from "../lib/api";
import {
  applyArchivedTopicDeleted,
  applyArchivedTopicUpdated,
  reconcileTopicList,
  syncPingNotesAfterRefresh,
} from "../lib/topicFilter";

export function useArchivedTopicsCache(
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
