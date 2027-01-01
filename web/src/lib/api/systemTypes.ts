import type { Topic, TopicStatus } from "./topicsTypes.ts";

export type SystemRestartMode = "auto" | "now" | "when_idle";

export interface SystemRuntimeInfo {
  version: string;
  os: string;
  pid: number;
  startedAt?: string;
  listenUrl?: string;
  dataDir?: string;
  logPath?: string;
  supportsHotHandover: boolean;
  canRestart: boolean;
  canOpenLocalPaths: boolean;
  pendingIdleRestart?: boolean;
  workingTopics?: string[];
}

export interface SystemRestartResult {
  status: "restarting" | "waiting_idle" | "confirm_required";
  strategy?: "hot_handover" | "planned_restart" | "deferred_idle";
  workingTopics?: string[];
}

export type SystemOpenTarget = "log" | "data_dir";

export interface SystemOpenResult {
  opened: boolean;
  target: SystemOpenTarget;
  path: string;
  fallback?: boolean;
}

export interface ScheduleMeta {
  scheduleId: string;
  scheduleName: string;
  cronExpr?: string;
  manual?: boolean;
  checkOutput?: string;
}

export type ScheduleTopicMode = "reuse" | "new";

export type ScheduleCheckStatus = "" | "matched" | "skipped" | "error";

export interface ScheduleCheckResult {
  status: "matched" | "skipped" | "error";
  exitCode: number;
  stdout?: string;
  stderr?: string;
  summary: string;
  durationMs: number;
  truncated?: boolean;
  timedOut?: boolean;
  workingDir?: string;
}

