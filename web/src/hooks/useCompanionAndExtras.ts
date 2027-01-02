import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { syncDetectedHarnesses } from "../ui/AgentAvatar";
import {
  api,
  type CatGroupSnapshot,
  type CompanionSnapshot,
  type DetectedHarness,
  type FriendsSnapshot,
  type GroupWorkingEvent,
  type Topic,
} from "../lib/api";
import { VIEW_CACHE_KEYS, fetchCached, subscribeCached } from "../lib/viewCache";
import { stabilizeStringMap } from "../lib/topicLink";

export interface UseCompanionAndExtrasOptions {
  activeTopicIdRef: React.RefObject<string | null>;
  topicsRef: React.RefObject<Topic[]>;
  openTopicById: (id: string) => void;
  refreshTopics: () => Promise<void>;
  closeSettings: () => void;
}

function useHarnessesAndCommons() {
  const [harnessesRefreshTick, setHarnessesRefreshTick] = useState(0);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>([]);
  const [harnessesError, setHarnessesError] = useState("");
  const [commonsTableCount, setCommonsTableCount] = useState(0);
  const [commonsRevision, setCommonsRevision] = useState(0);
  const [commonsJustUpdated, setCommonsJustUpdated] = useState(false);

  const commonsPulseTimerRef = useRef<number | null>(null);
  const commonsCountReqSeqRef = useRef(0);
  const harnessesReqSeqRef = useRef(0);

  const refreshHarnesses = useCallback(
    async (force = true, opts?: { slim?: boolean }): Promise<DetectedHarness[] | null> => {
      const seq = ++harnessesReqSeqRef.current;
      try {
        // Slim cold-boot probe keeps only default + active-agent models and never poisons the
        // full catalog cache used by SettingsModal / ModelPickerPopover.
        const list = opts?.slim
          ? await api.listHarnesses(false, { slim: true })
          : await fetchCached(VIEW_CACHE_KEYS.harnesses, () => api.listHarnesses(force), { force });
        if (seq !== harnessesReqSeqRef.current) return null;
        syncDetectedHarnesses(list);
        setHarnesses(list);
        setHarnessesError("");
        return list;
      } catch (e) {
        if (seq === harnessesReqSeqRef.current) {
          setHarnessesError(e instanceof Error ? e.message : String(e));
        }
        return null;
      }
    },
    [],
  );

  useEffect(() => {
    return subscribeCached<DetectedHarness[]>(VIEW_CACHE_KEYS.harnesses, (next) => {
      syncDetectedHarnesses(next);
      setHarnesses(next);
      setHarnessesError("");
    });
  }, []);

  useEffect(() => {
    const force = harnessesRefreshTick > 0;
    void refreshHarnesses(force, force ? undefined : { slim: true });
  }, [harnessesRefreshTick, refreshHarnesses]);

  useEffect(() => {
    return () => {
      if (commonsPulseTimerRef.current !== null) {
        window.clearTimeout(commonsPulseTimerRef.current);
      }
    };
  }, []);

  const refreshCommonsCount = useCallback(async (force = false) => {
    const seq = ++commonsCountReqSeqRef.current;
    try {
      const ov = await fetchCached(
        VIEW_CACHE_KEYS.commonsOverview,
        () => api.getCommonsOverview(),
        { force },
      );
      if (seq !== commonsCountReqSeqRef.current) return;
      setCommonsTableCount(ov.tables.length);
    } catch {
      // ignore transient errors
    }
  }, []);

  const triggerCommonsUpdatedPulse = useCallback(() => {
    setCommonsRevision((n) => n + 1);
    setCommonsJustUpdated(true);
    if (commonsPulseTimerRef.current !== null) {
      window.clearTimeout(commonsPulseTimerRef.current);
    }
    commonsPulseTimerRef.current = window.setTimeout(() => {
      setCommonsJustUpdated(false);
      commonsPulseTimerRef.current = null;
    }, 2600);
  }, []);

  return {
    harnesses,
    setHarnesses,
    harnessesError,
    refreshHarnesses,
    harnessesRefreshTick,
    setHarnessesRefreshTick,
    commonsTableCount,
    setCommonsTableCount,
    commonsRevision,
    setCommonsRevision,
    commonsJustUpdated,
    refreshCommonsCount,
    triggerCommonsUpdatedPulse,
  };
}

