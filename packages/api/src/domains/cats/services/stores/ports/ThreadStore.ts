/**
 * Thread Store
 * 对话管理：创建、查询、参与者追踪
 *
 * 内存实现，Map-based + LRU 淘汰。
 * Phase 3.3 可扩展 Redis 版本。
 */

import type {
  CatId,
  CliEffortPreset,
  CodexSpeedValue,
  DeclaredWorkMode,
  ThreadKind,
  ThreadMemberNextEffort,
  ThreadPhase,
} from '@cat-cafe/shared';
import {
  applyWatcherThreadControlPatch,
  generateThreadId,
  normalizeThreadGoalObjective,
  parseWatcherThreadControl,
} from '@cat-cafe/shared';
import { type OwnedThreadSeed, ownedThreadFromSeed, requireOwnedThread } from './OwnedThreadSeed.js';
import type { StoreReadOptions } from './StoreReadOptions.js';
import { throwIfStoreReadAborted } from './StoreReadOptions.js';
import { mergeThreadRoadmap, type RoadmapMutation, type ThreadRoadmap, threadRoadmapSchema } from './ThreadRoadmap.js';
import { noteThreadExecutionSettingsWrite } from './thread-execution-settings.js';

/** Default thread ID for the lobby (backwards-compatible single-thread mode) */
export const DEFAULT_THREAD_ID = 'default';

/** Stable, user-scoped identity for a first-run thread retry. */
export function onboardingThreadId(userId: string, journeyId: string): string {
  // Preserve every code point in a reversible, key-safe representation. The
  // previous cleanup + truncation mapped `user.a`/`usera` and long journeys to
  // the same Redis key, which could return another user's thread on retry.
  const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64url') || 'unknown';
  return `onboarding-${encode(userId)}-${encode(journeyId)}`;
}

export interface EnsureOnboardingThreadResult {
  thread: Thread;
  created: boolean;
}

/** Canonical first-message title derivation shared by append, recovery, and true recall. */
export function deriveAutoThreadTitle(content: string): string | null {
  const normalized = content.trim();
  if (!normalized) return null;
  return normalized.length > 30 ? `${normalized.slice(0, 30)}...` : normalized;
}

/** System-owned thread surfaces that stay distinct from ordinary user conversations. */
export type ThreadSystemKind = 'connector_hub' | 'eval_domain' | 'cat_bedroom' | 'memory_ops' | 'collective_channel';

/**
 * F032 Phase C: Participant activity data for reviewer matching.
 */
export interface ThreadParticipantActivity {
  catId: CatId;
  /** Unix timestamp of last message from this cat in the thread */
  lastMessageAt: number;
  /** Total message count from this cat in the thread */
  messageCount: number;
  /** #267: false when the cat's last response was an error (API failure, capacity, etc.) */
  lastResponseHealthy?: boolean;
}

/**
 * F042 Routing Policy (v1)
 * Thread-scoped routing preferences by "intent/scope".
 *
 * NOTE: This is NOT global availability.
 * - Global roster `available=false` = technically unavailable/offline.
 * - Thread routingPolicy = temporary preferences (budget, focus, etc.).
 */
export type ThreadRoutingScope = 'review' | 'architecture';

export interface ThreadRoutingRule {
  /** Prefer placing these cats first (may be injected if missing). */
  preferCats?: CatId[];
  /** Avoid routing to these cats unless explicitly @mentioned. */
  avoidCats?: CatId[];
  /** Human-readable reason (e.g. "budget"). */
  reason?: string;
  /** Optional expiry (epoch ms). When expired, rule is ignored. */
  expiresAt?: number;
}

export interface ThreadRoutingPolicyV1 {
  v: 1;
  scopes?: Partial<Record<ThreadRoutingScope, ThreadRoutingRule>>;
}

/** F065 Phase B + F148 VG-3: Rolling thread-level memory across sealed sessions. */
export interface ThreadMemorySourceRef {
  threadId: string;
  sessionId?: string;
  eventNo?: number;
  invocationId?: string;
  messageId?: string;
}

export interface ThreadMemoryV1 {
  v: 1;
  /** Rolling summary text */
  summary: string;
  /** Number of sealed sessions incorporated into this memory */
  sessionsIncorporated: number;
  /** Unix timestamp of last update */
  updatedAt: number;
  /** VG-3: Key decisions extracted from sessions (max 8) */
  decisions?: string[];
  /** Drill coordinates aligned by index with decisions. */
  decisionRefs?: ThreadMemorySourceRef[];
  /** VG-3: Open questions extracted from sessions (max 5) */
  openQuestions?: string[];
  /** Drill coordinates aligned by index with openQuestions. */
  openQuestionRefs?: ThreadMemorySourceRef[];
  /** VG-3: Referenced artifacts — ADRs, Feature IDs (max 8) */
  artifacts?: string[];
  /** F148 Phase H: Deterministic file/PR artifacts from session seal (max 5) */
  recentArtifacts?: Array<{
    type: string;
    ref: string;
    label: string;
    updatedAt: number;
    updatedBy: string;
    ops?: string[];
  }>;
}

export type ExternalRuntimeAnchorRuntime = 'antigravity-desktop';

export interface ExternalRuntimeAnchorStateV1 {
  v: 1;
  runtime: ExternalRuntimeAnchorRuntime;
  userId: string;
  createdAt: number;
}

export function buildExternalRuntimeAnchorThreadId(runtime: ExternalRuntimeAnchorRuntime, userId: string): string {
  return `external-runtime:${runtime}:${userId}`;
}

export type MentionRoutingSuppressionReason =
  | 'no_action'
  | 'cross_paragraph'
  | 'inline_action'
  | 'void_hold'
  /** The reply waited for the owner without a line-start mention, so it never reached his mailbox. */
  | 'owner_ask_unaddressed';
export type MentionActionabilityMode = 'strict' | 'relaxed';

export interface ThreadMentionRoutingFeedbackItem {
  targetCatId: CatId;
  reason: MentionRoutingSuppressionReason;
}

export interface ThreadMentionRoutingFeedback {
  /** Optional source message id that triggered the suppression record. */
  sourceMessageId?: string;
  /** Unix timestamp when suppression was recorded. */
  sourceTimestamp: number;
  /** Suppressed mention targets + reason for each target. */
  items: ThreadMentionRoutingFeedbackItem[];
}

export type ThreadGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
export type ThreadGoalSyncState = 'syncing' | 'synced' | 'clearing' | 'unavailable';

/** F306: durable Clowder AI goal intent plus an honest provider-sync projection. */
export interface ThreadGoalStateV1 {
  v: 1;
  intent: 'set' | 'clear';
  objective?: string;
  status?: ThreadGoalStatus;
  tokenBudget?: number | null;
  revision: number;
  updatedAt: number;
  /** Durable provider-clear fence; prevents an older native update from resurrecting a cleared goal. */
  clearedAt?: number;
  sync: {
    state: ThreadGoalSyncState;
    source: 'cat_cafe' | 'codex_app_server';
    catId?: string;
    sessionId?: string;
    observedAt?: number;
    reason?: string;
  };
}

const THREAD_GOAL_STATUSES = new Set<string>([
  'active',
  'paused',
  'blocked',
  'usageLimited',
  'budgetLimited',
  'complete',
]);

export function isThreadGoalStateV1(value: unknown): value is ThreadGoalStateV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const sync = candidate.sync as Record<string, unknown> | undefined;
  return (
    candidate.v === 1 &&
    (candidate.intent === 'set' || candidate.intent === 'clear') &&
    Number.isInteger(candidate.revision) &&
    Number(candidate.revision) > 0 &&
    typeof candidate.updatedAt === 'number' &&
    Number.isFinite(candidate.updatedAt) &&
    (candidate.clearedAt === undefined ||
      (typeof candidate.clearedAt === 'number' && Number.isFinite(candidate.clearedAt))) &&
    (candidate.intent === 'clear' ||
      (normalizeThreadGoalObjective(candidate.objective) === candidate.objective &&
        typeof candidate.status === 'string' &&
        THREAD_GOAL_STATUSES.has(candidate.status))) &&
    !!sync &&
    ['syncing', 'synced', 'clearing', 'unavailable'].includes(String(sync.state)) &&
    (sync.source === 'cat_cafe' || sync.source === 'codex_app_server')
  );
}

/**
 * A conversation thread
 */
