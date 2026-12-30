import type { ChangelogResponse, UpdateChannel, UpdateStatus } from "../desktopBridge.ts";
import type {
  FeedbackRecordsRemoveResponse,
  FeedbackRecordsSyncResponse,
  FeedbackStatus,
  FeedbackSubmitRequest,
  FeedbackSubmitResponse,
} from "../feedback.ts";
import { tr } from "../i18n.ts";
import { relayClient } from "../relayClient.ts";
import { req } from "./client.ts";
import type {
  CLIUpdateSnapshot,
  CLIUpgradeResult,
  CLIWorkingTopicRef,
  CommonsOverview,
  CommonsRowDetail,
  CommonsRowsPage,
  CompanionCapture,
  CompanionMemory,
  CompanionMemoryHistoryView,
  CompanionMemoryRestoreInput,
  CompanionOpenLoop,
  CompanionOrganizeResult,
  CompanionSnapshot,
  HealthSnapshot,
  LegacyDetectResponse,
  PaseoSchedulePreview,
  PluginDiscoverResponse,
  PluginInfo,
  PluginInstallRequest,
  PluginInstallResult,
  PluginSettingsSaveRequest,
  PluginSettingsSnapshot,
  PluginSettingsTestResult,
  PluginUpdateCheckItem,
  PluginUpdateResult,
  Schedule,
  ScheduleCheckResult,
  SchedulePreviewRequest,
  SchedulePreviewResponse,
  ScheduleRunSummary,
  StartLegacyMigrationResponse,
  StorageEntry,
  StorageScanScope,
  StorageSnapshot,
  SystemOpenResult,
  SystemOpenTarget,
  SystemRestartMode,
  SystemRestartResult,
  SystemRuntimeInfo,
  TelemetryPayload,
  TelemetryStatus,
  WorktreeCleanupResult,
} from "./systemTypes.ts";

export * from "./systemTypes.ts";

