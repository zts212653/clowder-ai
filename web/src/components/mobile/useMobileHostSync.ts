import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  api,
  isAgentReady,
  reconnectGlobalEvents,
  subscribeGlobalEvents,
  type Approval,
  type Topic,
  type UIStyleSnapshot,
} from "../../lib/api";
import { buildInboxPendingEntries } from "../../lib/inbox";
import { MobileStartupStream } from "../../lib/mobileStartupStream";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { syncDetectedHarnesses } from "../../ui/AgentAvatar";
import {
  EMPTY_HOST_DATA,
  applyHostDataBundle,
  buildMobileHostGlobalHandlers,
  fetchActiveHostDataBundle,
  fetchAllOnlineHostsInbox,
  type HostDataState,
} from "./mobileHostEvents";
import type { MultiHostInboxEntry } from "./mobileTypes";
import { useMobileHostAppearance } from "./useMobileHostAppearance";

export interface UseMobileHostSyncOptions {
  onSelectDefaultTopic: (topics: Topic[]) => void;
  onResetEmptyHost: () => void;
}

function makeFieldSetter<K extends keyof HostDataState>(
  setHostData: React.Dispatch<React.SetStateAction<HostDataState>>,
  key: K,
): React.Dispatch<React.SetStateAction<HostDataState[K]>> {
  return (next) =>
    setHostData((prev) => {
      const val =
        typeof next === "function"
          ? (next as (cur: HostDataState[K]) => HostDataState[K])(prev[key])
          : next;
      return val === prev[key] ? prev : { ...prev, [key]: val };
    });
}

function useActiveHostLoader(opts: {
  activeHostId: string;
  activeHostName: string;
  activeHostOnline: boolean;
  activeHostStatusKnown: boolean;
  activeHostSessionReady: boolean;
  streamRef: React.RefObject<MobileStartupStream | null>;
  activeHostIdRef: React.MutableRefObject<string>;
  hostLoadSeqRef: React.MutableRefObject<number>;
  callbacksRef: React.MutableRefObject<UseMobileHostSyncOptions>;
  applyHostStyleSnapshot: (styleSnap: UIStyleSnapshot, hostId: string) => void;
  setHostData: React.Dispatch<React.SetStateAction<HostDataState>>;
  setHandledApprovals: React.Dispatch<React.SetStateAction<Approval[]>>;
  setPendingByHost: React.Dispatch<React.SetStateAction<Record<string, MultiHostInboxEntry[]>>>;
}) {
  const {
    activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, activeHostSessionReady,
    streamRef, activeHostIdRef, hostLoadSeqRef, callbacksRef,
    applyHostStyleSnapshot, setHostData, setHandledApprovals, setPendingByHost,
  } = opts;

  const loadActiveHostData = useCallback(async () => {
    const reqHostId = activeHostId;
    const reqSeq = ++hostLoadSeqRef.current;
    const isStale = () =>
      reqSeq !== hostLoadSeqRef.current || activeHostIdRef.current !== reqHostId;

    if (!reqHostId) {
      setHostData(EMPTY_HOST_DATA);
      callbacksRef.current.onResetEmptyHost();
      return;
    }
    if (activeHostStatusKnown && !activeHostOnline) return;
    setHostData((prev) => (prev.hostLoadError ? { ...prev, hostLoadError: "" } : prev));
    try {
      await relayClient.ensureSession(reqHostId);
      void relayClient.refreshRemoteOwnedNodes(reqHostId);
      // A render that started the handshake still owns its errors. Leave the
      // snapshot to the ready render, after it has installed the subscription.
      if (!activeHostSessionReady || isStale()) return;
      const stream = streamRef.current;
      const revision =
        stream?.hostId === reqHostId && relayClient.getSnapshot().hosts.length === 1
          ? await stream.beforeRead()
          : null;
      if (isStale()) return;
      // Resync refreshes all inboxes separately. Only the initial load needs
      // an inbox alongside this host's snapshot.
      const [bundle, inboxSnap] = await Promise.all([
        fetchActiveHostDataBundle(isStale),
        api.getInbox().catch(() => null),
      ]);
      if (isStale()) return;
      const [{ styleSnap }, harnessRes, projList, tpList] = bundle;
      if (styleSnap) applyHostStyleSnapshot(styleSnap, reqHostId);
      if (harnessRes && harnessRes.length > 0) syncDetectedHarnesses(harnessRes);
      setHostData((prev) => applyHostDataBundle(prev, bundle, reqHostId));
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
      callbacksRef.current.onSelectDefaultTopic(tpList);
      // Retry incomplete reads, except for groups. The relay doesn't expose
      // /groups on all hosts, so its absence must not force another full load.
      const complete = styleSnap && harnessRes && projList && inboxSnap;
      if (!complete || !stream?.coversRead(revision, streamRef.current, relayClient.getSnapshot().hosts.length)) {
        reconnectGlobalEvents();
      }
    } catch (e) {
      if (isStale()) return;
      const message = e instanceof Error ? e.message : String(e);
      setHostData((prev) => ({ ...prev, hostLoadError: message }));
    }
  }, [
    activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, activeHostSessionReady,
    streamRef, activeHostIdRef, hostLoadSeqRef, callbacksRef,
    applyHostStyleSnapshot, setHostData, setHandledApprovals, setPendingByHost,
  ]);

  useEffect(() => {
    if (!activeHostId || (activeHostStatusKnown && !activeHostOnline)) return;
    void loadActiveHostData();
  }, [activeHostId, activeHostOnline, activeHostStatusKnown, loadActiveHostData]);

  return loadActiveHostData;
}

