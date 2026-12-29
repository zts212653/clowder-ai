import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
  api,
  isAgentReady,
  reconnectGlobalEvents,
  subscribeGlobalEvents,
  type Agent,
  type Approval,
  type CatCafePreset,
  type CatGroupSnapshot,
  type DetectedHarness,
  type FriendsSnapshot,
  type InboxSnapshot,
  type Locale,
  type LocalePref,
  type Project,
  type Topic,
  type UIStyle,
  type UIStyleSnapshot,
  type UserProfile,
} from "../../lib/api";
import {
  createI18nContextValue,
  detectBrowserLocale,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  writeCachedLocale,
} from "../../lib/i18n";
import { buildInboxPendingEntries } from "../../lib/inbox";
import { applyGroupWorkingUpdate } from "../../lib/mobileFriends";
import { loadMobileHostAppearance } from "../../lib/mobileHostAppearance";
import { MobileStartupStream } from "../../lib/mobileStartupStream";
import { reconcileHostTopicsSnapshot } from "../../lib/mobileSyncReconcile";
import { setBrowserFaviconTheme } from "../../lib/notifications";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import {
  isTopicSnapshotStale,
  mergeTopicsSnapshotList,
  upsertActiveTopic,
} from "../../lib/topicFilter";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  DEFAULT_USER_PROFILE,
  localizeCatCafePresets,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "../../lib/uiStyle";
import { syncDetectedHarnesses } from "../../ui/AgentAvatar";
import {
  THEME_KEY,
  readThemeChoice,
  resolveDocumentTheme,
  syncThemeColorMeta,
  type MultiHostInboxEntry,
  type ThemeChoice,
} from "./mobileTypes";

export interface UseMobileHostSyncOptions {
  onSelectDefaultTopic: (topics: Topic[]) => void;
  onResetEmptyHost: () => void;
}

function useMobileAppearanceSync(uiStyle: UIStyle, themeChoice: ThemeChoice) {
  const [viewportStyle, setViewportStyle] = useState<CSSProperties | undefined>(undefined);

  useEffect(() => {
    document.documentElement.dataset.uiStyle = uiStyle;
    writeCachedUIStyle(uiStyle);
    syncThemeColorMeta(resolveDocumentTheme(themeChoice), uiStyle);
  }, [uiStyle, themeChoice]);

  useEffect(() => {
    const apply = () => {
      const resolved = resolveDocumentTheme(themeChoice);
      document.documentElement.dataset.theme = resolved;
      setBrowserFaviconTheme(resolved === "dark");
      syncThemeColorMeta(resolved, uiStyle);
    };
    apply();
    try {
      localStorage.setItem(THEME_KEY, themeChoice);
    } catch {
      // ignore
    }
    if (themeChoice !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeChoice, uiStyle]);

  useEffect(() => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const syncViewport = () => {
      const height = Math.round(vv.height);
      const top = Math.max(0, Math.round(vv.offsetTop));
      if (height > 0 && (Math.abs(height - window.innerHeight) > 4 || top > 0)) {
        setViewportStyle({ height: `${height}px`, top: `${top}px`, bottom: "auto" });
      } else {
        setViewportStyle(undefined);
      }
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
    };
  }, []);

  return viewportStyle;
}