export interface Thread {
  /** Per-conversation observer intent; absent fields inherit household preferences. */
  watcher?: import('@cat-cafe/shared').WatcherThreadControl;
  id: string;
  projectPath: string;
  title: string | null;
  titleSource?: 'user' | 'temporary' | 'cat';
  titleCatId?: string;
  /** Successful import coordinate; the chain record remains the origin authority. */
  sessionImport?: { sessionId: string; catId: string };
  createdBy: string;
  participants: CatId[];
  lastActiveAt: number;
  createdAt: number;
  pinned?: boolean;
  pinnedAt?: number | null;
  favorited?: boolean;
  favoritedAt?: number | null;
  /** F306: ThreadStore-owned goal intent and provider reconciliation state. */
  goal?: ThreadGoalStateV1;
  /** Thinking visibility mode: play = cats can't see each other's thinking, debug = cats share thinking. Default: debug */
  thinkingMode?: 'debug' | 'play';
  /**
   * F046 D1 hot switch:
   * strict  = @mention and action keyword must be in the same paragraph.
   * relaxed = allow one blank line between @mention paragraph and action paragraph.
   */
  mentionActionabilityMode?: MentionActionabilityMode;
  /** F32-b Phase 2: Thread-level cat preference. When set, messages without @mention route to these cats instead of participants/default. */
  preferredCats?: CatId[];
  /** F049: workflow phase for dispatch/intent guidance */
  phase?: ThreadPhase;
  /** F049 Phase2: reverse link for backlog dispatch provenance */
  backlogItemId?: string;
  /** F042: Thread-scoped routing policy (by intent/scope). */
  routingPolicy?: ThreadRoutingPolicyV1;
  /** F065 Phase B: Rolling memory across sealed sessions */
  threadMemory?: ThreadMemoryV1;
  /** F079: Active voting state */
  votingState?: VotingStateV1;
  /** UI bubble display override: thinking block expand/collapse. 'global' = follow config hub default. */
  bubbleThinking?: 'global' | 'expanded' | 'collapsed';
  /** UI bubble display override: CLI output block expand/collapse. 'global' = follow config hub default. */
  bubbleCli?: 'global' | 'expanded' | 'collapsed';
  /** F092: Voice companion mode — when true, cats should prioritize audio rich blocks. */
  voiceMode?: boolean;
  /** F095 Phase D: Soft-delete timestamp. null/undefined = not deleted. */
  deletedAt?: number | null;
  /** F087: operator Bootcamp onboarding state. */
  bootcampState?: BootcampStateV1;
  /** F128: Parent thread ID for orchestration tracking (sub-threads report back here). */
  parentThreadId?: string;
  /** F128: Proposal that led to this thread being created (audit metadata). */
  createdFromProposalId?: string;
  /** F128: Source thread the proposal was raised in (audit metadata). */
  sourceThreadId?: string;
  /** F128: User who approved the proposal (audit metadata). */
  approvedBy?: string;
  /** F128: Unix ms when the proposal was approved (audit metadata). */
  approvedAt?: number;
  /** F277: exact invocation that proposed this thread. */
  sourceInvocationId?: string;
  /** F277: exact message that caused the proposal. */
  sourceMessageId?: string;
  /** F277: declared placement role; absent only on legacy threads. */
  declaredWorkMode?: DeclaredWorkMode;
  /** F277: immutable message-branch birth provenance. */
  branchAudit?: ThreadBranchAudit;
  /** F171: First-Run Quest onboarding state. */
  firstRunQuestState?: FirstRunQuestStateV1;
  /** System thread kind — determines sidebar "系统" section visibility.
   *  connector_hub = IM Hub, eval_domain = harness eval, cat_bedroom = F255 private bedroom,
   *  memory_ops = owner-scoped background memory operations. */
  systemKind?: ThreadSystemKind;
  /** F088 Phase G: Connector Hub thread state — marks this thread as an IM Hub for command isolation. */
  connectorHubState?: ConnectorHubStateV1;
  /** F202 C1: Carrier-neutral plugin ownership for threads created on behalf of one plugin instance. */
  pluginOwnership?: ThreadPluginOwnershipV1;
  /** F211 Phase B: Hidden per-user runtime anchor for orphan external runtime sessions. */
  externalRuntimeAnchorState?: ExternalRuntimeAnchorStateV1;
  /** F168: Auto-switch workspace panel when this thread is opened. */
  preferredWorkspaceMode?:
    | 'dev'
    | 'recall'
    | 'product-schedule'
    | 'schedule'
    | 'tasks'
    | 'community'
    | 'artifacts'
    | 'approval'
    | 'trajectory'
    | 'eval';
  /** F187: User-defined label IDs for thread categorization. */
  labels?: string[];
  /** #872: Thread metadata anchor for session recovery (worktrees, PRs, issues, features, notes). */
  threadMetadata?: ThreadMetadataV1;
  /** F229 / F167: Thread kind marker.
   *  'concierge' = 专属前台猫载体（per-user，canonical 载体在 sidebar 可发现，F317）
   *  'gate-keeping' = 守门 thread (per-repo inbox / community ops 看板载体，F167 trigger-time guard)
   *  undefined/absence = 普通 thread。 */
  threadKind?: ThreadKind;
  /** #813: Per-cat pending continuation capsule — written at session seal,
   *  consumed at next invocation start. Passive/lazy session renewal. */
  pendingContinuation?: Record<string, PendingContinuationEntry>;
  /** #836: Per-cat session strategy override at thread member level.
   *  'resume' (default) = normal session continuation / bootstrap / continuation capsule.
   *  'reborn' = force new session every invocation, skip bootstrap digest, skip continuation. */
  memberSessionStrategy?: Record<string, 'resume' | 'reborn'>;
  /** F262: In-memory raw thread × cat effort overrides. Redis keeps these as sidecar hash fields. */
  memberEffortOverrides?: Partial<Record<CatId, CliEffortPreset>>;
  /** F262 Phase C: In-memory cat-set one-shot next efforts. Redis keeps these as sidecar hash fields. */
  memberNextEfforts?: Partial<Record<CatId, ThreadMemberNextEffort>>;
  /** F262 Phase C: In-memory per-cat modification revision of the slot above (Redis: `memberNextRev:<cat>`). */
  memberNextEffortRevs?: Partial<Record<CatId, number>>;
  /** F291: In-memory raw thread × cat speed overrides. Redis keeps these as persistent sidecar hash fields. */
  memberSpeedOverrides?: Partial<Record<CatId, CodexSpeedValue>>;
  /** F247 AC-B1c-1 (KD-20 + KD-21): Local-only operational sidecar — per-cloud-cat
   *  ChatGPT chat URL binding.
   *
   *  Map of `catId` → ChatGPT chat URL (`^https://chatgpt\.com/c/[a-zA-Z0-9-]+/?$`,
   *  see `utils/chatgpt-chat-url.ts`).
   *
   *  PRIVACY GUARANTEES (AC-B1c-8): Stripped from default `GET /api/threads/:id` via
   *  `sanitizeThreadForResponse`. Owner-only access via dedicated
   *  `/api/threads/:id/cloud-bindings` GET/PATCH endpoints. NOT serialized into
   *  `get_thread_context` MCP tool / cross-post payloads / memory index / thread
   *  export. Forbidden in plain `PATCH /api/threads/:id` body (rejected by
   *  `updateThreadSchema.strict()`).
   *
   *  See `docs/features/F247-cloud-cat-family.md` KD-20 / KD-21 for design. */
  cloudCatBindings?: Record<CatId, string>;
}

/** #813: Pending continuation state per cat. Written by seal, consumed at next invocation. */
export interface PendingContinuationEntry {
  /** The serialized continuation capsule (CollaborationContinuityCapsuleV1). */
  capsule: Record<string, unknown>;
  /** Unix ms when the seal wrote this entry. */
  createdAt: number;
}

/** Initial mutable preferences included in the first durable thread write. */
export interface ThreadCreateOptions {
  pinned?: boolean;
}

/**
 * F128: Audit metadata written to a thread when it is created from an approved proposal.
 */
export interface ThreadProposalAudit {
  createdFromProposalId: string;
  sourceThreadId: string;
  sourceInvocationId?: string;
  sourceMessageId?: string;
  declaredWorkMode?: DeclaredWorkMode;
  approvedBy: string;
  approvedAt: number;
}

/** F277: immutable birth audit for message-created branches. */
export interface ThreadBranchAudit {
  sourceThreadId: string;
  sourceMessageId: string;
  branchedAt: number;
}

/** F088 Phase G: Connector Hub thread state for IM command isolation. */
export interface ConnectorHubStateV1 {
  v: 1;
  /** Which connector this hub serves (e.g. 'feishu', 'telegram'). */
  connectorId: string;
  /** The external chat ID this hub is bound to. */
  externalChatId: string;
  /** When this hub was created. */
  createdAt: number;
  /** G+ audit: timestamp of the most recent command exchange routed through this hub. */
  lastCommandAt?: number;
}

/** F202 C1: Durable, provider-neutral ownership of one thread by one installed plugin instance. */
export interface ThreadPluginOwnershipV1 {
  v: 1;
  pluginInstanceId: string;
}

export function isThreadPluginOwnershipV1(value: unknown): value is ThreadPluginOwnershipV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Object.keys(candidate).length === 2 &&
    candidate.v === 1 &&
    typeof candidate.pluginInstanceId === 'string' &&
    candidate.pluginInstanceId.length > 0 &&
    candidate.pluginInstanceId.trim() === candidate.pluginInstanceId
  );
}

/** F087: Bootcamp phase for operator onboarding (F171 v2 flow) */
export type BootcampPhase =
  | 'phase-1-intro'
  | 'phase-2-env-check'
  | 'phase-3-config-help'
  | 'phase-4-task-select'
  | 'phase-5-kickoff'
  | 'phase-6-design'
  | 'phase-7-dev'
  | 'phase-7.5-add-teammate'
  | 'phase-8-collab'
  | 'phase-9-complete'
  | 'phase-10-retro'
  | 'phase-11-farewell';

/** F171: Sub-step for add-teammate console guide overlay */
export type BootcampGuideStep = 'preview-result' | 'open-hub' | 'click-add-member' | 'fill-form' | 'done';

export interface BootcampStateV1 {
  v: 1;
  phase: BootcampPhase;
  leadCat?: CatId;
  selectedTaskId?: string;
  /** F171: sub-step for add-teammate console guide overlay */
  guideStep?: BootcampGuideStep | null;
  envCheck?: Record<string, { ok: boolean; version?: string; note?: string }>;
  advancedFeatures?: Record<string, 'available' | 'unavailable' | 'skipped'>;
  startedAt: number;
  journeyId?: string;
  completedAt?: number;
}

/** F171: First-Run Quest phase */
export type FirstRunQuestPhase =
  | 'quest-0-welcome'
  | 'quest-1-create-first-cat'
  | 'quest-2-cat-intro'
  | 'quest-3-task-select'
  | 'quest-4-task-running'
  | 'quest-5-error-encountered'
  | 'quest-6-second-cat-prompt'
  | 'quest-7-second-cat-created'
  | 'quest-8-collaboration-demo'
  | 'quest-9-completion';

/** F171: First-Run Quest state stored in thread metadata */
export interface FirstRunQuestStateV1 {
  v: 1;
  phase: FirstRunQuestPhase;
  startedAt: number;
  completedAt?: number;
  firstCatId?: string;
  firstCatName?: string;
  secondCatId?: string;
  secondCatName?: string;
  selectedTaskId?: string;
  errorDetected?: boolean;
}

/** F155: Guide session status */
export type GuideStatus = 'offered' | 'awaiting_choice' | 'active' | 'completed' | 'cancelled';

