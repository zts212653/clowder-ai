import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  LOCAL_HOST_ID,
  fetchLocalHostInboxEntries,
  fetchRemoteHostInboxEntries,
  pickNextDesktopHostId,
  requestOpenLocalDevicesSettings,
  setPendingHostJump,
  type CrossHostInboxEntry,
  type LocalHostIdentity,
} from "../lib/desktopHostSync";
import { tr } from "../lib/i18n";
import { relayClient, type RelayHostState } from "../lib/relayClient";
import { subscribeGlobalEvents } from "../lib/api/sse";
import { toast } from "../lib/toast";

const REMOTE_INBOX_POLL_MS = 25_000;

export interface DesktopMultiHostState {
  activeHostId: string;
  activeHostName: string;
  isRemoteHost: boolean;
  isFullControl: boolean;
  isRestrictedRemote: boolean;
  localHost: LocalHostIdentity;
  hosts: RelayHostState[];
  otherHostsInbox: Record<string, CrossHostInboxEntry[]>;
  refreshOtherHostsInbox: () => Promise<void>;
  switchHost: (hostId: string) => void;
  openLocalDevicesSettings: (openLocalTab: () => void) => void;
  jumpToHostEntry: (entry: CrossHostInboxEntry) => void;
}

export function useDesktopMultiHost(): DesktopMultiHostState {
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );
  const [localHost, setLocalHost] = useState<LocalHostIdentity>({
    deviceId: "",
    deviceName: tr("本机", "This computer"),
    remoteDisabled: false,
  });
  const [otherHostsInbox, setOtherHostsInbox] = useState<Record<string, CrossHostInboxEntry[]>>({});
  const refreshSeqRef = useRef(0);

  const activeHostId = snap.activeHostId;
  const isRemoteHost = !snap.relayShell && activeHostId !== "";
  const activeHost = activeHostId ? snap.hosts.find((h) => h.deviceId === activeHostId) : undefined;
  const isFullControl = !isRemoteHost || Boolean(activeHost?.fullControl);
  const isRestrictedRemote = isRemoteHost && !isFullControl;

  useEffect(() => {
    let alive = true;
    const syncLocal = () => {
      void relayClient.refreshOwnedNodes().then((snap) => {
        if (alive && snap) setLocalHost({
          deviceId: snap.localDeviceId,
          deviceName: snap.localDeviceName || tr("本机", "This computer"),
          remoteDisabled: Boolean(snap.remoteDisabled),
        });
      });
    };
    if (relayClient.isRelayShell()) return;
    syncLocal();
    const unsubscribe = subscribeGlobalEvents({ onDevicesUpdated: syncLocal, onReconnect: syncLocal });
    window.addEventListener("focus", syncLocal);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener("focus", syncLocal);
    };
  }, []);

  const activeHostName = useMemo(() => {
    if (!activeHostId) return localHost.deviceName;
    const found = snap.hosts.find((h) => h.deviceId === activeHostId);
    return found?.deviceName || activeHostId;
  }, [activeHostId, localHost.deviceName, snap.hosts]);

  const onlineHostKey = useMemo(
    () =>
      snap.hosts
        .filter((h) => h.online)
        .map((h) => h.deviceId)
        .sort()
        .join(","),
    [snap.hosts],
  );

  const refreshOtherHostsInbox = useCallback(async () => {
    if (snap.relayShell) return;
    const seq = ++refreshSeqRef.current;
    const tasks: Array<Promise<[string, CrossHostInboxEntry[]]>> = [];

    if (activeHostId !== LOCAL_HOST_ID) {
      tasks.push(
        fetchLocalHostInboxEntries(localHost.deviceName).then((list) => [LOCAL_HOST_ID, list]),
      );
    }

    for (const h of snap.hosts) {
      if (!h.online || h.deviceId === activeHostId) continue;
      tasks.push(fetchRemoteHostInboxEntries(h).then((list) => [h.deviceId, list]));
    }

    if (tasks.length === 0) {
      setOtherHostsInbox({});
      return;
    }

    const pairs = await Promise.all(tasks);
    if (seq !== refreshSeqRef.current) return;
    const next: Record<string, CrossHostInboxEntry[]> = {};
    for (const [id, list] of pairs) {
      next[id] = list;
    }
    setOtherHostsInbox(next);
  }, [activeHostId, localHost.deviceName, snap.hosts, snap.relayShell]);

  useEffect(() => {
    if (snap.relayShell) return;
    if (snap.hosts.length === 0 && !isRemoteHost) {
      setOtherHostsInbox({});
      return;
    }
    void refreshOtherHostsInbox();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (isRemoteHost) void relayClient.refreshOwnedNodes();
      void refreshOtherHostsInbox();
    }, REMOTE_INBOX_POLL_MS);
    const onFocus = () => void refreshOtherHostsInbox();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [onlineHostKey, activeHostId, isRemoteHost, snap.hosts.length, snap.relayShell, refreshOtherHostsInbox]);

  const switchHost = useCallback(
    (nextHostId: string) => {
      if (nextHostId === activeHostId) return;
      if (nextHostId) {
        const target = snap.hosts.find((h) => h.deviceId === nextHostId);
        if (!target) return;
        if (target.statusKnown && !target.online) {
          toast.info(tr(`${target.deviceName} 当前离线`, `${target.deviceName} is currently offline`));
          return;
        }
        relayClient.setActiveHost(nextHostId);
        toast.info(tr(`已切换至 ${target.deviceName}`, `Switched to ${target.deviceName}`));
      } else {
        relayClient.setActiveHost(LOCAL_HOST_ID);
        toast.info(tr(`已切回 ${localHost.deviceName}`, `Switched back to ${localHost.deviceName}`));
      }
    },
    [activeHostId, localHost.deviceName, snap.hosts],
  );

  // Global Cmd/Ctrl + Shift + D shortcut to cycle local <-> online paired hosts.
  useEffect(() => {
    if (snap.relayShell) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "d") return;
      const next = pickNextDesktopHostId(activeHostId, snap.hosts);
      if (next === null) return;
      e.preventDefault();
      switchHost(next);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeHostId, snap.hosts, snap.relayShell, switchHost]);

  const openLocalDevicesSettings = useCallback(
    (openLocalTab: () => void) => {
      if (!isRemoteHost) {
        openLocalTab();
        return;
      }
      requestOpenLocalDevicesSettings();
      relayClient.setActiveHost(LOCAL_HOST_ID);
    },
    [isRemoteHost],
  );

  const jumpToHostEntry = useCallback(
    (entry: CrossHostInboxEntry) => {
      if (entry.hostId === activeHostId) return;
      setPendingHostJump({
        hostId: entry.hostId,
        topicId: entry.topicId,
        focusMessageId: entry.focusMessageId,
        approvalKey: entry.key,
      });
      relayClient.setActiveHost(entry.hostId);
    },
    [activeHostId],
  );

  return {
    activeHostId,
    activeHostName,
    isRemoteHost,
    isFullControl,
    isRestrictedRemote,
    localHost,
    hosts: snap.hosts,
    otherHostsInbox,
    refreshOtherHostsInbox,
    switchHost,
    openLocalDevicesSettings,
    jumpToHostEntry,
  };
}