async function fetchAllOnlineHostsInbox(): Promise<{
  nextMap: Record<string, MultiHostInboxEntry[]>;
  activeHandled: Approval[] | null;
}> {
  const onlineHosts = relayClient.getSnapshot().hosts.filter((h) => h.online);
  const nextMap: Record<string, MultiHostInboxEntry[]> = {};
  let activeHandled: Approval[] | null = null;
  await Promise.all(
    onlineHosts.map(async (host) => {
      try {
        const res = await relayClient.request("/api/v1/inbox", { method: "GET" }, host.deviceId);
        if (!res.ok) return;
        const inbox = res.json<InboxSnapshot>();
        const topicsRes = await relayClient.request("/api/v1/topics", { method: "GET" }, host.deviceId);
        const hostTopics = topicsRes.ok ? (topicsRes.json<{ topics: Topic[] }>().topics ?? []) : [];
        const entries = buildInboxPendingEntries(inbox.pendingApprovals ?? [], hostTopics);
        nextMap[host.deviceId] = entries.map((e) => ({
          ...e,
          hostId: host.deviceId,
          hostName: host.deviceName,
        }));
        if (host.deviceId === relayClient.getActiveHostId()) {
          activeHandled = inbox.handledApprovals ?? [];
        }
      } catch {
        // ignore offline/transient host errors
      }
    }),
  );
  return { nextMap, activeHandled };
}

interface ActiveHostGlobalSync {
  token: number;
  updatedTopics: Map<string, Topic>;
  deletedTopics: Set<string>;
  projects?: Project[];
  agents?: Agent[];
  styleSnap?: UIStyleSnapshot;
}

interface MobileHostGlobalEventsParams {
  subscribedHostId: string;
  sessionReady: boolean;
  activeHostIdRef: React.MutableRefObject<string>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setProjects: React.Dispatch<React.SetStateAction<Project[]>>;
  setAgents: React.Dispatch<React.SetStateAction<Agent[]>>;
  setHarnesses: React.Dispatch<React.SetStateAction<DetectedHarness[]>>;
  setCatPresets: React.Dispatch<React.SetStateAction<CatCafePreset[]>>;
  setFriendsSnapshot: React.Dispatch<React.SetStateAction<FriendsSnapshot | null>>;
  setGroupsSnapshot: React.Dispatch<React.SetStateAction<CatGroupSnapshot | null>>;
  setLoadedHostId: React.Dispatch<React.SetStateAction<string>>;
  setPendingByHost: React.Dispatch<React.SetStateAction<Record<string, MultiHostInboxEntry[]>>>;
  applyHostStyleSnapshot: (styleSnap: UIStyleSnapshot, hostId: string) => void;
  refreshAllHostsInbox: () => Promise<void>;
}