/** F155: Scene-based bidirectional guide state — thread-level authority */
export interface GuideStateV1 {
  v: 1;
  guideId: string;
  status: GuideStatus;
  /** Owning user for default-thread guide state. */
  userId?: string;
  currentStep?: number;
  offeredAt: number;
  startedAt?: number;
  completedAt?: number;
  /** True after the first agent turn has seen the completion (one-shot consumption). */
  completionAcked?: boolean;
  /** catId that offered this guide (prevents multi-cat duplicate offers). */
  offeredBy?: string;
}

/** #872: Thread-level metadata anchor for session recovery.
 *  Low-frequency anchors (worktree paths, PR/issue refs, feature links, free-form notes)
 *  that survive session seal / handoff / new-member join. */
export interface ThreadMetadataV1 {
  v: 1;
  /** Original work-line roadmap coordinates; derived file state never lives here. */
  roadmap?: ThreadRoadmap;
  /** Dev worktree absolute paths */
  worktrees?: string[];
  /** Associated PRs — dedupe key: `${repo.toLowerCase()}#${number}` */
  prs?: Array<{ repo: string; number: number }>;
  /** Associated issues — dedupe key: `${repo.toLowerCase()}#${number}` */
  issues?: Array<{ repo: string; number: number }>;
  /** Associated feature IDs (e.g. "F095", "F187") */
  features?: string[];
  /** Free-form stable KV for any thread type */
  notes?: Record<string, string>;
  /** F277: owner-created Sidebar Group membership. Absent means the default ungrouped list. */
  attentionGroup?: ThreadAttentionGroupMembershipV1;
}

/** F277: typed per-thread membership written only by an explicit owner organize action. */
export interface ThreadAttentionGroupMembershipV1 {
  v: 1;
  groupId: string;
  order: number;
}

/** #872: Dedupe key for PR/issue refs */
export function refKey(ref: { repo: string; number: number }): string {
  return `${ref.repo.toLowerCase()}#${ref.number}`;
}

/** #872: Patch shape for thread metadata merge operations. */
export type ThreadMetadataPatch = {
  roadmap?: RoadmapMutation;
  worktrees?: string[];
  prs?: Array<{ repo: string; number: number }>;
  issues?: Array<{ repo: string; number: number }>;
  features?: string[];
  notes?: Record<string, string | null>;
  /** F277: set or clear this thread's explicit Group membership. */
  attentionGroup?: ThreadAttentionGroupMembershipV1 | null;
  removeWorktrees?: string[];
  removePrs?: Array<{ repo: string; number: number }>;
  removeIssues?: Array<{ repo: string; number: number }>;
  removeFeatures?: string[];
};

/** #872: Merge thread metadata with append-dedupe semantics for arrays and merge semantics for notes.
 *  - Arrays: incoming items appended, deduped; removeX items removed.
 *  - Notes: incoming keys overwrite, null deletes, absent keys unchanged. */
export function mergeThreadMetadata(
  existing: ThreadMetadataV1 | undefined,
  patch: ThreadMetadataPatch,
): ThreadMetadataV1 {
  const base: ThreadMetadataV1 = existing ? { ...existing } : { v: 1 };
  if (patch.roadmap) base.roadmap = mergeThreadRoadmap(base.roadmap, patch.roadmap);

  // --- worktrees: append + dedupe, then remove ---
  if (patch.worktrees || patch.removeWorktrees) {
    const set = new Set(base.worktrees ?? []);
    for (const w of patch.worktrees ?? []) set.add(w);
    for (const w of patch.removeWorktrees ?? []) set.delete(w);
    base.worktrees = set.size > 0 ? [...set] : undefined;
  }

  // --- prs: append + dedupe by repo#number, then remove ---
  if (patch.prs || patch.removePrs) {
    const map = new Map<string, { repo: string; number: number }>();
    for (const pr of base.prs ?? []) map.set(refKey(pr), pr);
    for (const pr of patch.prs ?? []) {
      const key = refKey(pr);
      if (!map.has(key)) map.set(key, { repo: pr.repo.toLowerCase(), number: pr.number });
    }
    for (const pr of patch.removePrs ?? []) map.delete(refKey(pr));
    base.prs = map.size > 0 ? [...map.values()] : undefined;
  }

  // --- issues: append + dedupe by repo#number, then remove ---
  if (patch.issues || patch.removeIssues) {
    const map = new Map<string, { repo: string; number: number }>();
    for (const issue of base.issues ?? []) map.set(refKey(issue), issue);
    for (const issue of patch.issues ?? []) {
      const key = refKey(issue);
      if (!map.has(key)) map.set(key, { repo: issue.repo.toLowerCase(), number: issue.number });
    }
    for (const issue of patch.removeIssues ?? []) map.delete(refKey(issue));
    base.issues = map.size > 0 ? [...map.values()] : undefined;
  }

  // --- features: append + dedupe, then remove ---
  if (patch.features || patch.removeFeatures) {
    const set = new Set(base.features ?? []);
    for (const f of patch.features ?? []) set.add(f);
    for (const f of patch.removeFeatures ?? []) set.delete(f);
    base.features = set.size > 0 ? [...set] : undefined;
  }

  // --- notes: merge with null-delete ---
  if (patch.notes) {
    const merged = { ...(base.notes ?? {}) };
    for (const [k, v] of Object.entries(patch.notes)) {
      if (v === null) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
    base.notes = Object.keys(merged).length > 0 ? merged : undefined;
  }

  if (patch.attentionGroup !== undefined) {
    if (patch.attentionGroup === null) delete base.attentionGroup;
    else base.attentionGroup = { ...patch.attentionGroup };
  }

  return base;
}

/**
 * #872: Post-merge total caps.
 * Per-request schema caps only bound a single patch; accumulated totals can grow unbounded.
 * This validator rejects (throws) when the merged result exceeds contract limits.
 * Callers invoke this AFTER merge, BEFORE write — no silent truncation.
 */
export const METADATA_TOTAL_LIMITS = {
  worktrees: 100,
  prs: 200,
  issues: 200,
  features: 200,
  notes: 200,
} as const;

export function validateMergedTotals(merged: ThreadMetadataV1): void {
  const violations: string[] = [];
  if (merged.worktrees && merged.worktrees.length > METADATA_TOTAL_LIMITS.worktrees) {
    violations.push(`worktrees: ${merged.worktrees.length}/${METADATA_TOTAL_LIMITS.worktrees}`);
  }
  if (merged.prs && merged.prs.length > METADATA_TOTAL_LIMITS.prs) {
    violations.push(`prs: ${merged.prs.length}/${METADATA_TOTAL_LIMITS.prs}`);
  }
  if (merged.issues && merged.issues.length > METADATA_TOTAL_LIMITS.issues) {
    violations.push(`issues: ${merged.issues.length}/${METADATA_TOTAL_LIMITS.issues}`);
  }
  if (merged.features && merged.features.length > METADATA_TOTAL_LIMITS.features) {
    violations.push(`features: ${merged.features.length}/${METADATA_TOTAL_LIMITS.features}`);
  }
  if (merged.notes && Object.keys(merged.notes).length > METADATA_TOTAL_LIMITS.notes) {
    violations.push(`notes: ${Object.keys(merged.notes).length}/${METADATA_TOTAL_LIMITS.notes}`);
  }
  if (violations.length > 0) {
    throw new Error(`Thread metadata total limits exceeded: ${violations.join(', ')}`);
  }
}

/** #872: Validate a PR/issue ref shape: { repo: string, number: positive int } */
function isValidRef(r: unknown): boolean {
  return (
    !!r &&
    typeof r === 'object' &&
    typeof (r as Record<string, unknown>).repo === 'string' &&
    Number.isInteger((r as Record<string, unknown>).number) &&
    ((r as Record<string, unknown>).number as number) > 0
  );
}

/**
 * #872: Parse threadMetadata JSON with shape validation.
 * Returns null for anything that isn't a well-formed ThreadMetadataV1:
 * malformed JSON, wrong version, or fields with wrong types.
 * Read path: fail-open (caller treats null as "no metadata").
 * Write path: fail-closed (caller rejects merge when raw exists but parse returns null).
 */
export function parseThreadMetadataJson(raw: string): ThreadMetadataV1 | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null;
    if (parsed.roadmap !== undefined && !threadRoadmapSchema.safeParse(parsed.roadmap).success) return null;

    // Shape validation — reject malformed v1 to prevent merge corruption
    if (parsed.worktrees !== undefined) {
      if (!Array.isArray(parsed.worktrees) || parsed.worktrees.some((w: unknown) => typeof w !== 'string')) return null;
    }
    if (parsed.prs !== undefined) {
      if (!Array.isArray(parsed.prs) || parsed.prs.some((p: unknown) => !isValidRef(p))) return null;
    }
    if (parsed.issues !== undefined) {
      if (!Array.isArray(parsed.issues) || parsed.issues.some((i: unknown) => !isValidRef(i))) return null;
    }
    if (parsed.features !== undefined) {
      if (!Array.isArray(parsed.features) || parsed.features.some((f: unknown) => typeof f !== 'string')) return null;
    }
    if (parsed.notes !== undefined) {
      if (!parsed.notes || typeof parsed.notes !== 'object' || Array.isArray(parsed.notes)) return null;
      if (Object.values(parsed.notes).some((v: unknown) => typeof v !== 'string')) return null;
    }
    if (parsed.attentionGroup !== undefined) {
      const group = parsed.attentionGroup as Record<string, unknown> | null;
      if (
        !group ||
        typeof group !== 'object' ||
        Array.isArray(group) ||
        group.v !== 1 ||
        typeof group.groupId !== 'string' ||
        !/^attention_[A-Za-z0-9_-]+$/.test(group.groupId) ||
        !Number.isInteger(group.order) ||
        Number(group.order) < 0
      ) {
        return null;
      }
    }

    return parsed as ThreadMetadataV1;
  } catch {
    return null;
  }
}

/** F079: Voting state stored in thread metadata */
export interface VotingStateV1 {
  v: 1;
  question: string;
  options: string[];
  votes: Record<string, string>; // catId/userId -> option
  anonymous: boolean;
  deadline: number; // timestamp
  createdBy: string;
  status: 'active' | 'closed';
  /** Phase 2: designated voters (catIds). When set, auto-close when all voted. */
  voters?: string[];
  /** Gap 4: catId that initiated the vote (only set for cat-initiated votes via MCP). */
  initiatedByCat?: string;
}

