import type { ScheduleMeta } from "./systemTypes.ts";
import type { WorkCardRef } from "./works.ts";

export type UIStyle = "catcafe" | "minimal";
export type LocalePref = "auto" | "zh-CN" | "en";
export type Locale = "zh-CN" | "en";

export interface CatCafePreset {
  adapter: string;
  nickname: string;
  nicknameZh?: string;
  nicknameEn?: string;
  breed: string;
  breedEn?: string;
  minimalName: string;
  avatar: string;
  accentColor: string;
}

export interface UserProfile {
  name: string;
  avatar: string;
}

export interface UIStyleSnapshot {
  style: UIStyle;
  locale?: LocalePref;
  resolvedLocale?: Locale;
  presets: CatCafePreset[];
  agents?: Agent[];
  userProfile?: UserProfile;
}

export interface RoleTemplate {
  id: string;
  label: string;
  shortLabel: string;
  summary: string;
  strengths: string;
  cautions: string;
  personality: string;
}

export interface AgentTemplatesCatalog {
  locale: Locale;
  style: UIStyle;
  roles: RoleTemplate[];
  adapters: string[];
}

export interface AgentProfile {
  summary: string;
  strengths: string;
  cautions: string;
  personality: string;
  moments: string;
  autoUpdate: boolean;
  sources: string[];
  updatedAt?: string;
  version?: number;
  pinnedFields?: string[];
}

export interface AgentProfileSnapshot {
  version: number;
  savedAt: string;
  reason?: string;
  summary: string;
  strengths: string;
  cautions: string;
  personality?: string;
  moments?: string;
  sources: string[];
}

export interface AgentProfileHistoryView {
  agentId: string;
  version: number;
  pinnedFields?: string[];
  history: AgentProfileSnapshot[];
}

export interface AgentProfileRestoreInput {
  snapshotVersion: number;
  expectedVersion: number;
  field?: string;
  reason?: string;
}

export interface AgentProfilePatch {
  summary?: string;
  strengths?: string;
  cautions?: string;
  personality?: string;
  moments?: string;
  autoUpdate?: boolean;
  sources?: string[];
  pinnedFields?: string[];
  expectedVersion?: number;
  clear?: boolean;
}

export interface Agent {
  id: string;
  name: string;
  displayName: string;
  customName?: boolean;
  avatar: string;
  color: string;
  adapter: "claude" | "codex" | "antigravity" | "pi" | "kimi" | "opencode" | "deepseek" | "grok" | "devin" | "gemini" | "copilot" | "cursor" | "qwen" | "codebuddy" | "trae" | "codearts" | "mock" | string;
  accountId?: string;
  model: string;
  reasoningEffort: string;
  codexServiceTier?: "" | "default" | "priority";
  aliases: string[];
  profile?: AgentProfile;
  available: boolean;
  runtimeUnavailable?: boolean;
  runtimeUnavailableReason?: string;
  quotaExhausted?: boolean;
  quotaResetAt?: string;
  quotaExhaustedReason?: string;
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
}

/** True when an agent is both user-enabled and ready at runtime (CLI installed + valid credentials/subscription). */
export function isAgentReady(a: Pick<Agent, "available" | "runtimeUnavailable">): boolean {
  return Boolean(a.available) && !a.runtimeUnavailable;
}

export type GroupChanges = {
  order?: string[];
  expectedOrder?: string[];
  addGroups?: string[];
  removeGroups?: string[];
  assignments?: { topicId: string; groupName: string; expectedGroupName?: string }[];
};
export interface GroupResult {
  source?: "auto";
  project: Project;
  updatedTopics: { topicId: string; groupName: string }[];
  previous: GroupChanges;
}

export interface Project {
  autoGroupEnabled?: boolean;
  topicGroups?: string[];
  id: string;
  name: string;
  path: string;
  createdAt: string;
}

export type TopicStatus = "idle" | "working" | "needs_reply" | "error";