function buildMobileHostGlobalHandlers(
  params: Omit<MobileHostGlobalEventsParams, "sessionReady">,
  isCurrentHost: () => boolean,
  stream: MobileStartupStream,
): Parameters<typeof subscribeGlobalEvents>[0] {
  const {
    subscribedHostId, setTopics, setProjects, setAgents, setHarnesses,
    setCatPresets, setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId, setPendingByHost, applyHostStyleSnapshot, refreshAllHostsInbox,
  } = params;
  let hostSyncToken = 0;
  let activeSync: ActiveHostGlobalSync | null = null;

  const syncHostSnapshot = () => {
    if (!isCurrentHost()) return;
    const token = ++hostSyncToken;
    activeSync = { token, updatedTopics: new Map(), deletedTopics: new Set() };
    const isStale = () => !isCurrentHost() || hostSyncToken !== token;
    void fetchActiveHostDataBundle(isStale)
      .then(([{ styleSnap, agents }, harnessRes, projList, tpList, friendsSnap, groupsSnap]) => {
        if (isStale()) return;
        const captured = activeSync && activeSync.token === token ? activeSync : null;
        if (activeSync && activeSync.token === token) activeSync = null;
        const finalStyle = captured?.styleSnap ?? styleSnap;
        if (finalStyle) applyHostStyleSnapshot(finalStyle, subscribedHostId);
        if (captured?.agents) setAgents(captured.agents);
        else if (!finalStyle?.agents && agents) setAgents(agents);
        if (harnessRes && harnessRes.length > 0) {
          syncDetectedHarnesses(harnessRes);
          setHarnesses(harnessRes);
        }
        setProjects(captured?.projects ?? projList ?? []);
        setTopics((prev) => {
          const nextList = captured
            ? reconcileHostTopicsSnapshot(tpList, captured.updatedTopics, captured.deletedTopics)
            : tpList;
          return mergeTopicsSnapshotList(prev, nextList);
        });
        if (friendsSnap) setFriendsSnapshot(friendsSnap);
        if (groupsSnap) setGroupsSnapshot(groupsSnap);
        setLoadedHostId(subscribedHostId);
      })
      .catch(() => {
        if (activeSync && activeSync.token === token) activeSync = null;
      });
    void refreshAllHostsInbox();
  };

  return {
    ...stream.handlers(syncHostSnapshot),
    onTopicUpdated: (updated) => {
      if (!isCurrentHost()) return;
      stream.changed();
      if (activeSync) {
        activeSync.deletedTopics.delete(updated.id);
        const existingBuf = activeSync.updatedTopics.get(updated.id);
        if (!isTopicSnapshotStale(existingBuf, updated)) {
          activeSync.updatedTopics.set(updated.id, updated);
        }
      }
      setTopics((prev) => upsertActiveTopic(prev, updated));
      setPendingByHost((prev) => {
        const list = prev[subscribedHostId];
        if (!list || !list.some((e) => e.topicId === updated.id)) return prev;
        const nextMuted = Boolean(updated.muted);
        let changed = false;
        const nextList: MultiHostInboxEntry[] = [];
        for (const e of list) {
          if (e.topicId !== updated.id) {
            nextList.push(e);
            continue;
          }
          if (!e.approval && nextMuted) {
            changed = true;
            continue;
          }
          if (Boolean(e.topicMuted) !== nextMuted) {
            changed = true;
            nextList.push({ ...e, topicMuted: nextMuted });
          } else {
            nextList.push(e);
          }
        }
        return changed ? { ...prev, [subscribedHostId]: nextList } : prev;
      });
    },
    onTopicDeleted: ({ topicId }) => {
      if (!isCurrentHost()) return;
      stream.changed();
      if (activeSync) {
        activeSync.updatedTopics.delete(topicId);
        activeSync.deletedTopics.add(topicId);
      }
      setTopics((prev) => prev.filter((t) => t.id !== topicId));
    },
    onApprovalUpdated: () => {
      if (!isCurrentHost()) return;
      stream.changed();
      void refreshAllHostsInbox();
    },
    onProjectsChanged: ({ projects: next, deletedProjectId }) => {
      if (!isCurrentHost()) return;
      stream.changed();
      if (Array.isArray(next)) {
        if (activeSync) activeSync.projects = next;
        setProjects(next);
      }
      if (deletedProjectId) {
        void api
          .listTopics()
          .then((list) => {
            if (isCurrentHost()) setTopics((prev) => mergeTopicsSnapshotList(prev, list));
          })
          .catch(() => {});
      }
    },
    onAgentsChanged: ({ agents: next }) => {
      if (!isCurrentHost()) return;
      stream.changed();
      if (next) {
        if (activeSync) activeSync.agents = next;
        setAgents(next);
      }
      void api
        .listHarnesses(false)
        .then((res) => {
          if (!isCurrentHost()) return;
          stream.changed();
          if (res && res.length > 0) {
            syncDetectedHarnesses(res);
            setHarnesses(res);
          }
        })
        .catch(() => {});
    },
    onUIStyleChanged: (styleSnap) => {
      if (!isCurrentHost()) return;
      stream.changed();
      if (activeSync) activeSync.styleSnap = styleSnap;
      applyHostStyleSnapshot(styleSnap, subscribedHostId);
    },
    onPluginsUpdated: ({ presets }) => {
      if (!isCurrentHost()) return;
      stream.changed();
      if (presets && presets.length > 0) setCatPresets(presets);
    },
    onFriendsUpdated: (nextSnap) => {
      if (!isCurrentHost()) return;
      stream.changed();
      setFriendsSnapshot(nextSnap);
    },
    onGroupsUpdated: (nextSnap) => {
      if (!isCurrentHost()) return;
      stream.changed();
      setGroupsSnapshot(nextSnap);
    },
    onGroupWorking: (ev) => {
      if (!isCurrentHost()) return;
      stream.changed();
      setGroupsSnapshot((prev) => applyGroupWorkingUpdate(prev, ev));
    },
    onDevicesUpdated: () => {
      if (!isCurrentHost()) return;
      void relayClient.refreshRemoteOwnedNodes(subscribedHostId);
    },
  };
}