function useCompanionState({
  activeTopicIdRef,
  topicsRef,
  openTopicById,
  refreshTopics,
  closeSettings,
}: UseCompanionAndExtrasOptions) {
  const [companion, setCompanion] = useState<CompanionSnapshot | null>(null);
  const [companionPanelOpen, setCompanionPanelOpen] = useState<boolean>(true);
  const [focusCompanionLoopId, setFocusCompanionLoopId] = useState<string | null>(null);
  const [focusCompanionRhythm, setFocusCompanionRhythm] = useState<boolean>(false);

  const refreshCompanion = useCallback(async () => {
    try {
      setCompanion(await api.getCompanion());
    } catch {
      // keep previous companion state if unavailable
    }
  }, []);

  const prevLoopTitlesRef = useRef<Map<string, string>>(new Map());
  const loopTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const lp of companion?.loops ?? []) {
      const title = lp.title?.trim();
      if (title) map.set(lp.id, title);
    }
    const stable = stabilizeStringMap(prevLoopTitlesRef.current, map);
    prevLoopTitlesRef.current = stable;
    return stable;
  }, [companion?.loops]);

  const handleSelectCompanionLoop = useCallback(
    (loopId: string) => {
      const dailyTopicId = companion?.config.topicId;
      if (dailyTopicId && activeTopicIdRef.current !== dailyTopicId) openTopicById(dailyTopicId);
      setCompanionPanelOpen(true);
      setFocusCompanionLoopId(loopId);
    },
    [companion?.config.topicId, openTopicById, activeTopicIdRef],
  );

  const [focusCompanionMemoryId, setFocusCompanionMemoryId] = useState<string | null>(null);
  const openCompanionTopic = useCallback(() => {
    closeSettings();
    setCompanionPanelOpen(true);
    void (async () => {
      let snap = companion;
      if (!snap || !snap.config.topicId) {
        try {
          snap = await api.getCompanion();
          setCompanion(snap);
        } catch {
          return;
        }
      }
      const tid = snap.config.topicId;
      if (!tid) return;
      if (!topicsRef.current.some((t) => t.id === tid)) await refreshTopics();
      openTopicById(tid);
    })();
  }, [companion, refreshTopics, openTopicById, closeSettings, topicsRef]);

  const handleOpenCompanionSettings = useCallback(() => {
    setFocusCompanionRhythm(true);
    openCompanionTopic();
  }, [openCompanionTopic]);

  const handleOpenCompanionMemory = useCallback(
    (memoryId: string) => {
      setFocusCompanionMemoryId(memoryId);
      openCompanionTopic();
    },
    [openCompanionTopic],
  );

  const handleOrganizeCompanion = useCallback(async () => {
    if (companion?.organizing) return;
    setCompanion((prev) => (prev ? { ...prev, organizing: true } : prev));
    try {
      await api.organizeCompanion(true);
    } catch (e) {
      api.getCompanion().then((next) => setCompanion(next)).catch(() => {});
      throw e;
    }
  }, [companion?.organizing]);

  const handleEnableCompanionAutoOrganize = useCallback(async () => {
    setCompanion(await api.updateCompanionConfig({ autoOrganize: true }));
  }, []);

  return {
    companion, setCompanion, companionPanelOpen, setCompanionPanelOpen,
    focusCompanionMemoryId, setFocusCompanionMemoryId,
    focusCompanionLoopId, setFocusCompanionLoopId, focusCompanionRhythm, setFocusCompanionRhythm,
    refreshCompanion, loopTitles, handleSelectCompanionLoop, handleOpenCompanionSettings,
    handleOpenCompanionMemory, handleOrganizeCompanion, handleEnableCompanionAutoOrganize,
  };
}

export function useCompanionAndExtras(options: UseCompanionAndExtrasOptions) {
  const companionState = useCompanionState(options);
  const harnessesAndCommons = useHarnessesAndCommons();
  const [friendsSnapshot, setFriendsSnapshot] = useState<FriendsSnapshot | null>(null);
  const [groupsSnapshot, setGroupsSnapshot] = useState<CatGroupSnapshot | null>(null);
  const [memorySettingsTick, setMemorySettingsTick] = useState(0);
  const [memoryFocusTick, setMemoryFocusTick] = useState(0);
  const friendsAvatarsLoadedRef = useRef(false);
  const groupsAvatarsLoadedRef = useRef(false);
  const socialAvatarsLoadingRef = useRef(false);

  const refreshFriends = useCallback(async (opts?: { avatars?: boolean }) => {
    try {
      setFriendsSnapshot(await api.getFriends(opts));
      if (opts?.avatars !== false) friendsAvatarsLoadedRef.current = true;
    } catch {
      // keep previous friends state if unavailable
    }
  }, []);

  const refreshGroups = useCallback(async (opts?: { slim?: boolean; avatars?: boolean }) => {
    try {
      setGroupsSnapshot(await api.getGroups(opts));
      if (opts?.avatars !== false) groupsAvatarsLoadedRef.current = true;
    } catch {
      // keep previous groups state if unavailable
    }
  }, []);

  const ensureSocialAvatarsLoaded = useCallback(() => {
    const needFriends = !friendsAvatarsLoadedRef.current;
    const needGroups = !groupsAvatarsLoadedRef.current;
    if ((!needFriends && !needGroups) || socialAvatarsLoadingRef.current) return;
    socialAvatarsLoadingRef.current = true;
    const tasks: Promise<void>[] = [];
    if (needFriends) tasks.push(refreshFriends());
    if (needGroups) tasks.push(refreshGroups({ slim: true }));
    void Promise.allSettled(tasks).finally(() => {
      socialAvatarsLoadingRef.current = false;
    });
  }, [refreshFriends, refreshGroups]);

  const applyGroupWorking = useCallback((ev: GroupWorkingEvent) => {
    setGroupsSnapshot((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        groups: prev.groups.map((g) =>
          g.id === ev.groupId ? { ...g, working: ev.working ?? [] } : g,
        ),
      };
    });
  }, []);

  useEffect(() => {
    void refreshFriends({ avatars: false });
    void refreshGroups({ slim: true, avatars: false });
  }, [refreshFriends, refreshGroups]);

  const friendsOnlineCount = useMemo(
    () => (friendsSnapshot?.friends ?? []).filter((f) => f.status !== "offline").length,
    [friendsSnapshot],
  );
  const consumeMemoryFocus = useCallback(() => setMemoryFocusTick(0), []);

  return {
    ...companionState,
    ...harnessesAndCommons,
    friendsSnapshot,
    setFriendsSnapshot,
    refreshFriends,
    friendsOnlineCount,
    groupsSnapshot,
    setGroupsSnapshot,
    refreshGroups,
    ensureSocialAvatarsLoaded,
    applyGroupWorking,
    memorySettingsTick,
    setMemorySettingsTick,
    memoryFocusTick,
    setMemoryFocusTick,
    consumeMemoryFocus,
  };
}
