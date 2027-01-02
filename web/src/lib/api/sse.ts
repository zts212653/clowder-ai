import type { UpdateChannel, UpdateProgressEvent, UpdateStatus } from "../desktopBridge.ts";
import { relayClient } from "../relayClient.ts";
import type { FriendsSnapshot, RelayPairedClient, RelayStatusView } from "./friends.ts";
import type { SocialUpdatedEvent } from "./social.ts";
import type { CatGroupSnapshot, GroupWorkingEvent } from "./groups.ts";
import type {
  CLIUpdateSnapshot,
  CompanionSnapshot,
  PluginInfo,
  StorageSnapshot,
} from "./system.ts";
import type {
  Agent,
  Approval,
  AuthRequiredEvent,
  CatCafePreset,
  ElevateSessionEvent,
  GroupResult,
  Message,
  Project,
  SuggestTask,
  ToolEvent,
  Topic,
  TopicQueueSnapshot,
  UIStyleSnapshot,
  Usage,
  UserProfile,
} from "./topics.ts";
import type { UsageQuotasResponse } from "./usage.ts";
import type { Work, WorkCardRef } from "./works.ts";
import type { TreeListing } from "./workspace.ts";

export interface TopicSSEHandlers {
  onReady?: () => void;
  onMessageCreated?: (m: Message) => void;
  onDelta?: (d: {
    messageId: string;
    agentId: string;
    kind: "text" | "thinking";
    text: string;
    stepId?: string;
    rev?: number;
    timestamp?: string;
  }) => void;
  onToolEvent?: (d: { messageId: string; agentId: string; event: ToolEvent; rev?: number }) => void;
  onToolProgress?: (d: {
    messageId: string;
    agentId: string;
    toolUseId: string;
    input?: string;
    output: string;
    rev?: number;
    timestamp?: string;
  }) => void;
  onMessageWorksUpdated?: (d: { messageId: string; workRefs: WorkCardRef[] }) => void;
  onMessageUsageUpdated?: (d: { messageId: string; usage: Usage }) => void;
  onMessageDone?: (m: Message) => void;
  onMessageDeleted?: (d: { messageId: string }) => void;
  onTopicUpdated?: (t: Topic) => void;
  onTopicDeleted?: (d: { topicId: string }) => void;
  onAgentStatus?: (d: {
    agentId: string;
    status: "working" | "idle";
    messageId?: string;
    startedAt?: string;
    lastEventAt?: string;
  }) => void;
  onQueueUpdated?: (q: TopicQueueSnapshot) => void;
  onApprovalUpdated?: (a: Approval) => void;
  onElevateSessionUpdated?: (ev: ElevateSessionEvent) => void;
  onAuthRequired?: (d: AuthRequiredEvent) => void;
  onFSTreeUpdated?: (listing: TreeListing) => void;
  onResync?: () => void;
  onReconnect?: () => void;
  onError?: (info: { closed: boolean }) => void;
}

const TOPIC_SSE_EVENT_NAMES = [
  "ready", "resync", "message_created", "delta", "tool_event", "tool_progress",
  "message_works_updated", "message_usage_updated", "message_done", "message_deleted",
  "topic_updated", "topic_deleted", "agent_status", "queue_updated",
  "approval_updated", "elevate_session_updated", "auth_required", "fs_tree_updated",
] as const;

const TOPIC_SSE_DISPATCHERS: Record<string, (h: TopicSSEHandlers, val: unknown) => void> = {
  message_created: (h, v) => h.onMessageCreated?.(v as Message),
  delta: (h, v) => h.onDelta?.(v as Parameters<NonNullable<TopicSSEHandlers["onDelta"]>>[0]),
  tool_event: (h, v) => h.onToolEvent?.(v as Parameters<NonNullable<TopicSSEHandlers["onToolEvent"]>>[0]),
  tool_progress: (h, v) => h.onToolProgress?.(v as Parameters<NonNullable<TopicSSEHandlers["onToolProgress"]>>[0]),
  message_works_updated: (h, v) => h.onMessageWorksUpdated?.(v as Parameters<NonNullable<TopicSSEHandlers["onMessageWorksUpdated"]>>[0]),
  message_usage_updated: (h, v) => h.onMessageUsageUpdated?.(v as Parameters<NonNullable<TopicSSEHandlers["onMessageUsageUpdated"]>>[0]),
  message_done: (h, v) => h.onMessageDone?.(v as Message),
  message_deleted: (h, v) => h.onMessageDeleted?.(v as { messageId: string }),
  topic_updated: (h, v) => h.onTopicUpdated?.(v as Topic),
  topic_deleted: (h, v) => h.onTopicDeleted?.(v as { topicId: string }),
  agent_status: (h, v) => h.onAgentStatus?.(v as Parameters<NonNullable<TopicSSEHandlers["onAgentStatus"]>>[0]),
  queue_updated: (h, v) => h.onQueueUpdated?.(v as TopicQueueSnapshot),
  approval_updated: (h, v) => h.onApprovalUpdated?.(v as Approval),
  elevate_session_updated: (h, v) => h.onElevateSessionUpdated?.(v as ElevateSessionEvent),
  auth_required: (h, v) => h.onAuthRequired?.(v as AuthRequiredEvent),
  fs_tree_updated: (h, v) => h.onFSTreeUpdated?.(v as TreeListing),
};