/** F187: A user-defined label for categorizing threads. */
export interface ThreadLabel {
  id: string;
  name: string;
  color: string;
  sortOrder: number;
  createdBy: string;
  createdAt: number;
}

/** F187: Store for thread label CRUD operations. */
export interface ILabelStore {
  create(label: ThreadLabel): Promise<ThreadLabel>;
  list(userId: string): Promise<ThreadLabel[]>;
  get(id: string): Promise<ThreadLabel | null>;
  update(
    id: string,
    userId: string,
    fields: Partial<Pick<ThreadLabel, 'name' | 'color' | 'sortOrder'>>,
  ): Promise<ThreadLabel | null>;
  delete(id: string, userId: string): Promise<boolean>;
}

/**
 * Common interface for thread stores (in-memory and future Redis).
 */
/** F262 Phase C: what the admission commit point sees, atomically. */
export type MemberNextEffortClaim = {
  /** The human's raw override as seen at the claim instant. */
  humanOverride?: CliEffortPreset;
} & (
  | {
      /** True when the human override differed from the expected one; nothing was consumed. */
      conflict: true;
      next?: undefined;
      revision?: undefined;
    }
  | {
      conflict?: undefined;
      /** The pending one-shot, present only when the claim matched and consumed it. */
      next: ThreadMemberNextEffort;
      /**
       * The slot's modification revision right after this claim consumed it. Every later change of the slot (a cat
       * set/clear, a human clear or supersede, another claim's consumption, a restore) moves the revision on, and
       * `restoreMemberNextEffort` only writes while the revision is still this one.
       */
      revision: number;
    }
  | { conflict?: undefined; next?: undefined; revision?: undefined }
);

