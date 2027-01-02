import type React from "react";
import {
  api,
  subscribeGlobalEvents,
  type Agent,
  type Approval,
  type CatCafePreset,
  type CatGroupSnapshot,
  type DetectedHarness,
  type FriendsSnapshot,
  type InboxSnapshot,
  type Project,
  type Topic,
  type UIStyleSnapshot,
} from "../../lib/api";
import { resolveInboxAttentionTopics } from "../../lib/desktopHostSync";
import { buildInboxPendingEntries } from "../../lib/inbox";
import { applyGroupWorkingUpdate } from "../../lib/mobileFriends";
import { loadMobileHostAppearance } from "../../lib/mobileHostAppearance";
import type { MobileStartupStream } from "../../lib/mobileStartupStream";
import { reconcileHostTopicsSnapshot } from "../../lib/mobileSyncReconcile";
import { relayClient } from "../../lib/relayClient";
import {
  isTopicSnapshotStale,
  mergeTopicsSnapshotList,
  upsertActiveTopic,
} from "../../lib/topicFilter";
import { syncDetectedHarnesses } from "../../ui/AgentAvatar";
import type { MultiHostInboxEntry } from "./mobileTypes";

export interface HostDataState {
  agents: Agent[];
  harnesses: DetectedHarness[];
  projects: Project[];
  topics: Topic[];
  friendsSnapshot: FriendsSnapshot | null;
  groupsSnapshot: CatGroupSnapshot | null;
  loadedHostId: string;
  hostLoadError: string;
}

export const EMPTY_HOST_DATA: HostDataState = {
  agents: [],
  harnesses: [],
  projects: [],
  topics: [],
  friendsSnapshot: null,
  groupsSnapshot: null,
  loadedHostId: "",
  hostLoadError: "",
};

export interface ActiveHostGlobalSync {
  token: number;
  updatedTopics: Map<string, Topic>;
  deletedTopics: Set<string>;
  projects?: Project[];
  agents?: Agent[];
  styleSnap?: UIStyleSnapshot;
}

export type ActiveHostDataBundle = Awaited<ReturnType<typeof fetchActiveHostDataBundle>>;

export async function fetchActiveHostDataBundle(isStale: () => boolean) {
  return Promise.all([
    loadMobileHostAppearance(api, isStale),
    api.listHarnesses(false).catch(() => null),
    api.listProjects().then((r) => r.projects).catch(() => null),
    api.listTopics(),
    api.getFriends().catch(() => null),
    api.getGroups().catch(() => null),
  ]);
}

export function applyHostDataBundle(
  prev: HostDataState,
  bundle: ActiveHostDataBundle,
  hostId: string,
  opts?: { captured?: ActiveHostGlobalSync | null; preserveNullSnapshots?: boolean },
): HostDataState {
  const [{ styleSnap, agents }, harnessRes, projList, tpList, friendsSnap, groupsSnap] = bundle;
  const captured = opts?.captured ?? null;
  const finalStyle = captured?.styleSnap ?? styleSnap;
  const nextAgents = captured?.agents ?? finalStyle?.agents ?? agents ?? prev.agents;
  const nextHarnesses = harnessRes && harnessRes.length > 0 ? harnessRes : prev.harnesses;
  const nextTopicList = captured
    ? reconcileHostTopicsSnapshot(tpList, captured.updatedTopics, captured.deletedTopics)
    : tpList;
  const preserveNull = Boolean(opts?.preserveNullSnapshots);
  return {
    ...prev,
    agents: nextAgents,
    harnesses: nextHarnesses,
    projects: captured?.projects ?? projList ?? [],
    topics: mergeTopicsSnapshotList(prev.topics, nextTopicList),
    friendsSnapshot: friendsSnap ?? (preserveNull ? prev.friendsSnapshot : null),
    groupsSnapshot: groupsSnap ?? (preserveNull ? prev.groupsSnapshot : null),
    loadedHostId: hostId,
  };
}

export async function fetchAllOnlineHostsInbox(): Promise<{
  nextMap: Record<string, MultiHostInboxEntry[]>;
  activeHandled: Approval[] | null;
}> {
  const onlineHosts = relayClient.getSnapshot().hosts.filter((h) => h.online);
  const activeHostId = relayClient.getActiveHostId();
  const nextMap: Record<string, MultiHostInboxEntry[]> = {};
  let activeHandled: Approval[] | null = null;
  await Promise.all(
    onlineHosts.map(async (host) => {
      try {
        const isActive = host.deviceId === activeHostId;
        const inboxPath = isActive ? "/api/v1/inbox" : "/api/v1/inbox?pendingOnly=1";
        const res = await relayClient.request(inboxPath, { method: "GET" }, host.deviceId);
        if (!res.ok) return;
        const inbox = res.json<InboxSnapshot>();
        const hostTopics = await resolveInboxAttentionTopics(inbox, async () => {
          const topicsRes = await relayClient.request("/api/v1/topics", { method: "GET" }, host.deviceId);
          return topicsRes.ok ? (topicsRes.json<{ topics: Topic[] }>().topics ?? []) : [];
        });
        const entries = buildInboxPendingEntries(inbox.pendingApprovals ?? [], hostTopics);
        nextMap[host.deviceId] = entries.map((e) => ({
          ...e,
          hostId: host.deviceId,
          hostName: host.deviceName,
        }));
        if (isActive) {
          activeHandled = inbox.handledApprovals ?? [];
        }
      } catch {
        // ignore offline/transient host errors
      }
    }),
  );
  return { nextMap, activeHandled };
}