const REMOTE_SSE_BASE_RETRY_MS = 200;
const REMOTE_SSE_MAX_RETRY_MS = 3_000;

function openReconnectingRemoteSSE(
  streamPath: string,
  onEvent: (eventName: string, rawData: string) => void,
  onDisconnect?: () => void,
): () => void {
  let disposed = false;
  let closeCurrent: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = REMOTE_SSE_BASE_RETRY_MS;

  const scheduleReconnect = () => {
    if (disposed || retryTimer !== null || !relayClient.isRemoteMode()) return;
    if (!relayClient.getActiveHostId()) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, REMOTE_SSE_MAX_RETRY_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) connect();
    }, delay);
  };

  const connect = () => {
    if (disposed || !relayClient.isRemoteMode() || !relayClient.getActiveHostId()) return;
    let closedThisConn = false;
    closeCurrent = relayClient.openSSE(
      streamPath,
      (eventName, rawData) => {
        if (disposed) return;
        if (eventName === "ready") {
          retryDelayMs = REMOTE_SSE_BASE_RETRY_MS;
        }
        onEvent(eventName, rawData);
      },
      () => {
        if (disposed || closedThisConn) return;
        closedThisConn = true;
        closeCurrent = null;
        onDisconnect?.();
        scheduleReconnect();
      },
    );
  };

  connect();

  return () => {
    disposed = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const close = closeCurrent;
    closeCurrent = null;
    close?.();
  };
}

export function subscribeTopicEvents(
  topicId: string,
  h: TopicSSEHandlers,
  clientId?: string,
): () => void {
  const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : "";
  const streamPath = `/api/v1/topics/${encodeURIComponent(topicId)}/events${qs}`;
  let openedOnce = false;

  const dispatchEvent = (eventName: string, rawData: string) => {
    if (eventName === "ready") {
      if (openedOnce) h.onReconnect?.();
      else h.onReady?.();
      openedOnce = true;
      return;
    }
    if (eventName === "resync") {
      if (h.onResync) h.onResync();
      else h.onReconnect?.();
      return;
    }
    const handler = TOPIC_SSE_DISPATCHERS[eventName];
    if (!handler) return;
    let val: unknown;
    try { val = JSON.parse(rawData); } catch { return; }
    handler(h, val);
  };

  if (relayClient.isRemoteMode()) {
    return openReconnectingRemoteSSE(streamPath, dispatchEvent, () => {
      h.onError?.({ closed: !relayClient.isRemoteMode() || !relayClient.getActiveHostId() });
    });
  }
  const es = new EventSource(streamPath);
  for (const name of TOPIC_SSE_EVENT_NAMES) {
    es.addEventListener(name, (e) => dispatchEvent(name, (e as MessageEvent).data ?? ""));
  }
  const closedState =
    typeof EventSource !== "undefined" && typeof EventSource.CLOSED === "number"
      ? EventSource.CLOSED
      : 2;
  es.addEventListener("error", () => {
    h.onError?.({ closed: es.readyState === closedState });
  });
  return () => es.close();
}

export interface WorkOpenEvent {
  work: Work;
  version?: number;
  topicId?: string;
}