export interface IThreadStore {
  ensureOwnedThread(seed: OwnedThreadSeed): Thread | Promise<Thread>;
  create(
    userId: string,
    title?: string,
    projectPath?: string,
    parentThreadId?: string,
    proposalAudit?: ThreadProposalAudit,
    branchAudit?: ThreadBranchAudit,
    options?: ThreadCreateOptions,
  ): Thread | Promise<Thread>;
  get(threadId: string, options?: StoreReadOptions): Thread | null | Promise<Thread | null>;
  /** Fresh complete thread+participants reads. Missing/default recovery matches get;
   * transport/incomplete replies reject before any recovery. No cached authority. */
  getMany?(
    ids: readonly string[],
    options?: StoreReadOptions & { recoverMissing?: false },
  ): Promise<Map<string, Thread | null>>;
  /**
   * F332 Matter thread access read path: batches narrow thread fields needed by
   * resolveThreadAccess (id, createdBy, deletedAt, externalRuntimeAnchorState)
   * without loading participants SMEMBERS or heavy metadata JSON.
   */
  getMatterAccessThreads?(
    ids: readonly string[],
    options?: StoreReadOptions,
  ): Map<string, Thread | null> | Promise<Map<string, Thread | null>>;
  list(userId: string, options?: StoreReadOptions): Thread[] | Promise<Thread[]>;
  listByProject(userId: string, projectPath: string): Thread[] | Promise<Thread[]>;
  /** Read only candidate threads admitted by the durable user visibility index. */
  listCandidates?(userId: string, threadIds: readonly string[]): Thread[] | Promise<Thread[]>;
  listProjectCandidates?(
    userId: string,
    projectPath: string,
    threadIds: readonly string[],
  ): Thread[] | Promise<Thread[]>;
  hasByProject?(userId: string, projectPath: string): boolean | Promise<boolean>;
  addParticipants(threadId: string, catIds: CatId[]): void | Promise<void>;
  getParticipants(threadId: string): CatId[] | Promise<CatId[]>;
  /** F032 Phase C: Get participants sorted by activity (lastMessageAt desc) */
  getParticipantsWithActivity(threadId: string): ThreadParticipantActivity[] | Promise<ThreadParticipantActivity[]>;
  /**
   * F297 AC-B3: batched variant for list-scale reads (Sidebar snapshot).
   *
   * 逐 thread 调用 `getParticipantsWithActivity` 在 Redis 后端下是 2×T 次串行往返；
   * Sidebar 现网 ~1760 行，必须 pipeline。实现方**必须**保持与单条版本相同的
   * lastMessageAt 降序契约（F297 的 done/error 取 `[0]` 作为"最近一次回应"）。
   */
  getParticipantsWithActivityBatch(
    threadIds: readonly string[],
  ): Map<string, ThreadParticipantActivity[]> | Promise<Map<string, ThreadParticipantActivity[]>>;
  /** F032 P1-2 fix: Update participant activity on every message (not just join) */
  updateParticipantActivity(threadId: string, catId: CatId, healthy?: boolean): void | Promise<void>;
  updateTitle(threadId: string, title: string): void | Promise<void>;
  setSessionImport(threadId: string, value: NonNullable<Thread['sessionImport']>): void | Promise<void>;
  setAutomaticTitle(
    threadId: string,
    title: string,
    source: 'temporary' | 'cat',
    catId?: string,
  ): boolean | Promise<boolean>;
  /** Exact title CAS used to scrub/restore message-derived copies without clobbering user edits. */
  compareAndSetTitle(threadId: string, expectedTitle: string, nextTitle: string): boolean | Promise<boolean>;
  /** ISSUE-16: backfill projectPath for threads created before the fix */
  updateProjectPath(threadId: string, projectPath: string): void | Promise<void>;
  updatePin(threadId: string, pinned: boolean): void | Promise<void>;
  updateFavorite(threadId: string, favorited: boolean): void | Promise<void>;
  updateThinkingMode(threadId: string, mode: 'debug' | 'play'): void | Promise<void>;
  updateMentionActionabilityMode(threadId: string, mode: MentionActionabilityMode): void | Promise<void>;
  updatePreferredCats(threadId: string, catIds: CatId[]): void | Promise<void>;
  /** F306: exact-revision CAS; null means the field must be absent. */
  compareAndSetGoal(
    threadId: string,
    expectedRevision: number | null,
    next: ThreadGoalStateV1 | null,
  ): boolean | Promise<boolean>;
  updatePhase(threadId: string, phase: ThreadPhase): void | Promise<void>;
  linkBacklogItem(threadId: string, backlogItemId: string): void | Promise<void>;
  /** Post-create Feature association. `null` clears the thread's association. */
  updateBacklogItem(threadId: string, backlogItemId: string | null): void | Promise<void>;
  /**
   * F046 D3: Persist one-shot feedback for suppressed A2A mentions.
   * The next invocation of this cat in this thread should consume and clear it.
   */
  setMentionRoutingFeedback(
    threadId: string,
    catId: CatId,
    feedback: ThreadMentionRoutingFeedback,
  ): void | Promise<void>;
  consumeMentionRoutingFeedback(
    threadId: string,
    catId: CatId,
  ): ThreadMentionRoutingFeedback | null | Promise<ThreadMentionRoutingFeedback | null>;
  /** F042: Set or clear thread routing policy. `null` clears. */
  updateRoutingPolicy(threadId: string, policy: ThreadRoutingPolicyV1 | null): void | Promise<void>;
  /** F065 Phase B: Get thread memory (rolling summary). */
  getThreadMemory(threadId: string): ThreadMemoryV1 | null | Promise<ThreadMemoryV1 | null>;
  /** F065 Phase B: Update thread memory after session seal. */
  updateThreadMemory(threadId: string, memory: ThreadMemoryV1): void | Promise<void>;
  /** F079: Get/update voting state */
  getVotingState(threadId: string): VotingStateV1 | null | Promise<VotingStateV1 | null>;
  updateVotingState(threadId: string, state: VotingStateV1 | null): void | Promise<void>;
  /** Update bubble display overrides (thinking/CLI expand/collapse). */
  updateBubbleDisplay(
    threadId: string,
    field: 'bubbleThinking' | 'bubbleCli',
    value: 'global' | 'expanded' | 'collapsed',
  ): void | Promise<void>;
  /** F092: Update voice companion mode. */
  updateVoiceMode(threadId: string, voiceMode: boolean): void | Promise<void>;
  /** F087: Get/update bootcamp state. */
  updateBootcampState(threadId: string, state: BootcampStateV1 | null): void | Promise<void>;
  /** F171: Get/update first-run quest state. */
  updateFirstRunQuestState(threadId: string, state: FirstRunQuestStateV1 | null): void | Promise<void>;
  /** F192 livefix: Set/clear system thread kind for sidebar "系统" section visibility. */
  updateSystemKind(threadId: string, kind: ThreadSystemKind | null): void | Promise<void>;
  /** Atomically claim an unclassified owner thread; never overwrite another system kind. */
  claimSystemKind(threadId: string, ownerUserId: string, kind: ThreadSystemKind): boolean | Promise<boolean>;
  /** F088 Phase G: Get/update connector hub state. */
  updateConnectorHubState(threadId: string, state: ConnectorHubStateV1 | null): void | Promise<void>;
  /** F202 C1: Set or clear the plugin instance that owns this thread. */
  updatePluginOwnership(threadId: string, ownership: ThreadPluginOwnershipV1 | null): void | Promise<void>;
  updatePreferredWorkspaceMode(
    threadId: string,
    mode:
      | 'dev'
      | 'recall'
      | 'product-schedule'
      | 'schedule'
      | 'tasks'
      | 'community'
      | 'artifacts'
      | 'approval'
      | 'trajectory'
      | 'eval'
      | null,
  ): void | Promise<void>;
  /** F187: Update thread labels (replaces entire array). */
  updateLabels(threadId: string, labelIds: string[]): void | Promise<void>;
  updateWatcherControl(
    threadId: string,
    expectedRevision: number,
    patch: import('@cat-cafe/shared').WatcherThreadControlPatch,
    metadata?: import('@cat-cafe/shared').WatcherControlWriteMetadata,
  ):
    | import('@cat-cafe/shared').WatcherThreadControl
    | null
    | Promise<import('@cat-cafe/shared').WatcherThreadControl | null>;
  /** #872: Get thread metadata anchor. */
  getThreadMetadata(threadId: string): ThreadMetadataV1 | null | Promise<ThreadMetadataV1 | null>;
  /** #872: Update thread metadata (replace entire object). Use mergeThreadMetadata() to build the merged value. */
  updateThreadMetadata(threadId: string, metadata: ThreadMetadataV1 | null): void | Promise<void>;
  /** #872 P2: Atomically read-merge-write thread metadata so concurrent callers cannot lose appends. */
  atomicMergeThreadMetadata(threadId: string, patch: ThreadMetadataPatch): ThreadMetadataV1 | Promise<ThreadMetadataV1>;
  /** #836: Update per-cat session strategy for a thread member. `null` clears. */
  updateMemberSessionStrategy(
    threadId: string,
    catId: string,
    strategy: 'resume' | 'reborn' | null,
  ): void | Promise<void>;
  /** F262: Set or clear one raw thread × cat effort override. */
  updateMemberEffort(threadId: string, catId: CatId, effort: CliEffortPreset | null): void | Promise<void>;
  /**
   * F262: Read one raw effort override.
   * `userId` carries the caller's authenticated scope for port consistency; implementations key only by
   * `(threadId, catId)`, so the route/invocation caller MUST enforce thread ownership before this read.
   */
  getMemberEffort(
    threadId: string,
    catId: CatId,
    userId: string,
  ): CliEffortPreset | undefined | Promise<CliEffortPreset | undefined>;
  /**
   * F262: Bulk read all raw overrides for one thread.
   * `userId` is caller-enforced context, not part of the persisted key; ownership checks stay above the store.
   */
  getMemberEfforts(
    threadId: string,
    userId: string,
  ): Partial<Record<CatId, CliEffortPreset>> | Promise<Partial<Record<CatId, CliEffortPreset>>>;
  /**
   * F262 Phase C: Set or clear the one-shot effort a cat chose for its own next start in this thread.
   * Never touches the human override above; null clears. Callers enforce who may write (cat callback / human clear).
   * Every call moves the slot's modification revision on, even when it clears an already-empty slot (a human clearing
   * "nothing" still invalidates a claim taken a moment earlier). A thread that does not exist is left untouched.
   */
  setMemberNextEffort(threadId: string, catId: CatId, next: ThreadMemberNextEffort | null): void | Promise<void>;
  /**
   * F262 Phase C: Read AND clear the pending one-shot atomically. At most one concurrent caller receives it;
   * a corrupt stored value is dropped (cleared, returns undefined). Like `setMemberNextEffort` it always moves the slot
   * revision on, found or not: this is the human-side "I changed my mind about this cat" fence for restores.
   */
  takeMemberNextEffort(
    threadId: string,
    catId: CatId,
  ): ThreadMemberNextEffort | undefined | Promise<ThreadMemberNextEffort | undefined>;
  /**
   * F262 Phase C: the consuming step of execution admission, one atomic conditional operation. If the human's raw
   * override for this cat is not exactly `expectedHumanOverride` (what admission read and validated), nothing is
   * touched and `conflict` is returned: a rejected attempt must not spend, or destroy, a newer choice. Otherwise the
   * cat's pending one-shot is taken (read + clear) and returned. "Next turn" means exactly one start.
   */
  claimMemberNextEffort(
    threadId: string,
    catId: CatId,
    expectedHumanOverride: CliEffortPreset | undefined,
  ): MemberNextEffortClaim | Promise<MemberNextEffortClaim>;
  /**
   * F262 Phase C: undo a claim when admission fails AFTER it consumed the pending (so a retry still gets it). Writes
   * only while the thread exists, the human override still equals `expectedHumanOverride` AND the slot's revision is
   * still `claimRevision` (the one the claim returned). Comparing the current value is not enough: an empty slot looks
   * the same whether nobody touched it or the human cleared it / a newer choice came and was used in the meantime. Any
   * such change moved the revision on, so a stale restore, even one that arrives after a timeout, is a no-op instead of
   * resurrecting what the human cleared. Returns whether it wrote.
   */
  restoreMemberNextEffort(
    threadId: string,
    catId: CatId,
    next: ThreadMemberNextEffort,
    expectedHumanOverride: CliEffortPreset | undefined,
    claimRevision: number,
  ): boolean | Promise<boolean>;
  /** F262 Phase C: Bulk read the pending one-shots for one thread (display only; does not consume). */
  getMemberNextEfforts(
    threadId: string,
  ): Partial<Record<CatId, ThreadMemberNextEffort>> | Promise<Partial<Record<CatId, ThreadMemberNextEffort>>>;
  /** F291: Set or clear one raw thread × cat requested speed override. */
  updateMemberSpeed(threadId: string, catId: CatId, speed: CodexSpeedValue | null): void | Promise<void>;
  /** F291: Read one raw speed override. Authorization is enforced by the caller. */
  getMemberSpeed(
    threadId: string,
    catId: CatId,
    userId: string,
  ): CodexSpeedValue | undefined | Promise<CodexSpeedValue | undefined>;
  /** F291: Bulk read all raw speed overrides for one thread. */
  getMemberSpeeds(
    threadId: string,
    userId: string,
  ): Partial<Record<CatId, CodexSpeedValue>> | Promise<Partial<Record<CatId, CodexSpeedValue>>>;
  /** F247 AC-B1c-1: Set or clear a cloud cat's ChatGPT chat URL binding for this thread.
   *  `chatUrl=null` clears the specific catId binding (stale binding recovery / explicit unbind).
   *  Owner-only — authorization MUST be enforced at the route/MCP layer; this store method
   *  does not check ownership.
   *
   *  URL format validation is NOT enforced here either — callers MUST validate via
   *  `isValidChatGptChatUrl()` from `utils/chatgpt-chat-url.ts` before writing.
   *  See `docs/features/F247-cloud-cat-family.md` AC-B1c-11 for URL contract. */
  updateCloudCatBinding(threadId: string, catId: CatId, chatUrl: string | null): void | Promise<void>;
  /** F247 AC-B1c-1: Read all cloud cat bindings for this thread. Returns empty object
   *  when no bindings exist (never returns undefined for ergonomic callers).
   *
   *  Owner-only — authorization MUST be enforced at the route/MCP layer; this store method
   *  does not check ownership. */
  getCloudCatBindings(threadId: string): Record<CatId, string> | Promise<Record<CatId, string>>;
  /** F224: Coordinator-facing strategy read. Undefined means default resume. */
  getMemberSessionStrategy?(
    threadId: string,
    catId: string,
    userId: string,
  ): 'resume' | 'reborn' | undefined | Promise<'resume' | 'reborn' | undefined>;
  /** #836: Check if a cat uses reborn session strategy in this thread.
   *  Must be used instead of reading thread.memberSessionStrategy directly,
   *  because Redis stores strategy in separate hash fields (memberSS:<catId>)
   *  that are NOT hydrated by get().
   *  Optional for backward compat with test mocks — absent = never reborn. */
  isRebornSession?(threadId: string, catId: string): boolean | Promise<boolean>;
  /** #813: Write pending continuation state for a cat+user (passive seal). */
  setPendingContinuation(
    threadId: string,
    catId: string,
    userId: string,
    entry: PendingContinuationEntry,
  ): void | Promise<void>;
  /** #813: Consume (read + delete) pending continuation for a cat+user. Returns null if none. */
  consumePendingContinuation(
    threadId: string,
    catId: string,
    userId: string,
  ): PendingContinuationEntry | null | Promise<PendingContinuationEntry | null>;
  /**
   * Ensure a thread with a specific ID exists. If it doesn't exist, create it
   * with the given title and createdBy='system'. If it already exists, no-op.
   * Returns the thread (existing or newly created).
   */
  ensureThread(threadId: string, title: string): Thread | Promise<Thread>;
  /** First-run onboarding creation with a store-level journey idempotency key. */
  ensureOnboardingThread?(
    userId: string,
    journeyId: string,
    title: string,
    projectPath: string,
    bootcampState?: BootcampStateV1,
  ): EnsureOnboardingThreadResult | Promise<EnsureOnboardingThreadResult>;
  ensureExternalRuntimeAnchorThread(runtime: ExternalRuntimeAnchorRuntime, userId: string): Thread | Promise<Thread>;
  updateLastActive(threadId: string): void | Promise<void>;
  delete(threadId: string): boolean | Promise<boolean>;
  /** F128: List child threads that have this thread as parentThreadId. */
  getChildThreads(parentThreadId: string): Thread[] | Promise<Thread[]>;
  /** F095 Phase D: Soft-delete — mark thread as deleted without removing data. */
  softDelete(threadId: string): boolean | Promise<boolean>;
  /** F095 Phase D: Restore a soft-deleted thread. */
  restore(threadId: string): boolean | Promise<boolean>;
  /** F095 Phase D: List soft-deleted threads (trash bin). */
  listDeleted(userId: string): Thread[] | Promise<Thread[]>;
  /**
   * F192 cloud-review P1: Add an existing thread to a user's thread list so it appears in their sidebar.
   * Used for system threads (eval domain, connector hub) created by ensureThread() which
   * skips user-list indexing. Idempotent — re-indexing an already-visible thread is a no-op.
   */
  indexForUser(threadId: string, userId: string): void | Promise<void>;
  /** F229 / F167: Set or clear threadKind marker.
   *  'concierge' = 专属前台猫载体（canonical 载体在 sidebar 可发现）。
   *  'gate-keeping' = 守门 thread (per-repo inbox / community ops)，F167 guard 用此标记 default-block 三端点。
   *  null 清除。 */
  updateThreadKind(threadId: string, kind: ThreadKind | null): void | Promise<void>;
  /** Repair sparse/missing per-user thread indexes from authoritative thread detail hashes. */
  repairIndex?(userId?: string): Promise<{ repairedUsers: number; repairedMembers: number }>;
}

const MAX_THREADS = 100;

/**
 * In-memory thread store with LRU eviction.
 */