function reconcilePendingHostTopicMute(
  prev: Record<string, MultiHostInboxEntry[]>,
  hostId: string,
  updated: Topic,
): Record<string, MultiHostInboxEntry[]> {
  const list = prev[hostId];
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
  return changed ? { ...prev, [hostId]: nextList } : prev;
}

export interface MobileHostGlobalHandlerDeps {
  subscribedHostId: string;
  setHostData: React.Dispatch<React.SetStateAction<HostDataState>>;
  setCatPresets: (presets: CatCafePreset[]) => void;
  setPendingByHost: React.Dispatch<React.SetStateAction<Record<string, MultiHostInboxEntry[]>>>;
  applyHostStyleSnapshot: (styleSnap: UIStyleSnapshot, hostId: string) => void;
  refreshAllHostsInbox: () => Promise<void>;
}

export function buildMobileHostGlobalHandlers(
  deps: MobileHostGlobalHandlerDeps,
  isCurrentHost: () => boolean,
  stream: MobileStartupStream,
): Parameters<typeof subscribeGlobalEvents>[0] {
  const {
    subscribedHostId,
    setHostData,
    setCatPresets,
    setPendingByHost,
    applyHostStyleSnapshot,
    refreshAllHostsInbox,
  } = deps;
  let hostSyncToken = 0;
  let activeSync: ActiveHostGlobalSync | null = null;

  const onEvent = <T extends unknown[]>(fn: (...args: T) => void) => (...args: T) => {
    if (!isCurrentHost()) return;
    stream.changed();
    fn(...args);
  };

  const syncHostSnapshot = () => {
    if (!isCurrentHost()) return;
    const token = ++hostSyncToken;
    activeSync = { token, updatedTopics: new Map(), deletedTopics: new Set() };
    const isStale = () => !isCurrentHost() || hostSyncToken !== token;
    void fetchActiveHostDataBundle(isStale)
      .then((bundle) => {
        if (isStale()) return;
        const captured = activeSync?.token === token ? activeSync : null;
        if (captured) activeSync = null;
        const finalStyle = captured?.styleSnap ?? bundle[0].styleSnap;
        if (finalStyle) applyHostStyleSnapshot(finalStyle, subscribedHostId);
        if (bundle[1] && bundle[1].length > 0) syncDetectedHarnesses(bundle[1]);
        setHostData((prev) =>
          applyHostDataBundle(prev, bundle, subscribedHostId, { captured, preserveNullSnapshots: true }),
        );
      })
      .catch(() => {
        if (activeSync?.token === token) activeSync = null;
      });
    void refreshAllHostsInbox();
  };

  return {
    ...stream.handlers(syncHostSnapshot),
    onTopicUpdated: onEvent((updated) => {
      if (activeSync) {
        activeSync.deletedTopics.delete(updated.id);
        if (!isTopicSnapshotStale(activeSync.updatedTopics.get(updated.id), updated)) {
          activeSync.updatedTopics.set(updated.id, updated);
        }
      }
      setHostData((prev) => ({ ...prev, topics: upsertActiveTopic(prev.topics, updated) }));
      setPendingByHost((prev) => reconcilePendingHostTopicMute(prev, subscribedHostId, updated));
    }),
    onTopicDeleted: onEvent(({ topicId }) => {
      if (activeSync) {
        activeSync.updatedTopics.delete(topicId);
        activeSync.deletedTopics.add(topicId);
      }
      setHostData((prev) => ({ ...prev, topics: prev.topics.filter((t) => t.id !== topicId) }));
    }),
    onApprovalUpdated: onEvent(() => void refreshAllHostsInbox()),
    onProjectsChanged: onEvent(({ projects: next, deletedProjectId }) => {
      if (Array.isArray(next)) {
        if (activeSync) activeSync.projects = next;
        setHostData((prev) => ({ ...prev, projects: next }));
      }
      if (deletedProjectId) {
        void api
          .listTopics()
          .then((list) => {
            if (isCurrentHost()) {
              setHostData((prev) => ({ ...prev, topics: mergeTopicsSnapshotList(prev.topics, list) }));
            }
          })
          .catch(() => {});
      }
    }),
    onAgentsChanged: onEvent(({ agents: next }) => {
      if (next) {
        if (activeSync) activeSync.agents = next;
        setHostData((prev) => ({ ...prev, agents: next }));
      }
      void api
        .listHarnesses(false)
        .then((res) => {
          if (!isCurrentHost()) return;
          stream.changed();
          if (res && res.length > 0) {
            syncDetectedHarnesses(res);
            setHostData((prev) => ({ ...prev, harnesses: res }));
          }
        })
        .catch(() => {});
    }),
    onUIStyleChanged: onEvent((styleSnap) => {
      if (activeSync) activeSync.styleSnap = styleSnap;
      applyHostStyleSnapshot(styleSnap, subscribedHostId);
    }),
    onPluginsUpdated: onEvent(({ presets }) => {
      if (presets && presets.length > 0) setCatPresets(presets);
    }),
    onFriendsUpdated: onEvent((friendsSnapshot) => setHostData((prev) => ({ ...prev, friendsSnapshot }))),
    onGroupsUpdated: onEvent((groupsSnapshot) => setHostData((prev) => ({ ...prev, groupsSnapshot }))),
    onGroupWorking: onEvent((ev) =>
      setHostData((prev) => ({ ...prev, groupsSnapshot: applyGroupWorkingUpdate(prev.groupsSnapshot, ev) })),
    ),
    onDevicesUpdated: () => {
      if (isCurrentHost()) void relayClient.refreshRemoteOwnedNodes(subscribedHostId);
    },
  };
}