export interface GlobalSSEHandlers {
  onReady?: () => void;
  onTopicUpdated?: (t: Topic) => void;
  onTopicsReordered?: (d: { topics: Topic[] }) => void;
  onTopicDeleted?: (d: { topicId: string }) => void;
  onWorkPublished?: (w: Work) => void;
  onWorkOpen?: (ev: WorkOpenEvent) => void;
  onWorkUpdated?: (w: Work) => void;
  onWorkDeleted?: (d: { id: string; slug?: string; topicId?: string }) => void;
  onCommonsChanged?: (d: { updatedAt: string }) => void;
  onSchedulesChanged?: (d: { updatedAt: string }) => void;
  onIngressSourcesChanged?: (d: { updatedAt: string }) => void;
  onCompanionUpdated?: (snap: CompanionSnapshot) => void;
  onApprovalUpdated?: (a: Approval) => void;
  onElevateSessionUpdated?: (ev: ElevateSessionEvent) => void;
  onGroupsChanged?: (d: GroupResult) => void;
  onProjectsChanged?: (d: { projects?: Project[]; deletedProjectId?: string }) => void;
  onAgentsChanged?: (d: { agents?: Agent[] }) => void;
  onUIStyleChanged?: (d: UIStyleSnapshot) => void;
  onUserProfileUpdated?: (p: UserProfile) => void;
  onAutoCheck?: (enabled: boolean) => void;
  onUpdateChannel?: (channel: UpdateChannel) => void;
  onUpdateState?: (st: UpdateStatus) => void;
  onUpdateProgress?: (ev: UpdateProgressEvent) => void;
  onLibraryChanged?: (event: { targets: string[] | null; problems: number }) => void;
  onCLIUpdateState?: (snap: CLIUpdateSnapshot) => void;
  onCLIUpdateAutoCheck?: (enabled: boolean) => void;
  onSuggestUpdated?: (snapshot: Pick<SuggestTask, "projectId" | "status">) => void;
  onStorageScanUpdated?: (snapshot: StorageSnapshot) => void;
  onUsageQuotasUpdated?: (q: UsageQuotasResponse) => void;
  onPluginsUpdated?: (d: { plugins: PluginInfo[]; presets?: CatCafePreset[] }) => void;
  onRelayStatusUpdated?: (st: RelayStatusView) => void;
  onDevicesUpdated?: () => void;
  onRelayClientPaired?: (c: RelayPairedClient) => void;
  onFriendsUpdated?: (snap: FriendsSnapshot) => void;
  onSocialUpdated?: (ev: SocialUpdatedEvent) => void;
  onGroupsUpdated?: (snap: CatGroupSnapshot) => void;
  onGroupWorking?: (ev: GroupWorkingEvent) => void;
  onServerHandover?: () => void;
  onResync?: () => void;
  onReconnect?: () => void;
  onDisconnect?: () => void;
}

// Share a single EventSource("/api/v1/events") across all in-page subscribers (App, appUpdate, etc.)
// so each browser tab uses one fewer permanent HTTP/1.1 connection slot.
const globalSSESubs = new Set<GlobalSSEHandlers>();
let sharedGlobalES: EventSource | null = null;
let sharedGlobalRemoteClose: (() => void) | null = null;
let sharedGlobalOpenedOnce = false;
let sharedGlobalConnected = false;

/** Reports whether the shared global `/api/v1/events` stream is currently live. */
export function isGlobalEventsConnected(): boolean {
  return sharedGlobalConnected;
}

function dispatchGlobal<T>(fn: (sub: GlobalSSEHandlers, data: T) => void, data: T): void {
  for (const sub of Array.from(globalSSESubs)) {
    try {
      fn(sub, data);
    } catch {
      // isolate subscriber errors so one listener never breaks fan-out
    }
  }
}