export class ThreadStore implements IThreadStore {
  private threads: Map<string, Thread> = new Map();
  private ownedThreadTombstones = new Set<string>();
  /** F032 Phase C: Track participant activity per thread. Key: `${threadId}:${catId}` */
  private participantActivity: Map<
    string,
    { lastMessageAt: number; messageCount: number; lastResponseHealthy?: boolean }
  > = new Map();
  /** F046 D3: one-shot suppressed mention feedback per thread+cat */
  private mentionRoutingFeedback: Map<string, ThreadMentionRoutingFeedback> = new Map();
  /** F192 cloud P1: extra user→threadId index for system threads surfaced via indexForUser */
  private userThreadIndex: Map<string, Set<string>> = new Map();
  private readonly maxThreads: number;

  constructor(options?: { maxThreads?: number }) {
    this.maxThreads = options?.maxThreads ?? MAX_THREADS;
  }

  /** F032 Phase C: Generate activity key */
  private activityKey(threadId: string, catId: CatId): string {
    return `${threadId}:${catId}`;
  }

  private mentionRoutingFeedbackKey(threadId: string, catId: CatId): string {
    return `${threadId}:${catId}`;
  }

  private isVisibleToUser(thread: Thread, userId: string, indexed: ReadonlySet<string> | undefined): boolean {
    if (thread.deletedAt || thread.externalRuntimeAnchorState) return false;
    return thread.createdBy === userId || thread.id === DEFAULT_THREAD_ID || (indexed?.has(thread.id) ?? false);
  }

  create(
    userId: string,
    title?: string,
    projectPath?: string,
    parentThreadId?: string,
    proposalAudit?: ThreadProposalAudit,
    branchAudit?: ThreadBranchAudit,
    options?: ThreadCreateOptions,
  ): Thread {
    this.evictIfNeeded();

    const thread: Thread = {
      id: generateThreadId(),
      projectPath: projectPath ?? 'default',
      title: title ?? null,
      titleSource: title ? 'user' : 'temporary',
      createdBy: userId,
      participants: [],
      lastActiveAt: Date.now(),
      createdAt: Date.now(),
      ...(options?.pinned ? { pinned: true, pinnedAt: Date.now() } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(proposalAudit
        ? {
            createdFromProposalId: proposalAudit.createdFromProposalId,
            sourceThreadId: proposalAudit.sourceThreadId,
            ...(proposalAudit.sourceInvocationId ? { sourceInvocationId: proposalAudit.sourceInvocationId } : {}),
            ...(proposalAudit.sourceMessageId ? { sourceMessageId: proposalAudit.sourceMessageId } : {}),
            ...(proposalAudit.declaredWorkMode ? { declaredWorkMode: proposalAudit.declaredWorkMode } : {}),
            approvedBy: proposalAudit.approvedBy,
            approvedAt: proposalAudit.approvedAt,
          }
        : {}),
      ...(branchAudit ? { branchAudit: { ...branchAudit } } : {}),
    };

    this.threads.set(thread.id, thread);
    return thread;
  }

  ensureOwnedThread(seed: OwnedThreadSeed): Thread {
    const candidate = ownedThreadFromSeed(seed);
    if (this.ownedThreadTombstones.has(candidate.id)) return requireOwnedThread(null, seed.userId);
    const existing = this.threads.get(candidate.id);
    if (existing) return requireOwnedThread(existing, seed.userId);
    this.evictIfNeeded();
    this.threads.set(candidate.id, candidate);
    return candidate;
  }

  ensureThread(threadId: string, title: string): Thread {
    const existing = this.threads.get(threadId);
    if (existing) return existing;

    this.evictIfNeeded();

    const now = Date.now();
    const thread: Thread = {
      id: threadId,
      projectPath: 'default',
      title,
      createdBy: 'system',
      participants: [],
      lastActiveAt: now,
      createdAt: now,
    };
    this.threads.set(threadId, thread);
    return thread;
  }

  ensureOnboardingThread(
    userId: string,
    journeyId: string,
    title: string,
    projectPath: string,
    bootcampState?: BootcampStateV1,
  ): EnsureOnboardingThreadResult {
    const threadId = onboardingThreadId(userId, journeyId);
    const existing = this.threads.get(threadId);
    if (existing) return { thread: existing, created: false };
    this.evictIfNeeded();
    const now = Date.now();
    const thread: Thread = {
      id: threadId,
      projectPath,
      title,
      createdBy: userId,
      participants: [],
      lastActiveAt: now,
      createdAt: now,
      bootcampState,
    };
    this.threads.set(threadId, thread);
    return { thread, created: true };
  }

  ensureExternalRuntimeAnchorThread(runtime: ExternalRuntimeAnchorRuntime, userId: string): Thread {
    const threadId = buildExternalRuntimeAnchorThreadId(runtime, userId);
    const existing = this.threads.get(threadId);
    if (existing) return existing;

    this.evictIfNeeded();

    const now = Date.now();
    const thread: Thread = {
      id: threadId,
      projectPath: `external-runtime:${runtime}`,
      title: `External runtime: ${runtime}`,
      createdBy: 'system',
      participants: [],
      lastActiveAt: now,
      createdAt: now,
      externalRuntimeAnchorState: {
        v: 1,
        runtime,
        userId,
        createdAt: now,
      },
    };
    this.threads.set(threadId, thread);
    return thread;
  }

  get(threadId: string, options?: StoreReadOptions): Thread | null {
    throwIfStoreReadAborted(options);
    // Auto-create default thread on first access
    if (threadId === DEFAULT_THREAD_ID && !this.threads.has(DEFAULT_THREAD_ID)) {
      const defaultThread: Thread = {
        id: DEFAULT_THREAD_ID,
        projectPath: 'default',
        title: null,
        createdBy: 'system',
        participants: [],
        lastActiveAt: Date.now(),
        createdAt: Date.now(),
      };
      this.threads.set(DEFAULT_THREAD_ID, defaultThread);
    }

    return this.threads.get(threadId) ?? null;
  }

  list(userId: string, options?: StoreReadOptions): Thread[] {
    throwIfStoreReadAborted(options);
    const indexed = this.userThreadIndex.get(userId);
    const result: Thread[] = [];
    for (const thread of this.threads.values()) {
      throwIfStoreReadAborted(options);
      if (this.isVisibleToUser(thread, userId, indexed)) result.push(thread);
    }
    throwIfStoreReadAborted(options);
    // Sort by lastActiveAt descending (most recent first)
    result.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    return result;
  }

  listCandidates(userId: string, threadIds: readonly string[]): Thread[] {
    const indexed = this.userThreadIndex.get(userId);
    const result: Thread[] = [];
    for (const id of new Set(threadIds)) {
      const thread = this.threads.get(id);
      if (thread && this.isVisibleToUser(thread, userId, indexed)) result.push(thread);
    }
    return result.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  listByProject(userId: string, projectPath: string): Thread[] {
    return this.list(userId).filter((t) => t.projectPath === projectPath);
  }

  addParticipants(threadId: string, catIds: CatId[]): void {
    const thread = this.get(threadId);
    if (!thread) return;

    // Cloud Codex P1 fix: Only add to participants list, do NOT update activity.
    // Activity should only be updated via updateParticipantActivity() after successful message append.
    for (const catId of catIds) {
      if (!thread.participants.includes(catId)) {
        thread.participants.push(catId);
      }
    }
  }

  getParticipants(threadId: string): CatId[] {
    const thread = this.get(threadId);
    return thread?.participants ?? [];
  }

  /** F032 Phase C: Get participants with activity, sorted by lastMessageAt descending */
  getParticipantsWithActivity(threadId: string): ThreadParticipantActivity[] {
    const participants = this.getParticipants(threadId);
    const result: ThreadParticipantActivity[] = participants.map((catId) => {
      const key = this.activityKey(threadId, catId);
      const activity = this.participantActivity.get(key);
      return {
        catId,
        lastMessageAt: activity?.lastMessageAt ?? 0,
        messageCount: activity?.messageCount ?? 0,
        lastResponseHealthy: activity?.lastResponseHealthy,
      };
    });
    // Sort by lastMessageAt descending (most recent first)
    result.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    return result;
  }

  /** F297 AC-B3: in-memory 无 I/O，逐条复用单查即可；契约同单条版本（lastMessageAt 降序）。 */
  getParticipantsWithActivityBatch(threadIds: readonly string[]): Map<string, ThreadParticipantActivity[]> {
    const result = new Map<string, ThreadParticipantActivity[]>();
    for (const threadId of threadIds) {
      result.set(threadId, this.getParticipantsWithActivity(threadId));
    }
    return result;
  }

  /** F032 P1-2 fix: Update participant activity on every message */
  updateParticipantActivity(threadId: string, catId: CatId, healthy?: boolean): void {
    const thread = this.get(threadId);
    if (!thread) return;

    // Ensure cat is in participants list
    if (!thread.participants.includes(catId)) {
      thread.participants.push(catId);
    }

    // Update activity timestamp and increment count
    const key = this.activityKey(threadId, catId);
    const existing = this.participantActivity.get(key);
    this.participantActivity.set(key, {
      lastMessageAt: Date.now(),
      messageCount: (existing?.messageCount ?? 0) + 1,
      lastResponseHealthy: healthy ?? true,
    });
  }

  updateTitle(threadId: string, title: string): void {
    const thread = this.get(threadId);
    if (thread) {
      thread.title = title;
      thread.titleSource = 'user';
      delete thread.titleCatId;
    }
  }

  setSessionImport(threadId: string, value: NonNullable<Thread['sessionImport']>): void {
    const thread = this.get(threadId);
    if (thread) thread.sessionImport = value;
  }

  setAutomaticTitle(threadId: string, title: string, source: 'temporary' | 'cat', catId?: string): boolean {
    const thread = this.get(threadId);
    if (!thread || thread.deletedAt || (thread.titleSource ?? (thread.title ? 'user' : 'temporary')) !== 'temporary')
      return false;
    if (source === 'temporary' && thread.title !== null) return false;
    thread.title = title;
    thread.titleSource = source;
    if (source === 'cat' && catId) thread.titleCatId = catId;
    return true;
  }

  compareAndSetTitle(threadId: string, expectedTitle: string, nextTitle: string): boolean {
    const thread = this.get(threadId);
    if (!thread || thread.title !== expectedTitle) return false;
    thread.title = nextTitle;
    return true;
  }

  updateProjectPath(threadId: string, projectPath: string): void {
    const thread = this.get(threadId);
    if (!thread) return;
    thread.projectPath = projectPath;
    noteThreadExecutionSettingsWrite(threadId, { projectPath });
  }

  updatePin(threadId: string, pinned: boolean): void {
    const thread = this.get(threadId);
    if (thread) {
      thread.pinned = pinned;
      thread.pinnedAt = pinned ? Date.now() : null;
    }
  }

  updateFavorite(threadId: string, favorited: boolean): void {
    const thread = this.get(threadId);
    if (thread) {
      thread.favorited = favorited;
      thread.favoritedAt = favorited ? Date.now() : null;
    }
  }

  updateThinkingMode(threadId: string, mode: 'debug' | 'play'): void {
    const thread = this.get(threadId);
    if (thread) thread.thinkingMode = mode;
  }

  updateMentionActionabilityMode(threadId: string, mode: MentionActionabilityMode): void {
    const thread = this.get(threadId);
    if (!thread) return;
    // strict is default behavior, so clear explicit override to preserve backwards compatibility.
    if (mode === 'strict') {
      delete thread.mentionActionabilityMode;
      return;
    }
    thread.mentionActionabilityMode = mode;
  }

  updatePreferredCats(threadId: string, catIds: CatId[]): void {
    const thread = this.get(threadId);
    if (!thread) return;
    // R5 fix: dedupe at write time to prevent duplicate invocations
    const unique = [...new Set(catIds)];
    if (unique.length > 0) {
      thread.preferredCats = unique;
    } else {
      delete thread.preferredCats;
    }
  }

  compareAndSetGoal(threadId: string, expectedRevision: number | null, next: ThreadGoalStateV1 | null): boolean {
    const thread = this.get(threadId);
    if (!thread || (next && !isThreadGoalStateV1(next)) || (thread.goal?.revision ?? null) !== expectedRevision) {
      return false;
    }
    if (next) thread.goal = { ...next, sync: { ...next.sync } };
    else delete thread.goal;
    return true;
  }

  updatePhase(threadId: string, phase: ThreadPhase): void {
    const thread = this.get(threadId);
    if (thread) thread.phase = phase;
  }

  linkBacklogItem(threadId: string, backlogItemId: string): void {
    this.updateBacklogItem(threadId, backlogItemId);
  }

  updateBacklogItem(threadId: string, backlogItemId: string | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (backlogItemId) thread.backlogItemId = backlogItemId;
    else delete thread.backlogItemId;
  }

  setMentionRoutingFeedback(threadId: string, catId: CatId, feedback: ThreadMentionRoutingFeedback): void {
    const key = this.mentionRoutingFeedbackKey(threadId, catId);
    const sourceMessage = feedback.sourceMessageId ? { sourceMessageId: feedback.sourceMessageId } : {};
    this.mentionRoutingFeedback.set(key, {
      ...sourceMessage,
      sourceTimestamp: feedback.sourceTimestamp,
      items: [...feedback.items],
    });
  }

  consumeMentionRoutingFeedback(threadId: string, catId: CatId): ThreadMentionRoutingFeedback | null {
    const key = this.mentionRoutingFeedbackKey(threadId, catId);
    const feedback = this.mentionRoutingFeedback.get(key);
    if (!feedback) return null;
    this.mentionRoutingFeedback.delete(key);
    const sourceMessage = feedback.sourceMessageId ? { sourceMessageId: feedback.sourceMessageId } : {};
    return {
      ...sourceMessage,
      sourceTimestamp: feedback.sourceTimestamp,
      items: [...feedback.items],
    };
  }

  updateRoutingPolicy(threadId: string, policy: ThreadRoutingPolicyV1 | null): void {
    const thread = this.get(threadId);
    if (!thread) return;

    // Normalize: null or empty scopes clears policy.
    const scopes = policy?.scopes;
    const hasScopes = scopes && Object.keys(scopes).length > 0;
    if (!policy || policy.v !== 1 || !hasScopes) {
      delete thread.routingPolicy;
      return;
    }

    thread.routingPolicy = policy;
  }

  getThreadMemory(threadId: string): ThreadMemoryV1 | null {
    const thread = this.get(threadId);
    return thread?.threadMemory ?? null;
  }

  updateThreadMemory(threadId: string, memory: ThreadMemoryV1): void {
    const thread = this.get(threadId);
    if (thread) thread.threadMemory = memory;
  }

  getVotingState(threadId: string): VotingStateV1 | null {
    const thread = this.get(threadId);
    return thread?.votingState ?? null;
  }

  updateVotingState(threadId: string, state: VotingStateV1 | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (state === null) {
      delete thread.votingState;
    } else {
      thread.votingState = state;
    }
  }

  updateBubbleDisplay(
    threadId: string,
    field: 'bubbleThinking' | 'bubbleCli',
    value: 'global' | 'expanded' | 'collapsed',
  ): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (value === 'global') {
      delete thread[field];
    } else {
      thread[field] = value;
    }
  }

  updateVoiceMode(threadId: string, voiceMode: boolean): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (voiceMode) {
      thread.voiceMode = true;
    } else {
      delete thread.voiceMode;
    }
  }