export const COMPANION_TOPIC_EXTERNAL_KEY = "clowder:companion:daily";
export const FRIEND_TOPIC_EXTERNAL_KEY_PREFIX = "clowder:friend:";
export const GROUP_TOPIC_EXTERNAL_KEY_PREFIX = "clowder:group:";

export interface Topic {
  groupName?: string;
  id: string;
  title: string;
  externalKey?: string;
  scheduleId?: string;
  status: TopicStatus;
  statusNote: string;
  needsReplyNote?: string;
  attentionMessageId?: string;
  attentionAgentId?: string;
  attentionAt?: string;
  lastReadSeq: number;
  unreadCount: number;
  leadAgentId: string;
  endlessMode?: boolean;
  endlessRounds?: number;
  endlessGoal?: string;
  endlessGoalSource?: "agent" | "manual" | "";
  projects: Project[];
  isSubtopic?: boolean;
  sourceTopicId?: string;
  sourceMessageId?: string;
  spawnDepth?: number;
  returnTopicId?: string;
  returnAgentId?: string;
  preferredAgentIds: string[];
  agentEfforts?: Record<string, string>;
  participantAgentIds?: string[];
  activeAgentIds?: string[];
  pinned: boolean;
  sortOrder?: number;
  archived: boolean;
  archivedAt?: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
}

/** True when a topic is the singleton daily companion conversation. */
export function isCompanionDailyTopic(
  topic: Pick<Topic, "id" | "externalKey"> | null | undefined,
  companionTopicId?: string | null,
): boolean {
  if (!topic) return false;
  if (topic.externalKey?.trim() === COMPANION_TOPIC_EXTERNAL_KEY) return true;
  const cid = companionTopicId?.trim();
  return Boolean(cid && topic.id === cid);
}

/** True when a topic is a dedicated cross-machine cat-friend conversation topic. */
export function isFriendTopic(
  topic: Pick<Topic, "externalKey"> | null | undefined,
): boolean {
  const key = topic?.externalKey?.trim() ?? "";
  return key.startsWith(FRIEND_TOPIC_EXTERNAL_KEY_PREFIX) || key.startsWith("friend:");
}

export interface TopicRelation {
  topic: Topic;
  role: "parent" | "child" | "sibling";
}

export interface SpawnSubtopicRequest {
  sourceMessageId?: string;
  title?: string;
  autoTitle?: boolean;
  targets?: string[];
  thenNotify?: string;
  prompt?: string;
}

export interface SpawnSubtopicResult {
  topic: Topic;
  wokeTargets?: string[];
}

export interface ArchiveSubtreeResult {
  archivedIds: string[];
}

export interface ToolImage {
  url: string;
  name?: string;
  path?: string;
  mimeType?: string;
  size?: number;
}

export interface ToolEvent {
  id: string;
  type: "thinking" | "tool_use" | "tool_result" | "steer";
  toolName: string;
  input?: string;
  output?: string;
  status?: string;
  exitCode?: number;
  durationMs?: number;
  textOffset?: number;
  refMessageId?: string;
  images?: ToolImage[];
  timestamp: string;
}

export interface ActiveAgentState {
  agentId: string;
  messageId?: string;
  activity?: string;
  startedAt?: string;
  lastEventAt?: string;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  model?: string;
  requestedModel?: string;
  reasoningEffort?: string;
  requestedEffort?: string;
  effortSource?: "turn" | "topic" | "agent" | "default" | string;
  adapter?: string;
  account?: string;
  durationMs?: number;
  ttftMs?: number;
  toolCalls?: number;
}

export interface ActionDispatch {
  target: string;
  goal?: string;
  effort?: string;
}

export interface ActionIntent {
  action: "handoff" | "parallel" | "done";
  targets?: string[];
  goal?: string;
  thenNotify?: string;
  effort?: string;
  title?: string;
  dispatches?: ActionDispatch[];
}

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  path?: string;
  isImage?: boolean;
  isSticker?: boolean;
  isText?: boolean;
  lines?: number;
  url?: string;
}