const GLOBAL_SSE_DISPATCHERS: Record<string, (val: unknown) => void> = {
  topic_updated: (v) => dispatchGlobal((s, d) => s.onTopicUpdated?.(d), v as Topic),
  topics_reordered: (v) => dispatchGlobal((s, d) => s.onTopicsReordered?.(d), v as { topics: Topic[] }),
  topic_deleted: (v) => dispatchGlobal((s, d) => s.onTopicDeleted?.(d), v as { topicId: string }),
  work_published: (v) => dispatchGlobal((s, d) => s.onWorkPublished?.(d), v as Work),
  work_open: (v) => dispatchGlobal((s, d) => s.onWorkOpen?.(d), v as WorkOpenEvent),
  work_updated: (v) => dispatchGlobal((s, d) => s.onWorkUpdated?.(d), v as Work),
  work_deleted: (v) => dispatchGlobal((s, d) => s.onWorkDeleted?.(d), v as { id: string; slug?: string; topicId?: string }),
  commons_changed: (v) => dispatchGlobal((s, d) => s.onCommonsChanged?.(d), v as { updatedAt: string }),
  schedules_changed: (v) => dispatchGlobal((s, d) => s.onSchedulesChanged?.(d), v as { updatedAt: string }),
  ingress_sources_changed: (v) => dispatchGlobal((s, d) => s.onIngressSourcesChanged?.(d), v as { updatedAt: string }),
  companion_updated: (v) => dispatchGlobal((s, d) => s.onCompanionUpdated?.(d), v as CompanionSnapshot),
  approval_updated: (v) => dispatchGlobal((s, d) => s.onApprovalUpdated?.(d), v as Approval),
  elevate_session_updated: (v) => dispatchGlobal((s, d) => s.onElevateSessionUpdated?.(d), v as ElevateSessionEvent),
  topic_groups_changed: (v) => dispatchGlobal((s, d) => s.onGroupsChanged?.(d), v as GroupResult),
  projects_changed: (v) => dispatchGlobal((s, d) => s.onProjectsChanged?.(d), v as { projects?: Project[]; deletedProjectId?: string }),
  agents_changed: (v) => dispatchGlobal((s, d) => s.onAgentsChanged?.(d), v as { agents?: Agent[] }),
  ui_style_changed: (v) => dispatchGlobal((s, d) => s.onUIStyleChanged?.(d), v as UIStyleSnapshot),
  user_profile_updated: (v) => dispatchGlobal((s, d) => s.onUserProfileUpdated?.(d), v as UserProfile),
  update_auto_check: (v) => dispatchGlobal((s, d) => s.onAutoCheck?.(d), (v as { enabled: boolean }).enabled),
  update_channel: (v) => dispatchGlobal((s, d) => s.onUpdateChannel?.(d), (v as { channel: UpdateChannel }).channel),
  update_state: (v) => dispatchGlobal((s, d) => s.onUpdateState?.(d), v as UpdateStatus),
  update_progress: (v) => dispatchGlobal((s, d) => s.onUpdateProgress?.(d), v as UpdateProgressEvent),
  library_changed: (v) => dispatchGlobal((s, d) => s.onLibraryChanged?.(d), v as { targets: string[] | null; problems: number }),
  cli_update_state: (v) => dispatchGlobal((s, d) => s.onCLIUpdateState?.(d), v as CLIUpdateSnapshot),
  cli_update_auto_check: (v) => dispatchGlobal((s, d) => s.onCLIUpdateAutoCheck?.(d), (v as { enabled: boolean }).enabled),
  topic_group_suggest_updated: (v) => dispatchGlobal((s, d) => s.onSuggestUpdated?.(d), v as SuggestTask),
  storage_scan_updated: (v) => dispatchGlobal((s, d) => s.onStorageScanUpdated?.(d), v as StorageSnapshot),
  usage_quotas_updated: (v) => dispatchGlobal((s, d) => s.onUsageQuotasUpdated?.(d), v as UsageQuotasResponse),
  plugins_updated: (v) => dispatchGlobal((s, d) => s.onPluginsUpdated?.(d), v as { plugins: PluginInfo[]; presets?: CatCafePreset[] }),
  relay_status_updated: (v) => dispatchGlobal((s, d) => s.onRelayStatusUpdated?.(d), v as RelayStatusView),
  devices_updated: () => dispatchGlobal((s) => s.onDevicesUpdated?.(), undefined),
  relay_client_paired: (v) => dispatchGlobal((s, d) => s.onRelayClientPaired?.(d), v as RelayPairedClient),
  friends_updated: (v) => dispatchGlobal((s, d) => s.onFriendsUpdated?.(d), v as FriendsSnapshot),
  social_updated: (v) => dispatchGlobal((s, d) => s.onSocialUpdated?.(d), v as SocialUpdatedEvent),
  groups_updated: (v) => dispatchGlobal((s, d) => s.onGroupsUpdated?.(d), v as CatGroupSnapshot),
  group_working: (v) => dispatchGlobal((s, d) => s.onGroupWorking?.(d), v as GroupWorkingEvent),
};

function handleGlobalSSEEvent(eventName: string, rawData: string): void {
  if (eventName === "ready") {
    const isReconnect = sharedGlobalOpenedOnce;
    sharedGlobalOpenedOnce = true;
    sharedGlobalConnected = true;
    for (const sub of Array.from(globalSSESubs)) {
      try {
        if (isReconnect) sub.onReconnect?.();
        else sub.onReady?.();
      } catch {
        // isolate subscriber errors
      }
    }
    return;
  }
  if (eventName === "resync") {
    for (const sub of Array.from(globalSSESubs)) {
      try {
        if (sub.onResync) sub.onResync();
        else sub.onReconnect?.();
      } catch {
        // isolate subscriber errors
      }
    }
    return;
  }
  if (eventName === "server_handover") {
    for (const sub of Array.from(globalSSESubs)) {
      try { sub.onServerHandover?.(); } catch { /* isolate */ }
    }
    return;
  }
  const handler = GLOBAL_SSE_DISPATCHERS[eventName];
  if (!handler) return;
  let val: unknown;
  try { val = JSON.parse(rawData); } catch { return; }
  handler(val);
}