export interface Schedule {
  id: string;
  name: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  checkCmd?: string;
  checkTimeoutSec?: number;
  agentIds: string[];
  projectPaths: string[];
  topicMode: ScheduleTopicMode;
  topicId?: string;
  freshSession: boolean;
  silent: boolean;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus?: string; // "" | "running" | "ok" | "interrupted" | "error"
  lastError?: string;
  lastTopicId?: string;
  lastCheckAt?: string;
  lastCheckStatus?: ScheduleCheckStatus;
  lastCheckSummary?: string;
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaseoSchedulePreview {
  paseoId: string;
  name: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  projectPaths?: string[];
  agentIds?: string[];
  enabled: boolean;
  alreadyImported: boolean;
}

export interface SchedulePreviewRequest {
  cronExpr: string;
  timezone: string;
}

export interface SchedulePreviewResponse {
  timezone: string;
  nextRuns: string[];
}

export interface ScheduleRunSummary {
  messageId: string;
  topicId: string;
  topicTitle: string;
  topicStatus: TopicStatus;
  manual?: boolean;
  status: "running" | "ok" | "interrupted" | "error";
  summary: string;
  triggeredAt: string;
}

export interface CompanionDraftGreeting {
  text: string;
  agentId?: string;
  agentName?: string;
  updatedAt: string;
  expiresAt?: string;
}

export interface CompanionConfig {
  mainAgentId: string;
  topicId: string;
  autoOrganize: boolean;
  scanExternalCli?: boolean;
  intervalHours: number;
  maxProactivePerDay: number;
  proactiveCooldownHours: number;
  lastOrganizedAt?: string;
  lastScannedCreatedAt?: string;
  lastExternalCliScannedAt?: string;
  lastOrganizeSummary?: string;
  lastOrganizeError?: string;
  lastOrganizeErrorDetail?: string;
  proactiveDay?: string;
  proactiveSentToday: number;
  lastProactiveAt?: string;
  recentlyUpdatedIds: string[];
  greeting?: CompanionDraftGreeting | null;
}

/** One finished organize pass; `at` is when it finished. */
export interface CompanionOrganizeRun {
  at: string;
  memoryIds?: string[];
  profileIds?: string[];
  loopsAdded?: number;
  loopsUpdated?: number;
  loopsClosed?: number;
  captures?: number;
}

export interface CompanionMemorySnapshot {
  version: number;
  savedAt: string;
  reason?: string;
  content: string;
  sources?: string[];
}

export interface CompanionMemoryHistoryView {
  id: string;
  version: number;
  pinned: boolean;
  history: CompanionMemorySnapshot[];
}

export interface CompanionMemoryRestoreInput {
  snapshotVersion: number;
  expectedVersion: number;
}

export interface CompanionMemory {
  id: string;
  title: string;
  prompt: string;
  maxChars: number;
  visibleAgents: string[];
  autoUpdate: boolean;
  syncCli: boolean;
  pinned?: boolean;
  version?: number;
  content: string;
  sources: string[];
  updatedAt?: string;
  sortOrder: number;
}

export interface CompanionOpenLoop {
  id: string;
  title: string;
  desc: string;
  whenLabel: string;
  dueAt?: string;
  status: "pending" | "done";
  sourceMemoryId?: string;
  sourceTopicId?: string;
  sourceTopicTitle?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CompanionCapture {
  id: string;
  kind: "page" | "selection" | "note";
  source: string;
  url?: string;
  title?: string;
  selection?: string;
  excerpt?: string;
  note?: string;
  status: "pending" | "digested";
  createdAt: string;
  digestedAt?: string;
  truncated?: boolean;
}

export interface CompanionSnapshot {
  config: CompanionConfig;
  organizing: boolean;
  memories: CompanionMemory[];
  loops: CompanionOpenLoop[];
  pendingCaptures?: number;
}

export interface CompanionOrganizeResult {
  ran: boolean;
  skipped?: boolean;
  skipReason?: string;
  scannedTopics: number;
  scannedMessages: number;
  digestedCaptures?: number;
  scannedExternalCli?: number;
  updatedIds: string[];
  updatedProfileIds?: string[];
  loopsAdded?: number;
  loopsUpdated?: number;
  loopsClosed?: number;
  hasMore?: boolean;
  proactiveSent: boolean;
  summary: string;
  error?: string;
}

export interface PluginSettingOption {
  value: string;
  label?: string;
}

export type PluginSettingPrimitive = string | boolean;
export type PluginSettingListItem = Record<string, PluginSettingPrimitive>;
export type PluginSettingValue = PluginSettingPrimitive | PluginSettingListItem[];

export interface PluginSettingField {
  key: string;
  label: string;
  type: "text" | "secret" | "boolean" | "select" | "agent" | "list";
  required?: boolean;
  description?: string;
  placeholder?: string;
  default?: string | boolean;
  options?: PluginSettingOption[];
  monospace?: boolean;
  itemLabel?: string;
  itemFields?: PluginSettingField[];
}

export interface PluginServiceStatus {
  state: "stopped" | "starting" | "running" | "backoff" | "error" | string;
  pid?: number;
  restarts?: number;
  startedAt?: string;
  stoppedAt?: string;
  lastError?: string;
  message?: string;
}

export interface PluginSettingsSnapshot {
  pluginId: string;
  fields: PluginSettingField[];
  values: Record<string, PluginSettingValue>;
  secrets?: Record<string, string>;
  missing?: string[];
  configured: boolean;
  canTest: boolean;
  updatedAt?: string;
}

export interface PluginSettingsSaveRequest {
  values: Record<string, PluginSettingValue>;
  clearSecrets?: string[];
}

export interface PluginSettingsTestResult {
  ok: boolean;
  message?: string;
  latencyMs: number;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  kind: string;
  color?: string;
  iconUrl?: string;
  avatarUrl?: string;
  enabled: boolean;
  status: "active" | "disabled" | "builtin" | "error" | string;
  supersededByBuiltin?: boolean;
  error?: string;
  sourceType: "git" | "archive" | "local" | "manual" | string;
  source?: string;
  subpath?: string;
  ref?: string;
  commit?: string;
  installedAt?: string;
  updatedAt?: string;
  dir: string;
  hasHook: boolean;
  hookActions?: string[];
  hasService?: boolean;
  hasSpeech?: boolean;
  service?: PluginServiceStatus;
  capabilities?: string[];
  settings?: PluginSettingField[];
  settingsConfigured?: boolean;
  settingsMissing?: string[];
  canTestSettings?: boolean;
  theme?: {
    apiVersion: number;
    wallpaper?: boolean;
    compactNavigation?: boolean;
    workbenchLabel?: boolean;
  };
  uiSlots?: { slot: string; entry: string; title?: string }[];
  contentProviders?: {
    extensions: string[];
    entry: string;
    title?: string;
    saveCopy?: {
      enabled?: boolean;
      extensions?: string[];
      mimeTypes?: Record<string, string>;
    };
  }[];
}

export interface PluginInstallRequest {
  source: string;
  subpath?: string;
  ref?: string;
  only?: string[];
}

export interface PluginInstallResult {
  installed: PluginInfo[];
  skipped?: string[];
  plugins: PluginInfo[];
  revision?: number;
}

export interface PluginSourceAuthHint {
  authRequired?: boolean;
  authPluginId?: string;
  authSourceId?: string;
  authSourceName?: string;
  authLabel?: string;
  canBrowserAuth?: boolean;
}

export interface PluginUpdateResult extends PluginSourceAuthHint {
  id: string;
  name: string;
  status: "updated" | "unchanged" | "failed";
  changeType?: "version" | "content" | "none";
  currentVersion: string;
  latestVersion?: string;
  currentCommit?: string;
  latestCommit?: string;
  error?: string;
}

export interface PluginUpdateCheckItem extends PluginSourceAuthHint {
  checkable: boolean;
  changeType: "version" | "content" | "none";
  id: string;
  currentVersion: string;
  currentCommit?: string;
  latestVersion?: string;
  latestCommit?: string;
  updateAvailable: boolean;
  sourceType: string;
  source?: string;
  error?: string;
}

export interface DiscoveredPlugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  kind: string;
  color?: string;
  iconUrl?: string;
  repo: string;
  repoUrl: string;
  source: string;
  subpath?: string;
  defaultBranch?: string;
  owner?: string;
  ownerAvatar?: string;
  stars: number;
  license?: string;
  pushedAt?: string;
  official?: boolean;
  sourceId?: string;
  sourceName?: string;
  sourceBadge?: string;
  hasHook?: boolean;
  hookActions?: string[];
  capabilities?: string[];
  installed?: boolean;
  installedVersion?: string;
}

export interface DiscoverSourceStatus {
  id: string;
  name: string;
  badge?: string;
  count: number;
  error?: string;
  official?: boolean;
  authRequired?: boolean;
  authLabel?: string;
  authMessage?: string;
  authPluginId?: string;
  canBrowserAuth?: boolean;
}

export interface PluginDiscoverResponse {
  topic: string;
  source: "catalog" | "github" | "cache" | "merged" | string;
  updatedAt?: string;
  stale?: boolean;
  error?: string;
  sources?: DiscoverSourceStatus[];
  plugins: DiscoveredPlugin[];
}

export interface CLIWorkingTopicRef {
  topicId: string;
  title: string;
  agentId?: string;
  agentName?: string;
}

export interface CLIInstallCapability {
  canInstall: boolean;
  method?: string;
  methodLabel?: string;
  source?: string;
  command?: string;
  terminalLabel?: string;
  url?: string;
  urlLabel?: string;
  missingPrereq?: string;
  prereqUrl?: string;
  note?: string;
}

export interface CLIUpdateStatus {
  id: string;
  label: string;
  binary: string;
  color?: string;
  iconUrl?: string;
  installed: boolean;
  path?: string;
  realPath?: string;
  version?: string;
  latest?: string;
  updateAvailable: boolean;
  via?: string;
  viaLabel?: string;
  command?: string;
  installHint?: string;
  install?: CLIInstallCapability;
  state: "idle" | "installing" | "updating" | "verifying" | "error";
  step?: string;
  progress?: number;
  error?: string;
  errorOutput?: string;
  workingTopics?: CLIWorkingTopicRef[];
  checkedAt?: string;
}

export interface CLIUpdateBatchFailure {
  id: string;
  label: string;
  error: string;
}

export interface CLIUpdateBatchStatus {
  running: boolean;
  total: number;
  done: number;
  currentId?: string;
  currentLabel?: string;
  changed?: string[];
  skipped?: string[];
  failed?: CLIUpdateBatchFailure[];
  finishedAt?: string;
}

export interface CLIUpdateSnapshot {
  revision?: number;
  clis: CLIUpdateStatus[];
  checking: boolean;
  updatableCount: number;
  checkedAt?: string;
  batch?: CLIUpdateBatchStatus;
  autoCheck: boolean;
  dismissedVersions?: Record<string, string>;
}

export type CLIUpgradeResult =
  | { ok: true; snapshot: CLIUpdateSnapshot }
  | { ok: false; workingTopics: CLIWorkingTopicRef[]; error: string };

export interface HealthSnapshot {
  status: string;
  adapters: string[];
  version?: string;
  os?: string;
  remoteDevicesDisabled?: boolean;
  publicRelayDisabled?: boolean;
}

export interface LegacySource {
  rootDir: string;
  activeDir: string;
  catCafeDir: string;
  kind: string;
  epoch: number;
  counts: {
    cats: number;
    providers: number;
    skills: number;
    skillsOptional?: number;
    skillsSkipped?: number;
    mcps?: number;
    mcpsOptional?: number;
    mcpsSkipped?: number;
    memories: number;
    transcripts: number;
  };
}

export interface LegacyDetectResponse {
  found: boolean;
  dismissed: boolean;
  lastTopicId?: string;
  activeSource: LegacySource | null;
  candidates: LegacySource[];
}

export interface StartLegacyMigrationResponse {
  topic: Topic;
  source: LegacySource;
}

export interface BranchResult {
  branchStatus?: "kept" | "deleted";
  branchReason?: "keep_branch" | "in_use" | "protected" | "changed_or_failed";
}
export interface PRHint {
  prVerifyHint?: "gh_missing" | "auth_required" | "unavailable";
  prUnverifiedCount?: number;
}
export interface WorktreeCleanupResult extends BranchResult {
  pathExists?: boolean;
  path: string;
  removed: boolean;
  reason?: string;
  file?: string;
  pid?: number;
  process?: string;
  probeUnavailable?: boolean;
  topicId?: string;
  agentIds?: string[];
}

export type StorageSizeState = "complete" | "partial" | "unmeasured";
export type StorageScanScope = "" | "worktrees" | "untracked" | "build" | "clowder" | "cli" | "all";
export type StorageTruncatedReason = "file_limit" | "timeout" | "";

export interface StorageGroupMeta {
  scannedAt?: string;
  cached?: boolean;
  truncated?: boolean;
  truncatedReason?: StorageTruncatedReason;
  completeCount: number;
  totalCount: number;
}

export interface StorageEntry {
  pathExists?: boolean;
  prNumber?: number;
  pr?: { number: number; state: "OPEN" | "MERGED" | "CLOSED"; different?: boolean };
  worktreeStatus?: { count: number; changes?: { path: string; kind: string }[]; ignored?: string[]; noDiff?: boolean };
  sizeState?: StorageSizeState;
  orphan?: boolean;
  cached?: boolean;
  repoName?: string;
  repoPath?: string;
  group: "clowder" | "build" | "worktrees" | "cli" | "untracked";
  path: string;
  category: string;
  name: string;
  bytes: number;
  files: number;
  dirs: number;
  unreadableCount: number;
  skippedCount: number;
  cleanKind: string;
  modTime?: number;
  unreferenced?: string;
  detached?: boolean;
  projectId: string;
  lifecycle: string;
  topicId: string;
  agentIds: string[] | null;
  topChildren: { name: string; bytes: number; sizeState?: StorageSizeState }[] | null;
}

export interface CleanupProgress {
  phase: "checking" | "removing" | "diagnosing";
  total: number;
  completed: number;
  removed: number;
  skipped: number;
  stopping?: boolean;
  currentPath?: string;
}

export interface StorageScanProgress {
  current?: string;
  scope?: StorageScanScope;
  full?: boolean;
  files: number;
  bytes: number;
}

export interface StorageSnapshot extends PRHint {
  cleanup?: CleanupProgress;
  worktreeCheckFailed?: boolean;
  status: "idle" | "scanning" | "done" | "canceled" | "error";
  current: string;
  error: string;
  bytes: number;
  files: number;
  dirs: number;
  skippedCount: number;
  unreadableCount: number;
  truncated: boolean;
  truncatedReason?: StorageTruncatedReason;
  cleanBytes: number;
  scannedAt?: string;
  cached?: boolean;
  scan?: StorageScanProgress;
  groups?: Record<string, StorageGroupMeta>;
  entries: StorageEntry[] | null;
  volumes: { name: string; free: number; total: number }[] | null;
}

export interface CommonsColumn {
  name: string;
  type: string;
  notNull: boolean;
  pk: boolean;
  defaultValue?: string;
}

export interface CommonsTableSummary {
  name: string;
  type: "table" | "view";
  rowCount: number;
  columns: CommonsColumn[];
  ddl: string;
  hasRowId: boolean;
  error?: string;
}

export interface CommonsOverview {
  exists: boolean;
  path: string;
  sizeBytes: number;
  updatedAt?: string;
  tables: CommonsTableSummary[];
}

export interface CommonsCell {
  value: string | number | boolean | null;
  isBlob?: boolean;
  blobBytes?: number;
  truncated?: boolean;
  charCount?: number;
}

export interface CommonsRow {
  rowKey: string;
  cells: CommonsCell[];
}

export interface CommonsRowsPage {
  table: string;
  type: "table" | "view";
  hasRowId: boolean;
  columns: CommonsColumn[];
  rows: CommonsRow[];
  totalRows: number;
  tableRows: number;
  limit: number;
  offset: number;
}

export interface CommonsRowDetail {
  table: string;
  rowKey: string;
  columns: CommonsColumn[];
  cells: CommonsCell[];
}

export interface TelemetryStatus {
  enabled: boolean;
  effectiveEnabled: boolean;
  envDisabled?: boolean;
  envDisabledReason?: string;
  policyDisabled?: boolean;
  devSuppressed?: boolean;
  lastSentAt?: string;
}

export interface TelemetryStats {
  topicsTotal: number;
  activeTopics24h: number;
  projectsTotal: number;
  agentsTotal: number;
  messagesTotal: number;
  agentTurns24h: number;
  tokensTotal: number;
  tokens24h: number;
  inputTokens24h: number;
  outputTokens24h: number;
  cacheReadTokens24h: number;
  cliTokens24h?: Record<string, number>;
}

export interface TelemetryPayload {
  schemaVersion: number;
  installId: string;
  version: string;
  os: string;
  arch: string;
  mode: string;
  locale: string;
  enabledClis: string[];
  stats: TelemetryStats;
}
