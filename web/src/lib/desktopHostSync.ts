import type { Approval, InboxSnapshot, RelayStatusView, Topic } from "./api.ts";
import { buildInboxPendingEntries, type InboxPendingEntry } from "./inbox.ts";
import { relayClient, type RelayHostState } from "./relayClient.ts";
import { tr } from "./i18n.ts";

export const LOCAL_HOST_ID = "";

export interface CrossHostInboxEntry extends InboxPendingEntry {
  hostId: string; // "" for local host, deviceId for paired remote host
  hostName: string;
}

export interface PendingHostJump {
  hostId: string;
  topicId: string;
  focusMessageId?: string;
  approvalKey?: string;
}

export interface LocalHostIdentity {
  deviceId: string;
  deviceName: string;
  remoteDisabled: boolean;
}

let pendingHostJump: PendingHostJump | null = null;
let pendingOpenLocalDevicesSettings = false;

export function setPendingHostJump(jump: PendingHostJump | null): void {
  pendingHostJump = jump;
}

export function consumePendingHostJump(hostId: string): PendingHostJump | null {
  if (!pendingHostJump || pendingHostJump.hostId !== hostId) return null;
  const hit = pendingHostJump;
  pendingHostJump = null;
  return hit;
}

export function requestOpenLocalDevicesSettings(): void {
  pendingOpenLocalDevicesSettings = true;
}

export function consumeOpenLocalDevicesSettings(): boolean {
  if (!pendingOpenLocalDevicesSettings) return false;
  pendingOpenLocalDevicesSettings = false;
  return true;
}

/**
 * Fetches the local daemon's identity directly via native fetch so it remains
 * reachable even while the desktop shell is viewing a remote host.
 */
export async function fetchLocalHostIdentity(): Promise<LocalHostIdentity | null> {
  if (typeof fetch !== "function" || relayClient.isRelayShell()) return null;
  try {
    const res = await fetch("/api/v1/relay/status", { cache: "no-store" });
    if (!res.ok) return null;
    const st = (await res.json()) as RelayStatusView;
    const deviceName = st.deviceName?.trim() || tr("本机", "This computer");
    relayClient.setDesktopClientName(deviceName);
    return {
      deviceId: st.deviceId || "",
      deviceName,
      remoteDisabled: Boolean(st.remoteDisabled),
    };
  } catch {
    return null;
  }
}

/**
 * Fetches the local daemon's pending inbox entries directly via native fetch
 * (used when the desktop shell is currently viewing a remote host).
 */
export async function fetchLocalHostInboxEntries(
  localHostName: string,
): Promise<CrossHostInboxEntry[]> {
  if (typeof fetch !== "function" || relayClient.isRelayShell()) return [];
  try {
    const [inboxRes, topicsRes] = await Promise.all([
      fetch("/api/v1/inbox", { cache: "no-store" }),
      fetch("/api/v1/topics", { cache: "no-store" }),
    ]);
    if (!inboxRes.ok) return [];
    const inbox = (await inboxRes.json()) as InboxSnapshot;
    const topics = topicsRes.ok
      ? (((await topicsRes.json()) as { topics?: Topic[] }).topics ?? [])
      : [];
    return buildInboxPendingEntries(inbox.pendingApprovals ?? [], topics).map((e) => ({
      ...e,
      hostId: LOCAL_HOST_ID,
      hostName: localHostName,
    }));
  } catch {
    return [];
  }
}

/**
 * Fetches pending inbox entries for one online paired remote host over E2EE relay.
 */
export async function fetchRemoteHostInboxEntries(
  host: Pick<RelayHostState, "deviceId" | "deviceName">,
): Promise<CrossHostInboxEntry[]> {
  try {
    const [inboxRes, topicsRes] = await Promise.all([
      relayClient.request("/api/v1/inbox", { method: "GET", timeoutMs: 8000 }, host.deviceId),
      relayClient.request("/api/v1/topics", { method: "GET", timeoutMs: 8000 }, host.deviceId),
    ]);
    if (!inboxRes.ok) return [];
    const inbox = inboxRes.json<InboxSnapshot>();
    const topics = topicsRes.ok ? (topicsRes.json<{ topics?: Topic[] }>().topics ?? []) : [];
    return buildInboxPendingEntries(inbox.pendingApprovals ?? [], topics).map((e) => ({
      ...e,
      hostId: host.deviceId,
      hostName: host.deviceName || host.deviceId,
    }));
  } catch {
    return [];
  }
}

/** Dismisses a needs_reply attention ping on a specific host (local or paired remote). */
export async function dismissTopicAttentionOnHost(hostId: string, topicId: string): Promise<void> {
  const path = `/api/v1/topics/${encodeURIComponent(topicId)}/dismiss`;
  if (!hostId) {
    await fetch(path, { method: "POST" });
    return;
  }
  await relayClient.request(path, { method: "POST" }, hostId);
}

export interface MergedCrossHostInbox {
  entries: CrossHostInboxEntry[];
  countByHost: Record<string, number>;
  totalCount: number;
  otherHostsCount: number;
}

/**
 * Pure aggregator merging the currently active host's live pending entries with
 * background snapshots from all other hosts (local or paired remote).
 */
export function mergeCrossHostPendingEntries(params: {
  activeHostId: string;
  activeHostName: string;
  activePendingApprovals: Approval[];
  activeTopics: Topic[];
  otherHostsEntries: Record<string, CrossHostInboxEntry[]>;
  filterHostId?: string; // "all" | "" (local) | deviceId
}): MergedCrossHostInbox {
  const {
    activeHostId,
    activeHostName,
    activePendingApprovals,
    activeTopics,
    otherHostsEntries,
    filterHostId = "all",
  } = params;

  const activeEntries: CrossHostInboxEntry[] = buildInboxPendingEntries(
    activePendingApprovals,
    activeTopics,
  ).map((e) => ({
    ...e,
    hostId: activeHostId,
    hostName: activeHostName,
  }));

  const countByHost: Record<string, number> = {
    [activeHostId]: activeEntries.length,
  };
  let otherHostsCount = 0;
  const combined: CrossHostInboxEntry[] = [...activeEntries];

  for (const [hostId, list] of Object.entries(otherHostsEntries)) {
    if (hostId === activeHostId) continue;
    countByHost[hostId] = list.length;
    otherHostsCount += list.length;
    combined.push(...list);
  }

  combined.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));

  const filtered =
    filterHostId === "all" ? combined : combined.filter((e) => e.hostId === filterHostId);

  return {
    entries: filtered,
    countByHost,
    totalCount: combined.length,
    otherHostsCount,
  };
}

/**
 * Cycles desktop active host between local ("") and online paired hosts for Cmd/Ctrl+Shift+D.
 * Returns null if no online paired host exists to switch to.
 */
export function pickNextDesktopHostId(
  activeHostId: string,
  hosts: readonly Pick<RelayHostState, "deviceId" | "online">[],
): string | null {
  const onlineIds = hosts.filter((h) => h.online).map((h) => h.deviceId);
  if (onlineIds.length === 0) {
    return activeHostId ? LOCAL_HOST_ID : null;
  }
  const ring = [LOCAL_HOST_ID, ...onlineIds];
  const idx = ring.indexOf(activeHostId);
  if (idx < 0) return LOCAL_HOST_ID;
  return ring[(idx + 1) % ring.length];
}
