import { relayClient } from "../relayClient.ts";
import {
  RELAY_MAX_RAW_UPLOAD_BYTES,
  formatRemoteUploadTooLargeMessage,
} from "../relayClientHelpers.ts";
import { tr } from "../i18n.ts";
import { ApiError, assertMutePersisted, req } from "./client.ts";
import type {
  ActiveAgentState,
  Agent,
  AgentProfileHistoryView,
  AgentProfilePatch,
  AgentProfileRestoreInput,
  AgentTemplatesCatalog,
  Approval,
  ApprovalResolveBody,
  ArchiveSubtreeResult,
  Attachment,
  DeleteQueueResult,
  DeliveryMode,
  DetectedHarness,
  DispatchQueueResult,
  DispatchTargetAction,
  ElevateSessionResponse,
  EventMode,
  EvolutionDetailResponse,
  EvolutionUndoResult,
  GroupResult,
  InboxSnapshot,
  IngressSource,
  IngressSourcesResponse,
  Locale,
  LocalePref,
  LoginFlowSnapshot,
  Message,
  MessageQuote,
  Project,
  QueueEntry,
  RoutingDecision,
  SearchResult,
  SpawnSubtopicRequest,
  SpawnSubtopicResult,
  Topic,
  TopicAutoPinConfig,
  TopicAutoArchiveStatus,
  TopicAutoArchiveSweepResult,
  TopicFileSearchHit,
  TopicQueueSnapshot,
  TopicRelation,
  TopicStatus,
  ToolEvent,
  UIStyle,
  UIStyleSnapshot,
  UserProfile,
} from "./topicsTypes.ts";

export * from "./topicsTypes.ts";

export type SuggestOptions = {
  agentId: string;
  scope: "all" | "ungrouped";
  mode: "existing_only" | "prefer_existing";
  granularity: "auto" | "compact" | "detailed";
  resume?: boolean;
};

export type SuggestTask = {
  runId: string;
  projectId: string;
  agentId: string;
  status: "running" | "partial_error" | "error" | "done" | "idle" | "canceled";
  stage: string;
  totalTopics: number;
  processedTopics: number;
  totalBatches: number;
  completedBatches: number;
  elapsedMs: number;
  estimatedRemainingMs: number | null;
  errorCode?: string;
  errorDetail?: string;
  errorMessage?: string;
  otherGroup: string;
  options: SuggestOptions;
  assignments: { topicId: string; groupName: string; expectedGroupName: string }[];
};

const suggestPath = (id: string) =>
  "/api/v1/projects/" + encodeURIComponent(id) + "/topic-groups/suggest/";

export interface ListTopicsOptions {
  archived?: "only" | "all";
  limit?: number;
  offset?: number;
  slim?: boolean;
}

export interface ListTopicsResponse {
  topics: Topic[];
  archivedCount: number;
}

type SlimTopicWire = Partial<Topic> & Pick<Topic, "id" | "title" | "status" | "createdAt" | "updatedAt"> & { projectIds?: string[] };

const EMPTY_PROJECTS: Project[] = [];
const EMPTY_STRINGS: string[] = [];

export function hydrateSlimTopics(rawTopics: SlimTopicWire[], projects?: Project[]): Topic[] {
  const byId = projects && projects.length > 0 ? new Map<string, Project>(projects.map((p) => [p.id, p])) : null;
  for (const t of rawTopics) {
    if (typeof t.statusNote !== "string") t.statusNote = "";
    if (typeof t.lastReadSeq !== "number") t.lastReadSeq = 0;
    if (typeof t.unreadCount !== "number") t.unreadCount = 0;
    if (typeof t.leadAgentId !== "string") t.leadAgentId = "";
    t.pinned = Boolean(t.pinned);
    t.archived = Boolean(t.archived);
    if (!Array.isArray(t.preferredAgentIds)) t.preferredAgentIds = EMPTY_STRINGS;
    if (Array.isArray(t.projects)) continue;
    const ids = t.projectIds;
    if (!byId || !ids || ids.length === 0) {
      t.projects = EMPTY_PROJECTS;
      continue;
    }
    const resolved: Project[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (p) resolved.push(p);
    }
    t.projects = resolved.length > 0 ? resolved : EMPTY_PROJECTS;
  }
  return rawTopics as Topic[];
}