export interface TopicFileSearchHit {
  projectName: string;
  relPath: string;
  path: string;
  isDir: boolean;
}

export type EventMode = "wake" | "record" | "notify";

export interface EventMeta {
  sourceId: string;
  sourceName?: string;
  eventType?: string;
  title?: string;
  url?: string;
  externalId?: string;
  topicKey?: string;
  mode?: EventMode;
  local?: boolean;
}

export interface IngressSource {
  id: string;
  name: string;
  tokenPrefix?: string;
  hasToken: boolean;
  hasHmacSecret: boolean;
  defaultProjectId?: string;
  defaultTopicId?: string;
  defaultTargets?: string[];
  defaultMode: EventMode;
  maxWakesPerHour: number;
  enabled: boolean;
  lastEventAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MessageQuote {
  messageId?: string;
  groupMsgId?: string;
  seq?: number;
  senderKind?: "human" | "cat" | "agent" | "system" | "event" | "schedule" | "";
  senderDeviceId?: string;
  senderName?: string;
  catName?: string;
  snippet?: string;
  attKind?: "image" | "sticker" | "file" | "";
}

export interface Message {
  id: string;
  topicId: string;
  seq: number;
  channel?: "public" | "dm";
  senderType: "user" | "agent" | "system" | "event" | "schedule";
  senderName?: string;
  agentId?: string;
  recipientAgentId?: string;
  peerTopicId?: string;
  peerTopicTitle?: string;
  peerDirection?: "in" | "out" | "";
  content: string;
  attachments?: Attachment[];
  quote?: MessageQuote;
  thinking?: string;
  toolEvents?: ToolEvent[];
  toolEventsSlimmed?: boolean;
  action?: ActionIntent;
  approvalId?: string;
  workRef?: WorkCardRef;
  workRefs?: WorkCardRef[];
  eventMeta?: EventMeta;
  scheduleMeta?: ScheduleMeta;
  routingNote?: string;
  pingReason?: string;
  status: "streaming" | "complete" | "error" | "interrupted";
  streamRev?: number;
  triggerMessageId?: string;
  hopDepth?: number;
  usage?: Usage;
  errorText?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ApprovalPreviewRow {
  tone?: "risk";
  label: string;
  value: string;
  mono?: boolean;
}

export interface ApprovalOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface ApprovalResolveBody {
  decision: ApprovalResolveDecision;
  option?: string;
  reason?: string;
  attention?: { visibleMs: number; workOpened: boolean };
}

export type ApprovalResolveDecision = "approve" | "reject" | "choose" | "steer" | "skip";

export interface Approval {
  id: string;
  topicId: string;
  topicTitle?: string;
  sourceMessageId?: string;
  cardMessageId?: string;
  agentId?: string;
  agentName?: string;
  kind: "decision" | "action";
  actionType: string;
  actionLabel?: string;
  title: string;
  summary?: string;
  payloadJson?: string;
  preview?: ApprovalPreviewRow[];
  options?: ApprovalOption[];
  allowNote: boolean;
  status: "pending" | "approved" | "steered" | "skipped" | "rejected" | "canceled";
  chosenOption?: string;
  decisionReason?: string;
  decidedBy?: string;
  decidedAt?: string;
  execStatus: "none" | "succeeded" | "failed";
  execResultJson?: string;
  execSummary?: string;
  execError?: string;
  /**
   * Server-derived: true when this approved-but-failed card may be reopened for
   * "review latest & re-confirm" (evolution.apply version conflicts only). Clients must use
   * this flag rather than inferring reopenability from execStatus/execError.
   */
  reopenable?: boolean;
  wakePolicy: "always" | "on_reject" | "never";
  createdAt: string;
  updatedAt: string;
}

export interface InboxSnapshot {
  pendingApprovals: Approval[];
  handledApprovals: Approval[];
  attentionTopics: Topic[];
}

export interface ElevateSessionInfo {
  topicId: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  remainingSec: number;
  commandCount: number;
}

export interface ElevateSessionResponse {
  supported: boolean;
  active: boolean;
  session?: ElevateSessionInfo;
  sessions?: ElevateSessionInfo[];
}

export interface ElevateSessionEvent {
  topicId: string;
  active: boolean;
  session?: ElevateSessionInfo;
}

export interface WindowsElevateExecResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  durationMs: number;
  sessionGranted?: boolean;
  sessionReused?: boolean;
  sessionExpiresAt?: string;
}

export interface EvolutionPayload {
  fields?: string[];
  changes?: Record<string, string>;
  bases?: Record<string, string>;
  targetType: "memory" | "profile" | string;
  targetId: string;
  field?: string;
  baseVersion: number;
  baseText?: string;
  afterText: string;
  sources?: string[];
  delete?: boolean;
  evidence?: { topicId?: string; messageId?: string }[];
}
export interface EvolutionExecResult {
  targetType: string;
  targetId: string;
  field?: string;
  beforeSnapshotVersion: number;
  afterVersion: number;
  beforeEmpty?: boolean;
  deleted?: boolean;
  undone?: boolean;
  undoVersion?: number;
}
export interface EvolutionEvidenceDetail {
  topicId?: string;
  topicTitle?: string;
  messageId: string;
  senderType?: string;
  senderName?: string;
  agentId?: string;
  createdAt?: string;
  snippet?: string;
  missing?: boolean;
}
export interface EvolutionDetailResponse {
  currentFields?: Record<string, string>;
  profileConflict?: boolean;
  approval: Approval;
  payload: EvolutionPayload;
  targetLabel?: string;
  targetMissing?: boolean;
  currentVersion?: number;
  currentText?: string;
  execResult?: EvolutionExecResult;
  undoable: boolean;
  undoBlockedReason?: string;
  evidenceDetails?: EvolutionEvidenceDetail[];
}
export interface EvolutionUndoResult {
  approval: Approval;
  undoVersion: number;
}
/** Structured conflict returned by 409 responses (resolve/create/reopen) for evolution cards. */
export interface ApprovalPreflightConflict {
  code: string;
  message?: string;
  targetType?: string;
  targetId?: string;
  field?: string;
  expectedVersion?: number;
  currentVersion?: number;
  currentContent?: string;
  /** True when the card is approved+failed and must be reopened before re-confirming. */
  reopenable?: boolean;
}
export interface EvolutionReopenResult {
  approval: Approval;
  conflict: ApprovalPreflightConflict | null;
}

export interface TopicAutoPinConfig {
  enabled: boolean;
}

export interface TopicAutoArchiveStatus {
  enabled: boolean;
  days: number;
  eligibleCount: number;
}

export interface TopicAutoArchiveSweepResult {
  archivedCount: number;
  archivedIds: string[];
  eligibleCount: number;
}

export interface RoutingDecision {
  targetAgentIds: string[];
  steeredAgentIds?: string[];
  interruptedAgentIds?: string[];
  mode: "execute" | "ideate";
  critique: boolean;
  explicit: boolean;
  layer: string;
  reason?: string;
}

export interface ModelOption {
  serviceTiers?: string[];
  resolvedModel?: string;
  id: string;
  label?: string;
  group?: string;
  description?: string;
  isDefault?: boolean;
  effortLevels?: string[];
  defaultEffort?: string;
}

export interface AuthMethodSpec {
  id: string;
  label: string;
  command?: string;
}

export interface LoginFlowSnapshot {
  flowId: string;
  adapter: string;
  label: string;
  method: string;
  methodLabel: string;
  methods?: AuthMethodSpec[];
  status: "starting" | "waiting" | "succeeded" | "failed" | "cancelled";
  authUrl?: string;
  browserLaunched?: boolean;
  userCode?: string;
  acceptsInput?: boolean;
  account?: string;
  output?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface AuthRequiredEvent {
  topicId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  adapter: string;
  error?: string;
}

export interface DetectedHarness {
  id: string;
  label: string;
  binary: string;
  color?: string;
  iconUrl?: string;
  source?: "builtin" | "plugin" | string;
  pluginId?: string;
  pluginVersion?: string;
  supportsSteer?: boolean;
  installed: boolean;
  path?: string;
  version?: string;
  models: string[];
  modelOptions?: ModelOption[];
  modelsSource?: "live" | "fallback" | string;
  defaultModel?: string;
  defaultModelLabel?: string;
  defaultEffortLevels?: string[];
  defaultEffort?: string;
  authStatus?: "logged_in" | "logged_out" | "unknown" | string;
  authAccount?: string;
  authDetail?: string;
  authProvider?: string;
  canLogin?: boolean;
  loginMethods?: AuthMethodSpec[];
  loginManualHint?: string;
}

export interface TopicSearchHit {
  topicId: string;
  title: string;
  matchedOldTitle?: string;
  status: TopicStatus;
  archived?: boolean;
  projects?: Project[];
  updatedAt: string;
}

export interface MessageSearchHit {
  topicId: string;
  topicTitle: string;
  archived?: boolean;
  projects?: Project[];
  messageId: string;
  seq: number;
  channel?: "public" | "dm";
  senderType: "user" | "agent" | "system" | "event" | "schedule";
  senderName?: string;
  agentId?: string;
  recipientAgentId?: string;
  snippet: string;
  topicHitCount?: number;
  createdAt: string;
}

export interface WorkSearchHit {
  workId: string;
  slug: string;
  title: string;
  kind: string;
  version: number;
  topicId?: string;
  topicTitle?: string;
  projectName?: string;
  archived?: boolean;
  updatedAt: string;
}

export interface SearchResult {
  query: string;
  topics: TopicSearchHit[];
  messages: MessageSearchHit[];
  works?: WorkSearchHit[];
  hasMoreMessages?: boolean;
  speakers?: TopicSpeaker[];
}

export interface TopicSpeaker {
  agentId: string;
  senderName?: string;
  lastSeq: number;
}

export type DeliveryMode = "auto" | "queue" | "steer" | "interrupt";
export type QueueSourceType = "user" | "event" | "schedule" | "handoff" | "system";
export type DispatchTargetMode = "now" | "steer" | "interrupt" | "keep";

export interface QueueEntry {
  id: string;
  topicId: string;
  sourceType: QueueSourceType;
  sourceMessageId?: string;
  senderName?: string;
  content: string;
  attachments?: Attachment[];
  quote?: MessageQuote;
  pendingTargets: string[];
  mode?: string;
  critique?: boolean;
  handoffGoal?: string;
  routingNote?: string;
  hopDepth?: number;
  thenNotify?: string;
  priority: number;
  manualPosition?: number;
  createdAt: string;
  canRecall: boolean;
}

export interface TopicQueueSnapshot {
  topicId: string;
  revision: number;
  paused: boolean;
  pauseReason?: string;
  items: QueueEntry[];
  activeAgentIds: string[];
  steerableAgents?: Record<string, boolean>;
}

export interface DispatchTargetAction {
  agentId: string;
  mode: DispatchTargetMode;
}

export interface DispatchQueueResult {
  queue: TopicQueueSnapshot;
  message?: Message;
  steeredAgentIds?: string[];
  interruptedAgentIds?: string[];
  startedAgentIds?: string[];
  skippedAgentIds?: string[];
}

export interface DeleteQueueResult {
  queue: TopicQueueSnapshot;
  recalled?: {
    content: string;
    attachments?: Attachment[];
    quote?: MessageQuote;
  };
}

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