function ensureSharedGlobalES(preserveOpenedOnce = false): void {
  if (relayClient.isRemoteMode()) {
    if (sharedGlobalRemoteClose || !relayClient.getActiveHostId()) return;
    if (!preserveOpenedOnce) sharedGlobalOpenedOnce = false;
    sharedGlobalRemoteClose = openReconnectingRemoteSSE(
      "/api/v1/events",
      handleGlobalSSEEvent,
      () => {
        sharedGlobalConnected = false;
        for (const sub of Array.from(globalSSESubs)) {
          try {
            sub.onDisconnect?.();
          } catch {
            // isolate
          }
        }
      },
    );
    return;
  }

  if (sharedGlobalES || typeof EventSource === "undefined") return;
  const es = new EventSource("/api/v1/events");
  sharedGlobalES = es;
  if (!preserveOpenedOnce) {
    sharedGlobalOpenedOnce = false;
  }

  const eventNames = [
    "ready",
    "resync",
    "topic_updated",
    "topics_reordered",
    "topic_deleted",
    "work_published",
    "work_open",
    "work_updated",
    "work_deleted",
    "commons_changed",
    "schedules_changed",
    "ingress_sources_changed",
    "companion_updated",
    "approval_updated",
    "elevate_session_updated",
    "topic_groups_changed",
    "projects_changed",
    "agents_changed",
    "ui_style_changed",
    "user_profile_updated",
    "update_auto_check",
    "update_channel",
    "update_state",
    "update_progress",
    "library_changed",
    "cli_update_state",
    "cli_update_auto_check",
    "topic_group_suggest_updated",
    "storage_scan_updated",
    "usage_quotas_updated",
    "plugins_updated",
    "relay_status_updated",
    "relay_client_paired",
    "devices_updated",
    "friends_updated",
    "social_updated",
    "groups_updated",
    "group_working",
    "server_handover",
  ];
  for (const name of eventNames) {
    es.addEventListener(name, (e) => {
      handleGlobalSSEEvent(name, (e as MessageEvent).data ?? "");
    });
  }
  es.addEventListener("error", () => {
    sharedGlobalConnected = false;
    for (const sub of Array.from(globalSSESubs)) {
      try {
        sub.onDisconnect?.();
      } catch {
        // isolate subscriber errors
      }
    }
  });
}

function closeSharedGlobalES(preserveOpenedOnce = false): void {
  sharedGlobalConnected = false;
  if (sharedGlobalES) {
    sharedGlobalES.close();
    sharedGlobalES = null;
  }
  if (sharedGlobalRemoteClose) {
    sharedGlobalRemoteClose();
    sharedGlobalRemoteClose = null;
  }
  if (!preserveOpenedOnce) {
    sharedGlobalOpenedOnce = false;
  }
}

/** Force-recreate the shared global EventSource when recovering from a dropped backend connection or switching remote host. */
export function reconnectGlobalEvents(): void {
  if (globalSSESubs.size === 0) return;
  if (!relayClient.isRemoteMode() && typeof EventSource === "undefined") return;
  const hadOpened = sharedGlobalOpenedOnce;
  closeSharedGlobalES(hadOpened);
  ensureSharedGlobalES(hadOpened);
}

export function subscribeGlobalEvents(h: GlobalSSEHandlers): () => void {
  const alreadyOpen = (sharedGlobalES !== null || sharedGlobalRemoteClose !== null) && sharedGlobalOpenedOnce;
  globalSSESubs.add(h);
  ensureSharedGlobalES();

  if (alreadyOpen && h.onReady) {
    queueMicrotask(() => {
      if (globalSSESubs.has(h)) {
        try {
          h.onReady?.();
        } catch {
          // isolate subscriber errors
        }
      }
    });
  }

  return () => {
    globalSSESubs.delete(h);
    if (globalSSESubs.size === 0) {
      closeSharedGlobalES();
    }
  };
}

/** Test-only helper to clear shared global SSE state between unit tests. */
export function resetGlobalEventsForTest(): void {
  globalSSESubs.clear();
  closeSharedGlobalES();
}