export const systemApi = {
  storageSnapshot: () => req<StorageSnapshot>("/api/v1/storage/snapshot"),
  scanStorage: (priorityPath?: string, auto?: boolean, scope?: StorageScanScope, full?: boolean) =>
    req<StorageSnapshot>("/api/v1/storage/scan", {
      method: "POST",
      body: JSON.stringify({
        ...(priorityPath ? { priorityPath } : {}),
        ...(auto ? { auto } : {}),
        ...(scope ? { scope } : {}),
        ...(full ? { full } : {}),
      }),
    }),
  stopStorageCleanup: () => req("/api/v1/storage/clean/cancel", { method: "POST" }),
  cancelStorage: () => req<StorageSnapshot>("/api/v1/storage/scan/cancel", { method: "POST" }),
  revealStorage: (path: string, openFolder = false) => req<void>("/api/v1/storage/reveal", {
    method: "POST", body: JSON.stringify({ path, openFolder }),
  }),
  cleanWorktrees: (entries: StorageEntry[], confirmed: boolean) => req<{ freeDelta?: Record<string, number>; results: WorktreeCleanupResult[] }>("/api/v1/storage/clean-worktrees", {
    method: "POST", body: JSON.stringify({ confirmed, targets: entries.map(e => ({
      kind: e.cleanKind, path: e.path, projectId: e.projectId,
    })) }),
  }),
  cleanStorage: (entry: StorageEntry) => req<{ freedBytes: number }>("/api/v1/storage/clean", {
    method: "POST", body: JSON.stringify({
      kind: entry.cleanKind, path: entry.path, projectId: entry.projectId,
    }),
  }),
  detectLegacyMigration: (path?: string) =>
    req<LegacyDetectResponse>("/api/v1/migration/legacy-detect" + (path ? "?path=" + encodeURIComponent(path) : "")),
  startLegacyMigration: (opts: { sourceDir?: string; leadAgentId?: string }) =>
    req<StartLegacyMigrationResponse>("/api/v1/migration/start", { method: "POST", body: JSON.stringify(opts) }),

  // Health & Updates
  getHealth: (opts?: { timeoutMs?: number }) =>
    req<HealthSnapshot>("/api/v1/health", { timeoutMs: opts?.timeoutMs ?? 5_000 }),
  getSystemRuntime: (opts?: { timeoutMs?: number }) =>
    req<SystemRuntimeInfo>("/api/v1/system/runtime", { timeoutMs: opts?.timeoutMs ?? 5_000 }),
  restartSystem: (mode: SystemRestartMode = "auto", reason?: string) =>
    req<SystemRestartResult>("/api/v1/system/restart", {
      method: "POST",
      body: JSON.stringify({ mode, reason }),
      timeoutMs: 15_000,
    }),
  openSystemPath: (target: SystemOpenTarget) =>
    req<SystemOpenResult>("/api/v1/system/open", {
      method: "POST",
      body: JSON.stringify({ target }),
      timeoutMs: 8_000,
    }),
  getFeedbackStatus: (opts?: { timeoutMs?: number }) =>
    req<FeedbackStatus>("/api/v1/feedback/status", {
      timeoutMs: opts?.timeoutMs ?? 15_000,
    }),
  getFeedbackLogSummary: (opts?: { timeoutMs?: number }) =>
    req<{ logSummary: string }>("/api/v1/feedback/log-summary", {
      timeoutMs: opts?.timeoutMs ?? 5_000,
    }),
  getTelemetry: () => req<TelemetryStatus>("/api/v1/telemetry"),
  setTelemetryEnabled: (enabled: boolean) =>
    req<TelemetryStatus>("/api/v1/telemetry", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  getTelemetryPreview: () => req<TelemetryPayload>("/api/v1/telemetry/preview"),
  submitFeedback: (body: FeedbackSubmitRequest) =>
    req<FeedbackSubmitResponse>("/api/v1/feedback/submit", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 60_000,
    }),
  syncFeedbackRecords: (opts?: { force?: boolean; timeoutMs?: number }) =>
    req<FeedbackRecordsSyncResponse>("/api/v1/feedback/records/sync", {
      method: "POST",
      body: JSON.stringify({ force: Boolean(opts?.force) }),
      timeoutMs: opts?.timeoutMs ?? 12_000,
    }),
  removeFeedbackRecords: (body: { url?: string; closedOnly?: boolean }) =>
    req<FeedbackRecordsRemoveResponse>("/api/v1/feedback/records/remove", {
      method: "POST",
      body: JSON.stringify(body),
      timeoutMs: 8_000,
    }),
  getUpdateStatus: () => req<UpdateStatus>("/api/v1/update/status"),
  getChangelog: (
    params?: { from?: string; to?: string; limit?: number; channel?: UpdateChannel },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams();
    if (params?.from) sp.set("from", params.from);
    if (params?.to) sp.set("to", params.to);
    if (params?.limit) sp.set("limit", String(params.limit));
    if (params?.channel) sp.set("channel", params.channel);
    const qs = sp.toString();
    return req<ChangelogResponse>(`/api/v1/update/changelog${qs ? `?${qs}` : ""}`, { signal });
  },
  getAutoCheck: () => req<{ enabled: boolean }>("/api/v1/update/auto-check"),
  setAutoCheck: (enabled: boolean) =>
    req<{ enabled: boolean }>("/api/v1/update/auto-check", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  getUpdateChannel: () => req<{ channel: UpdateChannel }>("/api/v1/update/channel"),
  setUpdateChannel: (channel: UpdateChannel) =>
    req<{ channel: UpdateChannel }>("/api/v1/update/channel", {
      method: "PUT",
      body: JSON.stringify({ channel }),
    }),
  checkUpdate: (automatic = false) =>
    req<UpdateStatus>(automatic ? "/api/v1/update/check?automatic=1" : "/api/v1/update/check", { method: "POST" }),
  applyUpdate: () => req<UpdateStatus>("/api/v1/update/apply", { method: "POST" }),

  // Local CLI Updates
  getCLIUpdates: () => req<CLIUpdateSnapshot>("/api/v1/cli-updates"),
  setCLIUpdateAutoCheck: (enabled: boolean) =>
    req<{ enabled: boolean }>("/api/v1/cli-updates/auto-check", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),
  dismissCLIUpdates: (versions: Record<string, string>) =>
    req<CLIUpdateSnapshot>("/api/v1/cli-updates/dismiss", {
      method: "POST",
      body: JSON.stringify({ versions }),
    }),
  checkCLIUpdates: (force = false) =>
    req<CLIUpdateSnapshot>(force ? "/api/v1/cli-updates/check?force=1" : "/api/v1/cli-updates/check", {
      method: "POST",
    }),
  upgradeCLI: async (id: string, force = false): Promise<CLIUpgradeResult> => {
    const path = `/api/v1/cli-updates/${encodeURIComponent(id)}/upgrade`;
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force }),
    };
    const res = relayClient.isRemoteMode()
      ? await relayClient.request(path, init)
      : await fetch(path, init);
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // ignore non-json
      }
    }
    if (res.status === 409 && parsed.code === "working_topics") {
      return {
        ok: false,
        workingTopics: (parsed.workingTopics as CLIWorkingTopicRef[]) ?? [],
        error: String(
          parsed.error || tr("当前有话题正在使用该 CLI", "Active topics are currently using this CLI"),
        ),
      };
    }
    if (!res.ok) {
      throw new Error(String(parsed.error || text || `HTTP ${res.status}`));
    }
    return { ok: true, snapshot: parsed as unknown as CLIUpdateSnapshot };
  },
  upgradeAllCLIs: (force = false) =>
    req<CLIUpdateSnapshot>("/api/v1/cli-updates/upgrade-all", {
      method: "POST",
      body: JSON.stringify({ force }),
    }),
  installCLI: (id: string) =>
    req<CLIUpdateSnapshot>(`/api/v1/cli-updates/${encodeURIComponent(id)}/install`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  cancelCLIUpdate: (id: string) =>
    req<CLIUpdateSnapshot>(`/api/v1/cli-updates/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // External CLI Plugins
  listPlugins: () => req<{ plugins: PluginInfo[]; revision?: number; dir: string }>("/api/v1/plugins"),
  discoverPlugins: (opts?: { refresh?: boolean; direct?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.refresh) params.set("refresh", "1");
    if (opts?.direct) params.set("direct", "1");
    const qs = params.toString();
    return req<PluginDiscoverResponse>(`/api/v1/plugins/discover${qs ? `?${qs}` : ""}`);
  },
  installPlugin: (body: PluginInstallRequest) =>
    req<PluginInstallResult>("/api/v1/plugins/install", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  checkPluginUpdates: (id?: string) =>
    req<{ updates: PluginUpdateCheckItem[] }>("/api/v1/plugins/check-updates", {
      body: id ? JSON.stringify({ id }) : undefined,
      method: "POST",
    }),
  updatePlugin: (id: string) =>
    req<{ result: PluginUpdateResult; plugin: PluginInfo; plugins: PluginInfo[]; revision?: number }>(
      `/api/v1/plugins/${encodeURIComponent(id)}/update`,
      { method: "POST" },
    ),
  updateAllPlugins: (ids: string[]) =>
    req<{ results: PluginUpdateResult[]; updated: PluginInfo[]; errors?: string[]; plugins: PluginInfo[]; revision?: number }>(
      "/api/v1/plugins/update-all",
      { method: "POST", body: JSON.stringify({ ids }) },
    ),
  togglePlugin: (id: string, enabled: boolean) =>
    req<{ plugin: PluginInfo; plugins: PluginInfo[]; revision?: number }>(
      `/api/v1/plugins/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify({ enabled }) },
    ),
  getPluginSettings: (id: string) =>
    req<PluginSettingsSnapshot>(`/api/v1/plugins/${encodeURIComponent(id)}/settings`),
  savePluginSettings: (id: string, body: PluginSettingsSaveRequest) =>
    req<{ settings: PluginSettingsSnapshot; plugin: PluginInfo; plugins: PluginInfo[]; revision?: number }>(
      `/api/v1/plugins/${encodeURIComponent(id)}/settings`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  testPluginSettings: (id: string, body: PluginSettingsSaveRequest) =>
    req<PluginSettingsTestResult>(
      `/api/v1/plugins/${encodeURIComponent(id)}/settings/test`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  sendPluginViewRequest: (id: string, data: unknown) =>
    req<{ result?: unknown }>(`/api/v1/plugins/${encodeURIComponent(id)}/view-request`, {
      method: "POST",
      body: JSON.stringify({ data }),
    }),
  restartPluginService: (id: string) =>
    req<{ restarted: string; plugins: PluginInfo[]; revision?: number }>(
      `/api/v1/plugins/${encodeURIComponent(id)}/service/restart`,
      { method: "POST" },
    ),
  removePlugin: (id: string) =>
    req<{ removed: string; plugins: PluginInfo[]; revision?: number }>(`/api/v1/plugins/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  reloadPlugins: () =>
    req<{ plugins: PluginInfo[]; revision?: number }>("/api/v1/plugins/reload", { method: "POST" }),

  getCompanion: () => req<CompanionSnapshot>("/api/v1/companion"),
  updateCompanionConfig: (body: {
    mainAgentId?: string;
    autoOrganize?: boolean;
    scanExternalCli?: boolean;
    intervalHours?: number;
    maxProactivePerDay?: number;
    proactiveCooldownHours?: number;
  }) =>
    req<CompanionSnapshot>("/api/v1/companion/config", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  organizeCompanion: (asyncMode = true) =>
    req<CompanionOrganizeResult | { started: boolean }>(
      `/api/v1/companion/organize${asyncMode ? "?async=1" : ""}`,
      { method: "POST" },
    ),
  createCompanionMemory: (body: {
    title: string;
    prompt: string;
    maxChars: number;
    visibleAgents: string[];
    autoUpdate?: boolean;
    syncCli?: boolean;
    content?: string;
  }) =>
    req<CompanionMemory>("/api/v1/companion/memories", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCompanionMemory: (
    id: string,
    body: {
      title?: string;
      prompt?: string;
      maxChars?: number;
      visibleAgents?: string[];
      autoUpdate?: boolean;
      syncCli?: boolean;
      pinned?: boolean;
      expectedVersion?: number;
      content?: string;
      sources?: string[];
    },
  ) =>
    req<CompanionMemory>(`/api/v1/companion/memories/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  getCompanionMemoryHistory: (id: string) =>
    req<CompanionMemoryHistoryView>(
      `/api/v1/companion/memories/${encodeURIComponent(id)}/history`,
    ),
  restoreCompanionMemory: (id: string, body: CompanionMemoryRestoreInput) =>
    req<CompanionMemory>(`/api/v1/companion/memories/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteCompanionMemory: (id: string) =>
    req<{ deleted: boolean; id: string }>(
      `/api/v1/companion/memories/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  createCompanionLoop: (body: {
    title: string;
    desc?: string;
    whenLabel?: string;
    dueAt?: string;
    sourceMemoryId?: string;
    sourceTopicId?: string;
    sourceTopicTitle?: string;
  }) =>
    req<CompanionOpenLoop>("/api/v1/companion/loops", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCompanionLoop: (
    id: string,
    body: {
      title?: string;
      desc?: string;
      whenLabel?: string;
      dueAt?: string;
      status?: "pending" | "done";
      sourceTopicId?: string;
      sourceTopicTitle?: string;
    },
  ) =>
    req<CompanionOpenLoop>(`/api/v1/companion/loops/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteCompanionLoop: (id: string) =>
    req<{ deleted: boolean; id: string }>(
      `/api/v1/companion/loops/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  listCompanionCaptures: (status?: "pending" | "digested", limit = 100) => {
    const qs = new URLSearchParams();
    if (status) qs.set("status", status);
    if (limit > 0) qs.set("limit", String(limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return req<{ captures: CompanionCapture[] }>(`/api/v1/companion/captures${suffix}`);
  },
  createCompanionCapture: (body: {
    url?: string;
    title?: string;
    selection?: string;
    excerpt?: string;
    note?: string;
  }) =>
    req<{ capture: CompanionCapture; deduplicated: boolean }>("/api/v1/companion/captures", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteCompanionCapture: (id: string) =>
    req<{ deleted: boolean; id: string }>(
      `/api/v1/companion/captures/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  clearCompanionGreeting: () =>
    req<CompanionSnapshot>("/api/v1/companion/greeting", { method: "DELETE" }),

  // Shared SQLite commons workspace (strictly read-only)
  getCommonsOverview: () => req<CommonsOverview>("/api/v1/commons/overview"),
  getCommonsTableRows: (
    tableName: string,
    opts?: { q?: string; sort?: string; dir?: "asc" | "desc"; limit?: number; offset?: number },
  ) => {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.sort) qs.set("sort", opts.sort);
    if (opts?.dir) qs.set("dir", opts.dir);
    if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) qs.set("offset", String(opts.offset));
    const tail = qs.toString() ? `?${qs.toString()}` : "";
    return req<CommonsRowsPage>(`/api/v1/commons/tables/${encodeURIComponent(tableName)}/rows${tail}`);
  },
  getCommonsTableRow: (tableName: string, rowid: string) =>
    req<CommonsRowDetail>(
      `/api/v1/commons/tables/${encodeURIComponent(tableName)}/row?rowid=${encodeURIComponent(rowid)}`,
    ),

  // Recurring Schedules
  listSchedules: () =>
    req<{ schedules: Schedule[]; paseoAvailable: PaseoSchedulePreview[] }>("/api/v1/schedules"),
  createSchedule: (
    body: Pick<Schedule, "name" | "cronExpr" | "prompt"> &
      Partial<
        Pick<
          Schedule,
          | "timezone"
          | "checkCmd"
          | "checkTimeoutSec"
          | "agentIds"
          | "projectPaths"
          | "topicMode"
          | "topicId"
          | "freshSession"
          | "silent"
          | "enabled"
        >
      >,
  ) =>
    req<Schedule>("/api/v1/schedules", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSchedule: (
    id: string,
    body: Partial<
      Pick<
        Schedule,
        | "name"
        | "cronExpr"
        | "timezone"
        | "prompt"
        | "checkCmd"
        | "checkTimeoutSec"
        | "agentIds"
        | "projectPaths"
        | "topicMode"
        | "topicId"
        | "freshSession"
        | "silent"
        | "enabled"
      > & { clearError: boolean }
    >,
  ) =>
    req<Schedule>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteSchedule: (id: string) =>
    req<{ deleted: boolean }>(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  runScheduleNow: (id: string, opts?: { skipCheck?: boolean }) =>
    req<{
      schedule: Schedule;
      triggered: boolean;
      checkResult?: ScheduleCheckResult;
      topicId: string;
      messageId: string;
    }>(`/api/v1/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
      body: JSON.stringify({ skipCheck: Boolean(opts?.skipCheck) }),
    }),
  testScheduleCheck: (
    id: string | null,
    body?: {
      checkCmd?: string;
      checkTimeoutSec?: number;
      projectPaths?: string[];
      name?: string;
    },
  ) =>
    req<ScheduleCheckResult>(
      id
        ? `/api/v1/schedules/${encodeURIComponent(id)}/test-check`
        : "/api/v1/schedules/test-check",
      {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      },
    ),
  listScheduleRuns: (id: string) =>
    req<{ runs: ScheduleRunSummary[] }>(`/api/v1/schedules/${encodeURIComponent(id)}/runs`),
  importPaseoSchedules: () =>
    req<{ imported: Schedule[]; skipped: number }>("/api/v1/schedules/import-paseo", {
      method: "POST",
    }),
  previewSchedule: (body: SchedulePreviewRequest, opts?: { signal?: AbortSignal }) =>
    req<SchedulePreviewResponse>("/api/v1/schedules/preview", {
      method: "POST",
      body: JSON.stringify(body),
      signal: opts?.signal,
    }),
};