function useMobileHostGlobalEvents(params: MobileHostGlobalEventsParams) {
  const streamRef = useRef<MobileStartupStream | null>(null);
  const {
    subscribedHostId, sessionReady, activeHostIdRef, setTopics, setProjects,
    setAgents, setHarnesses, setCatPresets, setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId,
    setPendingByHost, applyHostStyleSnapshot, refreshAllHostsInbox,
  } = params;
  useEffect(() => {
    if (!subscribedHostId || !sessionReady) return;
    const stream = new MobileStartupStream(subscribedHostId);
    streamRef.current = stream;
    const isCurrentHost = () => streamRef.current === stream && activeHostIdRef.current === subscribedHostId;
    const unsubscribe = subscribeGlobalEvents(
      buildMobileHostGlobalHandlers(
        {
          subscribedHostId, activeHostIdRef, setTopics, setProjects, setAgents,
          setHarnesses, setCatPresets, setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId,
          setPendingByHost, applyHostStyleSnapshot, refreshAllHostsInbox,
        },
        isCurrentHost, stream,
      ),
    );
    return () => {
      streamRef.current = null;
      stream.setReady(false);
      unsubscribe();
    };
  }, [
    subscribedHostId, sessionReady, activeHostIdRef, setTopics, setProjects,
    setAgents, setHarnesses, setCatPresets, setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId,
    setPendingByHost, applyHostStyleSnapshot, refreshAllHostsInbox,
  ]);
  return streamRef;
}

interface UseActiveHostLoaderOptions {
  streamRef: React.RefObject<MobileStartupStream | null>;
  activeHostId: string;
  activeHostName: string;
  activeHostOnline: boolean;
  activeHostStatusKnown: boolean;
  activeHostSessionReady: boolean;
  activeHostIdRef: React.MutableRefObject<string>;
  hostLoadSeqRef: React.MutableRefObject<number>;
  onSelectDefaultTopicRef: React.MutableRefObject<(topics: Topic[]) => void>;
  onResetEmptyHostRef: React.MutableRefObject<() => void>;
  applyHostStyleSnapshot: (styleSnap: UIStyleSnapshot, hostId: string) => void;
  setAgents: React.Dispatch<React.SetStateAction<Agent[]>>;
  setHarnesses: React.Dispatch<React.SetStateAction<DetectedHarness[]>>;
  setProjects: React.Dispatch<React.SetStateAction<Project[]>>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setFriendsSnapshot: React.Dispatch<React.SetStateAction<FriendsSnapshot | null>>;
  setGroupsSnapshot: React.Dispatch<React.SetStateAction<CatGroupSnapshot | null>>;
  setLoadedHostId: React.Dispatch<React.SetStateAction<string>>;
  setHostLoadError: React.Dispatch<React.SetStateAction<string>>;
  setHandledApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
  setPendingByHost: React.Dispatch<React.SetStateAction<Record<string, MultiHostInboxEntry[]>>>;
}

async function fetchActiveHostDataBundle(isStale: () => boolean) {
  return Promise.all([
    loadMobileHostAppearance(api, isStale),
    api.listHarnesses(false).catch(() => null),
    api.listProjects().then((r) => r.projects).catch(() => null),
    api.listTopics(),
    api.getFriends().catch(() => null),
    api.getGroups().catch(() => null),
  ]);
}