function buildListTopicsQuery(opts?: ListTopicsOptions): string {
  const qs = new URLSearchParams();
  if (opts?.archived) qs.set("archived", opts.archived);
  if (opts?.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
  if (opts?.offset && opts.offset > 0) qs.set("offset", String(opts.offset));
  if (opts?.slim) qs.set("slim", "1");
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

export const topicsApi = {
  // UI Style & Locale
  getUIStyle: (opts?: { timeoutMs?: number }) =>
    req<UIStyleSnapshot>("/api/v1/ui-style", { timeoutMs: opts?.timeoutMs ?? 8_000 }),
  setUIStyle: (style: UIStyle, opts?: { timeoutMs?: number }) =>
    req<UIStyleSnapshot & { agents: Agent[] }>("/api/v1/ui-style", {
      method: "PUT",
      body: JSON.stringify({ style }),
      timeoutMs: opts?.timeoutMs ?? 10_000,
    }),
  setLocale: (locale: LocalePref, opts?: { timeoutMs?: number }) =>
    req<UIStyleSnapshot & { agents: Agent[] }>("/api/v1/ui-style", {
      method: "PUT",
      body: JSON.stringify({ locale }),
      timeoutMs: opts?.timeoutMs ?? 10_000,
    }),

  // Unified Human User Profile
  getUserProfile: () => req<UserProfile>("/api/v1/user-profile"),
  updateUserProfile: (patch: { name?: string; avatar?: string }) =>
    req<UserProfile>("/api/v1/user-profile", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  // Agents
  listAgents: () => req<{ agents: Agent[] }>("/api/v1/agents").then((r) => r.agents),
  getAgentTemplates: (opts?: { style?: UIStyle; locale?: Locale }) => {
    const qs = new URLSearchParams();
    if (opts?.style) qs.set("style", opts.style);
    if (opts?.locale) qs.set("locale", opts.locale);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<AgentTemplatesCatalog>(`/api/v1/agent-templates${suffix}`);
  },
  createAgent: (a: Partial<Agent>) =>
    req<Agent>("/api/v1/agents", { method: "POST", body: JSON.stringify(a) }),
  syncDetectedAgents: (adapters?: string[]) =>
    req<{
      created: Agent[];
      agents: Agent[];
      installedAdapters: string[];
      readyAdapters?: string[];
      skippedUnauthenticated?: string[];
    }>(
      "/api/v1/agents/sync-detected",
      {
        method: "POST",
        body: JSON.stringify(adapters && adapters.length > 0 ? { adapters } : {}),
      },
    ),
  updateAgent: (id: string, a: Partial<Agent> & { resetDefaultName?: boolean }, hostId?: string) =>
    req<Agent>(`/api/v1/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(a) }, hostId),
  updateAgentProfile: (id: string, patch: AgentProfilePatch, hostId?: string) =>
    req<Agent>(`/api/v1/agents/${encodeURIComponent(id)}/profile`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }, hostId),
  getAgentProfileHistory: (id: string) =>
    req<AgentProfileHistoryView>(`/api/v1/agents/${encodeURIComponent(id)}/profile/history`),
  restoreAgentProfile: (id: string, body: AgentProfileRestoreInput, hostId?: string) =>
    req<Agent>(`/api/v1/agents/${encodeURIComponent(id)}/profile/restore`, {
      method: "POST",
      body: JSON.stringify(body),
    }, hostId),
  reorderAgents: (ids: string[]) =>
    req<{ agents: Agent[] }>("/api/v1/agents/order", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }).then((r) => r.agents),
  deleteAgent: (id: string) =>
    req<void>(`/api/v1/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Projects
  autoGroups: (id: string, config?: {enabled: boolean; agentId?: string}) =>
    req<{enabled: boolean; agentId?: string; lastErrorCode?: string; lastErrorMessage?: string}>(
      "/api/v1/projects/" + encodeURIComponent(id) + "/topic-groups/auto",
      config && { method: "PUT", body: JSON.stringify(config) }),
  startSuggestGroups: (id: string, options: SuggestOptions) =>
    req<SuggestTask>(suggestPath(id) + "start", { method: "POST", body: JSON.stringify(options) }),
  getSuggestGroupsStatus: (id: string) => req<SuggestTask>(suggestPath(id) + "status"),
  cancelSuggestGroups: (id: string) =>
    req<SuggestTask>(suggestPath(id) + "cancel", { method: "POST" }),
  changeGroups: (id:string, method:string, body:unknown) =>
    req<GroupResult | Project>("/api/v1/projects/"+encodeURIComponent(id)+"/topic-groups"+(method==="apply"?"/apply":""), {
      method: method==="apply"?"POST":method, body: JSON.stringify(body)
    }),
  listProjects: () => req<{ projects: Project[]; unassignedTopicGroups?: string[] }>("/api/v1/projects"),
  createProject: (p: { name?: string; path: string }) =>
    req<Project>("/api/v1/projects", { method: "POST", body: JSON.stringify(p) }),
  deleteProject: (id: string) =>
    req<void>(`/api/v1/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Topics
  listTopics: (opts?: ListTopicsOptions) =>
    req<{ topics: SlimTopicWire[]; projects?: Project[]; archivedCount?: number }>(
      `/api/v1/topics${buildListTopicsQuery(opts)}`,
    ).then((r) => hydrateSlimTopics(r.topics, r.projects)),
  listTopicsWithMeta: (opts?: ListTopicsOptions): Promise<ListTopicsResponse> =>
    req<{ topics: SlimTopicWire[]; projects?: Project[]; archivedCount?: number }>(
      `/api/v1/topics${buildListTopicsQuery(opts)}`,
    ).then((r) => ({
      topics: hydrateSlimTopics(r.topics, r.projects),
      archivedCount: typeof r.archivedCount === "number" ? r.archivedCount : 0,
    })),
  getTopic: (id: string) =>
    req<{
      topic: Topic;
      activeAgents: string[];
      activeAgentStates?: Record<string, ActiveAgentState>;
    }>(`/api/v1/topics/${encodeURIComponent(id)}`),
  createTopic: (t: {
    title?: string;
    leadAgentId?: string;
    endlessMode?: boolean;
    endlessGoal?: string;
    freshLoopMode?: boolean;
    freshLoopPrompt?: string;
    pinned?: boolean;
    projectIds?: string[];
    projectPaths?: string[];
    sourceTopicId?: string;
    sourceMessageId?: string;
    preferredAgentIds?: string[];
    agentEfforts?: Record<string, string>;
  }) => req<Topic>("/api/v1/topics", { method: "POST", body: JSON.stringify(t) }),
  updateTopic: async (id: string, patch: Partial<Topic>) => {
    const updated = await req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
    assertMutePersisted(updated.muted, patch.muted);
    return updated;
  },
  setTopicParent: (id: string, parentTopicId: string) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/parent`, {
      method: "PUT",
      body: JSON.stringify({ parentTopicId }),
    }),
  listTopicRelations: (id: string) =>
    req<{ relations: TopicRelation[] }>(`/api/v1/topics/${encodeURIComponent(id)}/relations`).then(
      (r) => r.relations ?? [],
    ),
  spawnSubtopic: (sourceTopicId: string, body: SpawnSubtopicRequest) =>
    req<SpawnSubtopicResult>(`/api/v1/topics/${encodeURIComponent(sourceTopicId)}/spawn`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  archiveTopicSubtree: (id: string) =>
    req<ArchiveSubtreeResult>(`/api/v1/topics/${encodeURIComponent(id)}/archive-subtree`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  unarchiveTopicsBatch: (topicIds: string[]) =>
    req<{ topics: Topic[] }>("/api/v1/topics/unarchive-batch", {
      method: "POST",
      body: JSON.stringify({ topicIds }),
    }).then((r) => r.topics ?? []),
  reorderTopics: (topicIds: string[]) =>
    req<{ topics: Topic[] }>("/api/v1/topics/reorder", {
      method: "PUT",
      body: JSON.stringify({ topicIds }),
    }).then((r) => r.topics),
  setTopicProjects: (id: string, body: { projectIds?: string[]; projectPaths?: string[] }) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/projects`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteTopic: (id: string) =>
    req<void>(`/api/v1/topics/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getTopicAutoPin: () => req<TopicAutoPinConfig>("/api/v1/topics/auto-pin"),
  saveTopicAutoPin: (cfg: TopicAutoPinConfig) =>
    req<TopicAutoPinConfig>("/api/v1/topics/auto-pin", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  getTopicAutoArchive: () => req<TopicAutoArchiveStatus>("/api/v1/topics/auto-archive"),
  saveTopicAutoArchive: (cfg: { enabled: boolean; days: number }) =>
    req<TopicAutoArchiveStatus>("/api/v1/topics/auto-archive", {
      method: "PUT",
      body: JSON.stringify(cfg),
    }),
  runTopicAutoArchive: () =>
    req<TopicAutoArchiveSweepResult>("/api/v1/topics/auto-archive/run", {
      method: "POST",
    }),
  markTopicRead: (id: string, upToSeq?: number) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/read`, {
      method: "POST",
      body: JSON.stringify(upToSeq ? { upToSeq } : {}),
    }),
  markTopicsReadBatch: (topicIds: string[]) =>
    req<{ topics: Topic[] }>("/api/v1/topics/read-batch", {
      method: "POST",
      body: JSON.stringify({ topicIds }),
    }).then((r) => r.topics ?? []),
  markTopicUnread: (id: string) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/unread`, {
      method: "POST",
    }),
  dismissNeedsReply: (id: string) =>
    req<Topic>(`/api/v1/topics/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
    }),

  // Messages, Decisions & Routing
  listMessages: (
    topicId: string,
    opts?: { compact?: boolean; limit?: number; beforeSeq?: number; afterSeq?: number; steps?: "summary"; timeoutMs?: number; signal?: AbortSignal },
  ) => {
    const qs = new URLSearchParams();
    if (opts?.compact) qs.set("compact", "1");
    if (opts?.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
    if (opts?.afterSeq) qs.set("afterSeq", String(opts.afterSeq));
    if (opts?.beforeSeq && opts.beforeSeq > 0) qs.set("beforeSeq", String(opts.beforeSeq));
    if (opts?.steps) qs.set("steps", opts.steps);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<{
      messages: Message[];
      activeAgents: string[];
      activeAgentStates?: Record<string, ActiveAgentState>;
      queue?: TopicQueueSnapshot;
      hasMore?: boolean;
      oldestSeq?: number;
    }>(`/api/v1/topics/${encodeURIComponent(topicId)}/messages${suffix}`, {
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
  },
  getMessageSteps: (topicId: string, messageId: string) =>
    req<{
      messageId: string;
      thinking: string;
      toolEvents: ToolEvent[];
    }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(messageId)}/steps`,
    ),
  postMessage: (
    topicId: string,
    content: string,
    opts?:
      | string
      | {
          senderName?: string;
          attachmentIds?: string[];
          quote?: MessageQuote;
          delivery?: DeliveryMode;
        },
  ) => {
    const senderName = typeof opts === "string" ? opts : opts?.senderName ?? "";
    const attachmentIds = typeof opts === "string" ? undefined : opts?.attachmentIds;
    const quote = typeof opts === "string" ? undefined : opts?.quote;
    const delivery = typeof opts === "string" ? undefined : opts?.delivery;
    const hasAttachments = Boolean(attachmentIds && attachmentIds.length > 0);
    return req<{
      message: Message;
      routing: RoutingDecision;
      queued?: boolean;
      queuedEntry?: QueueEntry;
      queue?: TopicQueueSnapshot;
    }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/messages`,
      {
        method: "POST",
        timeoutMs: hasAttachments ? (relayClient.isRemoteMode() ? 65_000 : undefined) : 25_000,
        body: JSON.stringify({
          content,
          senderName,
          ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(quote ? { quote } : {}),
          ...(delivery ? { delivery } : {}),
        }),
      },
    );
  },
  getDraftUploadReceipt: (topicId: string, localId: string, hostId: string) =>
    req<{ draftUploadId: string; attachment: Attachment } | undefined>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/attachments/${encodeURIComponent(localId)}?draftReceipt=1`,
      { method: "GET" }, hostId,
    ),
  uploadAttachment: async (file: File, topicId?: string, hostId?: string, draftUploadId?: string): Promise<Attachment> => {
    const isRemote = hostId !== undefined ? hostId !== "" : relayClient.isRemoteMode();
    const targetHostId = hostId !== undefined && hostId !== "" ? hostId : undefined;
    if (isRemote && relayClient.isRelayOnlyMode(targetHostId) && file.size > RELAY_MAX_RAW_UPLOAD_BYTES) {
      throw new Error(formatRemoteUploadTooLargeMessage(file.name));
    }
    const form = new FormData();
    if (draftUploadId && topicId) form.append("topicId", topicId);
    form.append("file", file, file.name);
    if (!draftUploadId && topicId) form.append("topicId", topicId);
    const res = isRemote
      ? await relayClient.request("/api/v1/attachments", {
          method: "POST",
          // At 300 KB/s even the inner base64 payload for 8 MiB takes over 35s.
          timeoutMs: 90_000,
          headers: draftUploadId ? { "X-Clowder-Draft-Upload": draftUploadId } : undefined,
          body: form,
        }, targetHostId)
      : await fetch("/api/v1/attachments", {
          method: "POST",
          body: form,
        });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const data = (await res.json()) as { error?: string };
        if (data.error) msg = data.error;
      } catch {
        // ignore non-JSON
      }
      if (draftUploadId) throw new ApiError(res.status, msg);
      throw new Error(msg);
    }
    return (await res.json()) as Attachment;
  },
  deleteAttachment: (attId: string, topicId?: string, hostId?: string) => {
    const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
    return req<void>(`/api/v1/attachments/${encodeURIComponent(attId)}${qs}`, { method: "DELETE" }, hostId);
  },
  searchTopicFiles: (topicId: string, q: string, limit = 16) => {
    const qs = new URLSearchParams();
    if (q) qs.set("q", q);
    if (limit > 0) qs.set("limit", String(limit));
    return req<{ files: TopicFileSearchHit[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/files/search?${qs.toString()}`,
    ).then((r) => r.files);
  },

  previewRouting: (topicId: string, content: string, signal?: AbortSignal) =>
    req<RoutingDecision>(`/api/v1/topics/${encodeURIComponent(topicId)}/routing/preview`, {
      method: "POST",
      body: JSON.stringify({ content }),
      signal,
    }),
  runningTopics: (signal?: AbortSignal) =>
    req<Record<string, { members: Record<string, string>; waiting: boolean }>>("/api/v1/running", { signal }),
  cancelAllRunning: () => req("/api/v1/topics/cancel-all", { method: "POST", body: "{}" }),
  cancelTopic: (
    topicId: string,
    opts?: string | { agentId?: string; keepQueue?: boolean },
  ) => {
    const agentId = typeof opts === "string" ? opts : opts?.agentId ?? "";
    const keepQueue = typeof opts === "string" ? false : Boolean(opts?.keepQueue);
    return req<{ canceled: boolean; queue?: TopicQueueSnapshot }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ agentId, keepQueue }),
      },
    );
  },

  // Persistent Topic Queue Control
  getTopicQueue: (topicId: string) =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue`),
  reorderTopicQueue: (topicId: string, expectedRevision: number, orderedIds: string[]) =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue/order`, {
      method: "PATCH",
      body: JSON.stringify({ expectedRevision, orderedIds }),
    }),
  setTopicQueuePaused: (topicId: string, paused: boolean, reason = "") =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue/pause`, {
      method: "PATCH",
      body: JSON.stringify({ paused, reason }),
    }),
  clearTopicQueue: (topicId: string) =>
    req<TopicQueueSnapshot>(`/api/v1/topics/${encodeURIComponent(topicId)}/queue`, {
      method: "DELETE",
    }),
  deleteTopicQueueEntry: (topicId: string, entryId: string, recall = false) =>
    req<DeleteQueueResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/queue/${encodeURIComponent(entryId)}${recall ? "?recall=1" : ""}`,
      { method: "DELETE" },
    ),
  dispatchTopicQueueEntry: (
    topicId: string,
    entryId: string,
    targets: DispatchTargetAction[],
  ) =>
    req<DispatchQueueResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/queue/${encodeURIComponent(entryId)}/dispatch`,
      {
        method: "POST",
        body: JSON.stringify({ targets }),
      },
    ),

  listIngressSources: () =>
    req<IngressSourcesResponse>("/api/v1/ingress/sources").then((r) => r.sources),
  listIngressSourcesDetail: () =>
    req<IngressSourcesResponse>("/api/v1/ingress/sources"),
  createIngressSource: (body: {
    id: string;
    name: string;
    hmacSecret?: string;
    defaultProjectId?: string;
    defaultTopicId?: string;
    defaultTargets?: string[];
    defaultMode?: EventMode;
    maxWakesPerHour?: number;
    enabled?: boolean;
    relayEnabled?: boolean;
    wakePattern?: string;
    wakeCooldownSec?: number;
    wakeCheckCmd?: string;
    wakeCheckTimeoutSec?: number;
    wakeFallbackMode?: EventMode;
  }) =>
    req<{ source: IngressSource; token: string }>("/api/v1/ingress/sources", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateIngressSource: (
    id: string,
    body: {
      name?: string;
      hmacSecret?: string;
      defaultProjectId?: string;
      defaultTopicId?: string;
      defaultTargets?: string[];
      defaultMode?: EventMode;
      maxWakesPerHour?: number;
      enabled?: boolean;
      relayEnabled?: boolean;
      wakePattern?: string;
      wakeCooldownSec?: number;
      wakeCheckCmd?: string;
      wakeCheckTimeoutSec?: number;
      wakeFallbackMode?: EventMode;
    },
  ) =>
    req<{ source: IngressSource }>(`/api/v1/ingress/sources/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }).then((r) => r.source),
  rotateIngressSourceToken: (id: string) =>
    req<{ source: IngressSource; token: string }>(
      `/api/v1/ingress/sources/${encodeURIComponent(id)}/rotate-token`,
      { method: "POST" },
    ),
  rotateIngressRelayToken: (id: string) =>
    req<{ source: IngressSource }>(
      `/api/v1/ingress/sources/${encodeURIComponent(id)}/rotate-relay-token`,
      { method: "POST" },
    ).then((r) => r.source),
  deleteIngressSource: (id: string) =>
    req<{ deleted: boolean }>(`/api/v1/ingress/sources/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listHarnesses: (refresh = false, opts?: { slim?: boolean }) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (opts?.slim) qs.set("slim", "1");
    const q = qs.toString();
    return req<{ harnesses: DetectedHarness[] }>(
      `/api/v1/harnesses${q ? `?${q}` : ""}`,
    ).then((r) => r.harnesses);
  },

  startHarnessLogin: (adapterId: string, method?: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harnesses/${encodeURIComponent(adapterId)}/login`,
      {
        method: "POST",
        body: JSON.stringify(method ? { method } : {}),
      },
    ).then((r) => r.flow),

  getHarnessLogin: (flowId: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harness-logins/${encodeURIComponent(flowId)}`,
    ).then((r) => r.flow),

  sendHarnessLoginInput: (flowId: string, text: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harness-logins/${encodeURIComponent(flowId)}/input`,
      {
        method: "POST",
        body: JSON.stringify({ text }),
      },
    ).then((r) => r.flow),

  cancelHarnessLogin: (flowId: string) =>
    req<{ flow: LoginFlowSnapshot }>(
      `/api/v1/harness-logins/${encodeURIComponent(flowId)}`,
      { method: "DELETE" },
    ).then((r) => r.flow),

  getInbox: (opts?: { pendingOnly?: boolean }) =>
    req<InboxSnapshot>(`/api/v1/inbox${opts?.pendingOnly ? "?pendingOnly=1" : ""}`),

  listApprovals: (params?: { topicId?: string; status?: string; kind?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.topicId) q.set("topicId", params.topicId);
    if (params?.status) q.set("status", params.status);
    if (params?.kind) q.set("kind", params.kind);
    if (params?.limit) q.set("limit", String(params.limit));
    const qs = q.toString();
    return req<{ approvals: Approval[] }>(`/api/v1/approvals${qs ? `?${qs}` : ""}`);
  },

  getFeedbackDraft: (approvalId: string) =>
    req<{ type: string; title: string; description: string }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/feedback-draft`,
    ),

  resolveApproval: (
    approvalId: string,
    body: ApprovalResolveBody & {
      decidedBy?: string;
      expectedVersion?: number;
    },
    hostId?: string,
  ) =>
    req<Approval>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      hostId,
    ),

  getApprovalEvolution: (approvalId: string, hostId?: string) =>
    req<EvolutionDetailResponse>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/evolution`,
      undefined,
      hostId,
    ),

  undoApproval: (approvalId: string, hostId?: string) =>
    req<EvolutionUndoResult>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/undo`,
      {
        method: "POST",
      },
      hostId,
    ),

  cancelApproval: (approvalId: string, reason?: string) =>
    req<Approval>(`/api/v1/approvals/${encodeURIComponent(approvalId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason: reason ?? "" }),
    }),

  getElevateSession: (topicId?: string) => {
    const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
    return req<ElevateSessionResponse>(`/api/v1/elevate/session${qs}`);
  },

  revokeElevateSession: (topicId?: string) => {
    const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
    return req<{ revoked: boolean; count: number }>(`/api/v1/elevate/session${qs}`, {
      method: "DELETE",
    });
  },

  retryTopicAgent: (topicId: string, agentId: string) =>
    req<{ ok: boolean }>(`/api/v1/topics/${encodeURIComponent(topicId)}/retry`, {
      method: "POST",
      body: JSON.stringify({ agentId }),
    }),

  search: (params: {
    q: string;
    projectId?: string;
    topicId?: string;
    archived?: "only" | "exclude";
    limit?: number;
    offset?: number;
    perTopic?: number;
    includeWorks?: boolean;
    senderType?: "user" | "agent";
    agentId?: string;
    includeSpeakers?: boolean;
    channel?: "public";
  }) => {
    const qs = new URLSearchParams();
    qs.set("q", params.q);
    if (params.projectId) qs.set("project_id", params.projectId);
    if (params.topicId) qs.set("topic_id", params.topicId);
    if (params.archived) qs.set("archived", params.archived);
    if (params.limit) qs.set("limit", String(params.limit));
    if (params.offset && params.offset > 0) qs.set("offset", String(params.offset));
    if (params.perTopic && params.perTopic > 0) qs.set("per_topic", String(params.perTopic));
    if (params.senderType) qs.set("sender_type", params.senderType);
    if (params.agentId) qs.set("agent_id", params.agentId);
    if (params.includeSpeakers) qs.set("include_speakers", "1");
    if (params.channel) qs.set("channel", params.channel);
    if (params.includeWorks) qs.set("include_works", "1");
    return req<SearchResult>(`/api/v1/search?${qs.toString()}`);
  },


};

export const STATUS_META: Record<
  TopicStatus,
  { label: string; color: string; tint: string; ink: string }
> = {
  needs_reply: {
    get label() {
      return tr("等你回复", "Needs reply");
    },
    color: "var(--amber)",
    tint: "var(--amber-tint)",
    ink: "color-mix(in srgb, var(--amber) 65%, var(--ink-strong))",
  },
  error: {
    get label() {
      return tr("出错了", "Error");
    },
    color: "var(--danger)",
    tint: "var(--danger-tint)",
    ink: "color-mix(in srgb, var(--danger) 80%, var(--ink-strong))",
  },
  working: {
    get label() {
      return tr("活跃", "Working");
    },
    color: "var(--blue)",
    tint: "var(--blue-tint)",
    ink: "var(--blue)",
  },
  idle: {
    get label() {
      return tr("空闲", "Idle");
    },
    color: "var(--dot-idle)",
    tint: "transparent",
    ink: "var(--ink-3)",
  },
};