  updateBootcampState(threadId: string, state: BootcampStateV1 | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    noteThreadExecutionSettingsWrite(threadId, { hasBootcampState: state !== null });
    if (state === null) {
      delete thread.bootcampState;
    } else {
      thread.bootcampState = state;
    }
  }

  updateFirstRunQuestState(threadId: string, state: FirstRunQuestStateV1 | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (state === null) {
      delete thread.firstRunQuestState;
    } else {
      thread.firstRunQuestState = state;
    }
  }

  updateSystemKind(threadId: string, kind: ThreadSystemKind | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (kind === null) {
      delete thread.systemKind;
    } else {
      thread.systemKind = kind;
    }
  }

  claimSystemKind(threadId: string, ownerUserId: string, kind: ThreadSystemKind): boolean {
    const thread = this.get(threadId);
    if (
      !thread ||
      thread.deletedAt ||
      thread.createdBy !== ownerUserId ||
      (thread.systemKind !== undefined && thread.systemKind !== kind)
    )
      return false;
    thread.systemKind = kind;
    return true;
  }

  /** F229 / F167: Set or clear threadKind marker for concierge / gate-keeping thread. */
  updateThreadKind(threadId: string, kind: ThreadKind | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (kind === null) {
      delete thread.threadKind;
    } else {
      thread.threadKind = kind;
    }
  }

  updateConnectorHubState(threadId: string, state: ConnectorHubStateV1 | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (state === null) {
      delete thread.connectorHubState;
    } else {
      thread.connectorHubState = state;
    }
  }

  updatePluginOwnership(threadId: string, ownership: ThreadPluginOwnershipV1 | null): void {
    if (ownership !== null && !isThreadPluginOwnershipV1(ownership)) {
      throw new TypeError('invalid plugin thread ownership');
    }
    const thread = this.get(threadId);
    if (!thread) return;
    if (ownership === null) {
      delete thread.pluginOwnership;
    } else {
      thread.pluginOwnership = ownership;
    }
  }