export function useMobileHostSync({
  onSelectDefaultTopic,
  onResetEmptyHost,
}: UseMobileHostSyncOptions) {
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  const [hostData, setHostData] = useState<HostDataState>(EMPTY_HOST_DATA);
  const [pendingByHost, setPendingByHost] = useState<Record<string, MultiHostInboxEntry[]>>({});
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);

  const setters = useMemo(
    () => ({
      setAgents: makeFieldSetter(setHostData, "agents"),
      setTopics: makeFieldSetter(setHostData, "topics"),
      setFriendsSnapshot: makeFieldSetter(setHostData, "friendsSnapshot"),
      setGroupsSnapshot: makeFieldSetter(setHostData, "groupsSnapshot"),
    }),
    [],
  );

  const callbacksRef = useRef({ onSelectDefaultTopic, onResetEmptyHost });
  callbacksRef.current = { onSelectDefaultTopic, onResetEmptyHost };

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
  const streamRef = useRef<MobileStartupStream | null>(null);

  useEffect(() => {
    if (prevHostIdRef.current === activeHostId) return;
    prevHostIdRef.current = activeHostId;
    hostLoadSeqRef.current += 1;
    setHostData(EMPTY_HOST_DATA);
    setHandledApprovals([]);
  }, [activeHostId]);

  const appearance = useMobileHostAppearance(activeHostId, setters.setAgents);

  const refreshAllHostsInbox = useCallback(async () => {
    const { nextMap, activeHandled } = await fetchAllOnlineHostsInbox();
    if (activeHandled) setHandledApprovals(activeHandled);
    setPendingByHost(nextMap);
  }, []);

  useEffect(() => {
    if (!activeHostId || !activeHostSessionReady) return;
    const stream = new MobileStartupStream(activeHostId);
    streamRef.current = stream;
    const isCurrentHost = () => streamRef.current === stream && activeHostIdRef.current === activeHostId;
    const unsubscribe = subscribeGlobalEvents(
      buildMobileHostGlobalHandlers(
        {
          subscribedHostId: activeHostId,
          setHostData,
          setCatPresets: appearance.setCatPresets,
          setPendingByHost,
          applyHostStyleSnapshot: appearance.applyHostStyleSnapshot,
          refreshAllHostsInbox,
        },
        isCurrentHost,
        stream,
      ),
    );
    return () => {
      streamRef.current = null;
      stream.setReady(false);
      unsubscribe();
    };
  }, [
    activeHostId, activeHostSessionReady,
    appearance.setCatPresets, appearance.applyHostStyleSnapshot, refreshAllHostsInbox,
  ]);

  const loadActiveHostData = useActiveHostLoader({
    activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, activeHostSessionReady,
    streamRef, activeHostIdRef, hostLoadSeqRef, callbacksRef,
    applyHostStyleSnapshot: appearance.applyHostStyleSnapshot,
    setHostData, setHandledApprovals, setPendingByHost,
  });

  const { agents, harnesses, projects, topics, friendsSnapshot, groupsSnapshot, loadedHostId, hostLoadError } =
    hostData;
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
    agents, setAgents: setters.setAgents, readyAgents, agentById, harnesses, projects,
    topics, setTopics: setters.setTopics, friendsSnapshot, setFriendsSnapshot: setters.setFriendsSnapshot,
    groupsSnapshot, setGroupsSnapshot: setters.setGroupsSnapshot,
    hostLoadError, pendingByHost, handledApprovals, totalPendingCount,
    refreshAllHostsInbox, loadActiveHostData,
  };
}