function useActiveHostLoader({
  streamRef,
  activeHostId,
  activeHostName,
  activeHostOnline,
  activeHostStatusKnown,
  activeHostSessionReady,
  activeHostIdRef,
  hostLoadSeqRef,
  onSelectDefaultTopicRef,
  onResetEmptyHostRef,
  applyHostStyleSnapshot,
  setAgents,
  setHarnesses,
  setProjects,
  setTopics,
  setFriendsSnapshot,
  setGroupsSnapshot,
  setLoadedHostId,
  setHostLoadError,
  setHandledApprovals,
  setPendingByHost,
}: UseActiveHostLoaderOptions) {
  const loadActiveHostData = useCallback(async () => {
    const reqHostId = activeHostId;
    const reqSeq = ++hostLoadSeqRef.current;
    const isStale = () =>
      reqSeq !== hostLoadSeqRef.current || activeHostIdRef.current !== reqHostId;

    if (!reqHostId) {
      setAgents([]);
      setHarnesses([]);
      setProjects([]);
      setTopics([]);
      setFriendsSnapshot(null);
      setGroupsSnapshot(null);
      setLoadedHostId("");
      onResetEmptyHostRef.current();
      return;
    }
    if (activeHostStatusKnown && !activeHostOnline) return;
    setHostLoadError("");
    try {
      await relayClient.ensureSession(reqHostId);
      void relayClient.refreshRemoteOwnedNodes(reqHostId);
      // A render that started the handshake still owns its errors. Leave the
      // snapshot to the ready render, after it has installed the subscription.
      if (!activeHostSessionReady || isStale()) return;
      const stream = streamRef.current;
      const revision = stream?.hostId === reqHostId && relayClient.getSnapshot().hosts.length === 1
        ? await stream.beforeRead() : null;
      if (isStale()) return;
      // Resync refreshes all inboxes separately. Only the initial load needs
      // an inbox alongside this host's snapshot.
      const [snapshot, inboxSnap] = await Promise.all([
        fetchActiveHostDataBundle(isStale),
        api.getInbox().catch(() => null),
      ]);
      const [{ styleSnap, agents }, harnessRes, projList, tpList, friendsSnap, groupsSnap] = snapshot;
      if (isStale()) return;
      if (styleSnap) applyHostStyleSnapshot(styleSnap, reqHostId);
      if (!styleSnap?.agents && agents) setAgents(agents);
      if (harnessRes && harnessRes.length > 0) {
        syncDetectedHarnesses(harnessRes);
        setHarnesses(harnessRes);
      }
      setProjects(projList ?? []);
      setTopics((prev) => mergeTopicsSnapshotList(prev, tpList));
      setFriendsSnapshot(friendsSnap);
      setGroupsSnapshot(groupsSnap);
      setLoadedHostId(reqHostId);
      if (inboxSnap) {
        setHandledApprovals(inboxSnap.handledApprovals ?? []);
        const entries = buildInboxPendingEntries(inboxSnap.pendingApprovals ?? [], tpList);
        const displayName =
          relayClient.getSnapshot().hosts.find((h) => h.deviceId === reqHostId)?.deviceName ??
          activeHostName;
        setPendingByHost((prev) => ({
          ...prev,
          [reqHostId]: entries.map((e) => ({ ...e, hostId: reqHostId, hostName: displayName })),
        }));
      }
      onSelectDefaultTopicRef.current(tpList);
      // Retry incomplete reads, except for groups. The relay doesn't expose
      // /groups on all hosts, so its absence must not force another full load.
      const complete = styleSnap && harnessRes && projList && inboxSnap;
      if (!complete || !stream?.coversRead(revision, streamRef.current, relayClient.getSnapshot().hosts.length)) {
        reconnectGlobalEvents();
      }
    } catch (e) {
      if (isStale()) return;
      setHostLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [
    activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, activeHostSessionReady,
    streamRef, activeHostIdRef, hostLoadSeqRef, onSelectDefaultTopicRef, onResetEmptyHostRef,
    applyHostStyleSnapshot, setAgents, setHarnesses, setProjects, setTopics,
    setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId, setHostLoadError, setHandledApprovals, setPendingByHost,
  ]);

  useEffect(() => {
    if (!activeHostId || (activeHostStatusKnown && !activeHostOnline)) return;
    void loadActiveHostData();
  }, [activeHostId, activeHostOnline, activeHostStatusKnown, loadActiveHostData]);

  return loadActiveHostData;
}

function useMobileHostAppearance(
  activeHostId: string,
  hostLoadSeqRef: React.MutableRefObject<number>,
  setAgents: React.Dispatch<React.SetStateAction<Agent[]>>,
) {
  const [uiStyle, setUiStyle] = useState<UIStyle>(() => readCachedUIStyle());
  const [localePref, setLocalePref] = useState<LocalePref>("zh-CN");
  const [resolvedLocale, setResolvedLocale] = useState<Locale>(() => detectBrowserLocale());
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(() =>
    localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, detectBrowserLocale()),
  );
  const [userProfile, setUserProfile] = useState<UserProfile>(DEFAULT_USER_PROFILE);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());
  const viewportStyle = useMobileAppearanceSync(uiStyle, themeChoice);

  const applyHostStyleSnapshot = useCallback(
    (styleSnap: UIStyleSnapshot, hostId: string) => {
      if (styleSnap.style) setUiStyle(styleSnap.style);
      const nextPref = normalizeLocalePref(styleSnap.locale);
      const nextResolved = normalizeResolvedLocale(styleSnap.resolvedLocale, detectBrowserLocale());
      setLocalePref(nextPref);
      setResolvedLocale(nextResolved);
      if (hostId) writeCachedLocale(nextPref, nextResolved, hostId);
      if (styleSnap.presets?.length) setCatPresets(styleSnap.presets);
      if (styleSnap.userProfile) setUserProfile(styleSnap.userProfile);
      if (styleSnap.agents) setAgents(styleSnap.agents);
    },
    [setAgents],
  );

  useEffect(() => {
    syncDocumentLang(resolvedLocale);
  }, [resolvedLocale]);

  useEffect(() => {
    hostLoadSeqRef.current += 1;
    if (!activeHostId) {
      const browserLoc = detectBrowserLocale();
      setLocalePref("zh-CN");
      setResolvedLocale(browserLoc);
      setCatPresets(localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, browserLoc));
      return;
    }
    const cached = readCachedLocale(activeHostId);
    setLocalePref(cached.locale);
    setResolvedLocale(cached.resolvedLocale);
    setCatPresets(localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, cached.resolvedLocale));
  }, [activeHostId, hostLoadSeqRef]);

  const handleUpdateUserProfile = useCallback(
    async (patch: { name?: string; avatar?: string }) => {
      const updated = await api.updateUserProfile(patch);
      setUserProfile(updated);
      return updated;
    },
    [],
  );

  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localePref, resolvedLocale),
    [localePref, resolvedLocale],
  );
  const styleCtxVal = useMemo(
    () => ({
      uiStyle,
      presets: catPresets,
      userProfile,
      updateUserProfile: handleUpdateUserProfile,
    }),
    [uiStyle, catPresets, userProfile, handleUpdateUserProfile],
  );

  return {
    themeChoice, setThemeChoice, viewportStyle, resolvedLocale,
    i18nCtxValue, styleCtxVal, setCatPresets, applyHostStyleSnapshot,
  };
}