  updatePreferredWorkspaceMode(
    threadId: string,
    mode:
      | 'dev'
      | 'recall'
      | 'product-schedule'
      | 'schedule'
      | 'tasks'
      | 'community'
      | 'artifacts'
      | 'approval'
      | 'trajectory'
      | 'eval'
      | null,
  ): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (mode === null) {
      delete thread.preferredWorkspaceMode;
    } else {
      thread.preferredWorkspaceMode = mode;
    }
  }

  updateLabels(threadId: string, labelIds: string[]): void {
    const thread = this.get(threadId);
    if (thread) thread.labels = labelIds;
  }

  updateWatcherControl(
    threadId: string,
    expectedRevision: number,
    patch: import('@cat-cafe/shared').WatcherThreadControlPatch,
    metadata?: import('@cat-cafe/shared').WatcherControlWriteMetadata,
  ): import('@cat-cafe/shared').WatcherThreadControl | null {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw new Error('invalid watcher control revision');
    const thread = this.threads.get(threadId);
    if (!thread || thread.deletedAt) return null;
    const current = parseWatcherThreadControl(thread.watcher);
    if (current.revision !== expectedRevision) return null;
    thread.watcher = applyWatcherThreadControlPatch(current, patch, metadata);
    return parseWatcherThreadControl(thread.watcher);
  }

  getThreadMetadata(threadId: string): ThreadMetadataV1 | null {
    const thread = this.get(threadId);
    return thread?.threadMetadata ?? null;
  }

  updateThreadMetadata(threadId: string, metadata: ThreadMetadataV1 | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (metadata === null) {
      delete thread.threadMetadata;
    } else {
      thread.threadMetadata = metadata;
    }
  }

  atomicMergeThreadMetadata(threadId: string, patch: ThreadMetadataPatch): ThreadMetadataV1 {
    const existing = this.getThreadMetadata(threadId);
    const merged = mergeThreadMetadata(existing ?? undefined, patch);
    validateMergedTotals(merged);
    this.updateThreadMetadata(threadId, merged);
    return merged;
  }

  updateMemberSessionStrategy(threadId: string, catId: string, strategy: 'resume' | 'reborn' | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (strategy === null || strategy === 'resume') {
      // null or default: remove override
      if (thread.memberSessionStrategy) {
        delete thread.memberSessionStrategy[catId];
        if (Object.keys(thread.memberSessionStrategy).length === 0) {
          delete thread.memberSessionStrategy;
        }
      }
    } else {
      if (!thread.memberSessionStrategy) thread.memberSessionStrategy = {};
      thread.memberSessionStrategy[catId] = strategy;
      // #836 P2: Clear stale pending continuations when switching to reborn.
      // Capsules sealed before the reborn period contain pre-reborn session
      // context; if reborn is later cleared back to resume, consuming them
      // would resume from stale state instead of the post-reborn session.
      if (strategy === 'reborn' && thread.pendingContinuation) {
        const prefix = `${catId}:`;
        for (const key of Object.keys(thread.pendingContinuation)) {
          if (key.startsWith(prefix)) {
            delete thread.pendingContinuation[key];
          }
        }
        if (Object.keys(thread.pendingContinuation).length === 0) {
          delete thread.pendingContinuation;
        }
      }
    }
  }

  updateMemberEffort(threadId: string, catId: CatId, effort: CliEffortPreset | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    noteThreadExecutionSettingsWrite(threadId, { catId, effort });
    if (effort === null) {
      if (!thread.memberEffortOverrides) return;
      delete thread.memberEffortOverrides[catId];
      if (Object.keys(thread.memberEffortOverrides).length === 0) delete thread.memberEffortOverrides;
      return;
    }
    if (!thread.memberEffortOverrides) thread.memberEffortOverrides = {};
    thread.memberEffortOverrides[catId] = effort;
  }

  getMemberEffort(threadId: string, catId: CatId, _userId: string): CliEffortPreset | undefined {
    return this.get(threadId)?.memberEffortOverrides?.[catId];
  }

  getMemberEfforts(threadId: string, _userId: string): Partial<Record<CatId, CliEffortPreset>> {
    return { ...(this.get(threadId)?.memberEffortOverrides ?? {}) };
  }

  private bumpNextEffortRevision(thread: Thread, catId: CatId): number {
    if (!thread.memberNextEffortRevs) thread.memberNextEffortRevs = {};
    const revision = (thread.memberNextEffortRevs[catId] ?? 0) + 1;
    thread.memberNextEffortRevs[catId] = revision;
    return revision;
  }

  setMemberNextEffort(threadId: string, catId: CatId, next: ThreadMemberNextEffort | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    this.bumpNextEffortRevision(thread, catId);
    if (next === null) {
      if (!thread.memberNextEfforts) return;
      delete thread.memberNextEfforts[catId];
      if (Object.keys(thread.memberNextEfforts).length === 0) delete thread.memberNextEfforts;
      return;
    }
    if (!thread.memberNextEfforts) thread.memberNextEfforts = {};
    thread.memberNextEfforts[catId] = { ...next };
  }

  takeMemberNextEffort(threadId: string, catId: CatId): ThreadMemberNextEffort | undefined {
    const next = this.get(threadId)?.memberNextEfforts?.[catId];
    this.setMemberNextEffort(threadId, catId, null);
    return next;
  }

  getMemberNextEfforts(threadId: string): Partial<Record<CatId, ThreadMemberNextEffort>> {
    return { ...(this.get(threadId)?.memberNextEfforts ?? {}) };
  }

  claimMemberNextEffort(
    threadId: string,
    catId: CatId,
    expectedHumanOverride: CliEffortPreset | undefined,
  ): MemberNextEffortClaim {
    const thread = this.get(threadId);
    const humanOverride = thread?.memberEffortOverrides?.[catId];
    const seen = humanOverride ? { humanOverride } : {};
    if (humanOverride !== expectedHumanOverride) return { ...seen, conflict: true };
    const next = thread?.memberNextEfforts?.[catId];
    if (!thread || !next) return seen;
    this.setMemberNextEffort(threadId, catId, null);
    return { ...seen, next, revision: thread.memberNextEffortRevs?.[catId] ?? 0 };
  }

  restoreMemberNextEffort(
    threadId: string,
    catId: CatId,
    next: ThreadMemberNextEffort,
    expectedHumanOverride: CliEffortPreset | undefined,
    claimRevision: number,
  ): boolean {
    const thread = this.get(threadId);
    if (!thread) return false;
    if (thread.memberEffortOverrides?.[catId] !== expectedHumanOverride) return false;
    if ((thread.memberNextEffortRevs?.[catId] ?? 0) !== claimRevision) return false;
    this.setMemberNextEffort(threadId, catId, next);
    return true;
  }

  updateMemberSpeed(threadId: string, catId: CatId, speed: CodexSpeedValue | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (speed === null) {
      if (!thread.memberSpeedOverrides) return;
      delete thread.memberSpeedOverrides[catId];
      if (Object.keys(thread.memberSpeedOverrides).length === 0) delete thread.memberSpeedOverrides;
      return;
    }
    if (!thread.memberSpeedOverrides) thread.memberSpeedOverrides = {};
    thread.memberSpeedOverrides[catId] = speed;
  }

  getMemberSpeed(threadId: string, catId: CatId, _userId: string): CodexSpeedValue | undefined {
    return this.get(threadId)?.memberSpeedOverrides?.[catId];
  }

  getMemberSpeeds(threadId: string, _userId: string): Partial<Record<CatId, CodexSpeedValue>> {
    return { ...(this.get(threadId)?.memberSpeedOverrides ?? {}) };
  }

  updateCloudCatBinding(threadId: string, catId: CatId, chatUrl: string | null): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (chatUrl === null) {
      if (thread.cloudCatBindings) {
        delete thread.cloudCatBindings[catId];
        if (Object.keys(thread.cloudCatBindings).length === 0) {
          delete thread.cloudCatBindings;
        }
      }
      return;
    }
    if (!thread.cloudCatBindings) thread.cloudCatBindings = {};
    thread.cloudCatBindings[catId] = chatUrl;
  }

  getCloudCatBindings(threadId: string): Record<CatId, string> {
    const thread = this.get(threadId);
    if (!thread || !thread.cloudCatBindings) return {};
    // Defensive copy — callers should not mutate internal state.
    return { ...thread.cloudCatBindings };
  }

  /** #836: Check if cat uses reborn strategy in this thread. */
  getMemberSessionStrategy(threadId: string, catId: string, _userId: string): 'resume' | 'reborn' | undefined {
    const thread = this.get(threadId);
    return thread?.memberSessionStrategy?.[catId];
  }

  isRebornSession(threadId: string, catId: string): boolean {
    const thread = this.get(threadId);
    return thread?.memberSessionStrategy?.[catId] === 'reborn';
  }

  setPendingContinuation(threadId: string, catId: string, userId: string, entry: PendingContinuationEntry): void {
    const thread = this.get(threadId);
    if (!thread) return;
    if (!thread.pendingContinuation) thread.pendingContinuation = {};
    const scopeKey = `${catId}:${userId}`;
    thread.pendingContinuation[scopeKey] = entry;
  }

  consumePendingContinuation(threadId: string, catId: string, userId: string): PendingContinuationEntry | null {
    const thread = this.get(threadId);
    const scopeKey = `${catId}:${userId}`;
    if (!thread?.pendingContinuation?.[scopeKey]) return null;
    const entry = thread.pendingContinuation[scopeKey]!;
    delete thread.pendingContinuation[scopeKey];
    // Clean up empty container
    if (Object.keys(thread.pendingContinuation).length === 0) {
      delete thread.pendingContinuation;
    }
    return entry;
  }

  updateLastActive(threadId: string): void {
    const thread = this.get(threadId);
    if (thread) {
      thread.lastActiveAt = Date.now();
      // Move to end of Map for LRU (delete + re-insert)
      this.threads.delete(threadId);
      this.threads.set(threadId, thread);
    }
  }

  delete(threadId: string): boolean {
    if (threadId.startsWith('thread_owned_') && this.threads.has(threadId)) this.ownedThreadTombstones.add(threadId);
    if (threadId === DEFAULT_THREAD_ID) return false; // Cannot delete default
    // Cloud Codex R3 P2 fix: Clean up activity entries to prevent memory leak
    this.clearActivityForThread(threadId);
    this.clearMentionRoutingFeedbackForThread(threadId);
    return this.threads.delete(threadId);
  }

  /** F128: List child threads that have this thread as parentThreadId. */
  getChildThreads(parentThreadId: string): Thread[] {
    const children: Thread[] = [];
    for (const thread of this.threads.values()) {
      if (thread.parentThreadId === parentThreadId && !thread.deletedAt) {
        children.push(thread);
      }
    }
    return children.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** F095 Phase D: Soft-delete — mark thread as deleted. */
  softDelete(threadId: string): boolean {
    if (threadId === DEFAULT_THREAD_ID) return false;
    const thread = this.threads.get(threadId);
    if (!thread || thread.deletedAt) return false;
    thread.deletedAt = Date.now();
    return true;
  }

  /** F095 Phase D: Restore a soft-deleted thread. */
  restore(threadId: string): boolean {
    const thread = this.threads.get(threadId);
    if (!thread || !thread.deletedAt) return false;
    thread.deletedAt = null;
    return true;
  }

  /** F095 Phase D: List soft-deleted threads (trash bin). */
  indexForUser(threadId: string, userId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    let indexed = this.userThreadIndex.get(userId);
    if (!indexed) {
      indexed = new Set();
      this.userThreadIndex.set(userId, indexed);
    }
    indexed.add(threadId);
  }

  listDeleted(userId: string): Thread[] {
    const result: Thread[] = [];
    for (const thread of this.threads.values()) {
      if (thread.createdBy === userId && thread.deletedAt) {
        result.push(thread);
      }
    }
    result.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
    return result;
  }

  /** Cloud Codex R3 P2 fix: Remove all activity entries for a thread */
  private clearActivityForThread(threadId: string): void {
    const prefix = `${threadId}:`;
    for (const key of this.participantActivity.keys()) {
      if (key.startsWith(prefix)) {
        this.participantActivity.delete(key);
      }
    }
  }

  private clearMentionRoutingFeedbackForThread(threadId: string): void {
    const prefix = `${threadId}:`;
    for (const key of this.mentionRoutingFeedback.keys()) {
      if (key.startsWith(prefix)) {
        this.mentionRoutingFeedback.delete(key);
      }
    }
  }

  /** Current thread count (for testing) */
  get size(): number {
    return this.threads.size;
  }

  private evictIfNeeded(): void {
    while (this.threads.size >= this.maxThreads) {
      // Find the oldest non-default key (Map preserves insertion order)
      let evicted = false;
      for (const key of this.threads.keys()) {
        if (key !== DEFAULT_THREAD_ID) {
          // Cloud Codex R3 P2 fix: Clean up activity before evicting
          this.clearActivityForThread(key);
          this.clearMentionRoutingFeedbackForThread(key);
          this.threads.delete(key);
          evicted = true;
          break;
        }
      }
      // Only default thread left — cannot evict further
      if (!evicted) break;
    }
  }
}