export function useMobileHostSync({
  onSelectDefaultTopic,
  onResetEmptyHost,
}: UseMobileHostSyncOptions) {
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  const [agents, setAgents] = useState<Agent[]>([]);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [friendsSnapshot, setFriendsSnapshot] = useState<FriendsSnapshot | null>(null);
  const [groupsSnapshot, setGroupsSnapshot] = useState<CatGroupSnapshot | null>(null);
  const [loadedHostId, setLoadedHostId] = useState("");
  const [hostLoadError, setHostLoadError] = useState("");
  const [pendingByHost, setPendingByHost] = useState<Record<string, MultiHostInboxEntry[]>>({});
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);

  const onSelectDefaultTopicRef = useRef(onSelectDefaultTopic);
  onSelectDefaultTopicRef.current = onSelectDefaultTopic;
  const onResetEmptyHostRef = useRef(onResetEmptyHost);
  onResetEmptyHostRef.current = onResetEmptyHost;

  const activeHost: RelayHostState | undefined = useMemo(
    () => snap.hosts.find((h) => h.deviceId === snap.activeHostId) ?? snap.hosts[0],
    [snap.hosts, snap.activeHostId],
  );
  const activeHostId = activeHost?.deviceId ?? "";
  const activeHostName = activeHost?.deviceName ?? "";
  const activeHostOnline = Boolean(activeHost?.online);
  const activeHostStatusKnown = Boolean(activeHost?.statusKnown);
  const activeHostSessionReady = Boolean(activeHost?.sessionReady);

  const activeHostIdRef = useRef(activeHostId);
  activeHostIdRef.current = activeHostId;
  const hostLoadSeqRef = useRef(0);

  const prevHostIdRef = useRef(activeHostId);
  useEffect(() => {
    if (prevHostIdRef.current === activeHostId) return;
    prevHostIdRef.current = activeHostId;
    setLoadedHostId("");
    setAgents([]);
    setHarnesses([]);
    setProjects([]);
    setTopics([]);
    setFriendsSnapshot(null);
    setGroupsSnapshot(null);
    setHandledApprovals([]);
    setHostLoadError("");
  }, [activeHostId]);

  const appearance = useMobileHostAppearance(activeHostId, hostLoadSeqRef, setAgents);

  const refreshAllHostsInbox = useCallback(async () => {
    const { nextMap, activeHandled } = await fetchAllOnlineHostsInbox();
    if (activeHandled) setHandledApprovals(activeHandled);
    setPendingByHost(nextMap);
  }, []);

  const streamRef = useMobileHostGlobalEvents({
    subscribedHostId: activeHostId, sessionReady: activeHostSessionReady, activeHostIdRef,
    setTopics, setProjects, setAgents, setHarnesses, setCatPresets: appearance.setCatPresets,
    setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId, setPendingByHost, applyHostStyleSnapshot: appearance.applyHostStyleSnapshot, refreshAllHostsInbox,
  });

  const loadActiveHostData = useActiveHostLoader({
    activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, activeHostSessionReady,
    streamRef, activeHostIdRef, hostLoadSeqRef, onSelectDefaultTopicRef, onResetEmptyHostRef,
    applyHostStyleSnapshot: appearance.applyHostStyleSnapshot, setAgents, setHarnesses,
    setProjects, setTopics, setFriendsSnapshot, setGroupsSnapshot, setLoadedHostId, setHostLoadError, setHandledApprovals, setPendingByHost,
  });

  const hostDataLoading = Boolean(
    activeHost && !(activeHostStatusKnown && !activeHostOnline) && !hostLoadError && loadedHostId !== activeHostId,
  );
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const totalPendingCount = useMemo(
    () => Object.values(pendingByHost).reduce((acc, arr) => acc + arr.length, 0),
    [pendingByHost],
  );

  return {
    snap, activeHost, activeHostId, activeHostSessionReady, hostDataLoading,
    themeChoice: appearance.themeChoice, setThemeChoice: appearance.setThemeChoice,
    viewportStyle: appearance.viewportStyle, resolvedLocale: appearance.resolvedLocale,
    i18nCtxValue: appearance.i18nCtxValue, styleCtxVal: appearance.styleCtxVal,
    agents, setAgents, readyAgents, agentById, harnesses, projects, topics, setTopics,
    friendsSnapshot, setFriendsSnapshot, groupsSnapshot, setGroupsSnapshot,
    hostLoadError, pendingByHost, handledApprovals, totalPendingCount,
    refreshAllHostsInbox, loadActiveHostData,
  };
}
