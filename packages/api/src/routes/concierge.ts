/**
 * Concierge API Routes (F229 PR-A1 + A3b + Phase B)
 *
 * GET  /api/concierge/config         — 获取当前用户的猫猫球运行状态（view=native / settings 附带插件配置）
 * PUT  /api/concierge/config         — 写入猫猫球运行状态（位置、应用协助、家内读取；TTL=0 持久化）
 * POST /api/concierge/thread         — 懒创建/获取 per-user concierge thread，返回 threadId
 * POST /api/concierge/relay          — 投递 relay 消息到目标 thread (§1a RelayReceipt)
 * POST /api/concierge/confirm        — 更新确认卡状态 (§1b PendingConfirmation)
 * GET  /api/concierge/peek           — 获取目标消息的前后上下文 (concierge_peek)
 * GET  /api/concierge/confirmations  — mount-time 批量查询确认状态 (Phase B §1)
 * POST /api/concierge/triage         — 创建 TriagePlan (Phase B §2)
 * GET  /api/concierge/triage/:planId — 查询 TriagePlan 状态与失败详情 (Phase B §2)
 * POST /api/concierge/triage/:planId/confirm — 确认 TriagePlan (Phase B §2)
 * POST /api/concierge/triage/:planId/cancel  — 取消 TriagePlan (Phase B §2)
 */

import { randomUUID } from 'node:crypto';
import {
  type ConciergeConfig,
  catIdSchema,
  type InvestigationJob,
  type PendingConfirmation,
  type TriagePlan,
} from '@cat-cafe/shared';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { type IMessageStore, isTimelinePublished } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { IConciergeConfigStore } from '../domains/concierge/ConciergeConfigStore.js';
import type { IConciergeConfirmationStore } from '../domains/concierge/ConciergeConfirmationStore.js';
import type { IConciergeInvestigationJobStore } from '../domains/concierge/ConciergeInvestigationJobStore.js';
import { isJobExpired } from '../domains/concierge/ConciergeInvestigationJobStore.js';
import { executeInvestigation } from '../domains/concierge/ConciergeInvestigationWorker.js';
import type { IConciergeRelayStore } from '../domains/concierge/ConciergeRelayStore.js';
import type { ConciergeThreadService } from '../domains/concierge/ConciergeThreadService.js';
import type { IConciergeTriagePlanStore } from '../domains/concierge/ConciergeTriagePlanStore.js';
import type { ReadCompanionSettings } from '../domains/concierge/companion-settings.js';
import { resolveExplicitTargetCats } from '../domains/concierge/concierge-target-cats-resolver.js';
import { readCompanionSettingsSource } from '../domains/concierge/live/host/companion-settings-read.js';
import { LiveCallAlreadyActiveError } from '../domains/concierge/live/LiveCompanionSessions.js';
import type { SupportsLiveCarrier } from '../domains/concierge/live/live-companion-selection.js';
import {
  ConfigurationReadFailedError,
  readConfigurationForChange,
} from '../domains/concierge/live/live-config-transition.js';
import {
  type DispatchProposedThreadTaskResult,
  dispatchProposedThreadTask,
  ProposedThreadNotFoundError,
  parseDispatchFailure,
  TriageDispatchError,
} from '../domains/concierge/propose-thread-dispatch.js';
import { createModuleLogger } from '../infrastructure/logger.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { resolveStrictUserId, resolveUserId } from '../utils/request-identity.js';
import { requirePluginOwnerLocalAccess } from './plugin-access-guards.js';

const log = createModuleLogger('concierge-routes');

/**
 * Partial schema for PUT /api/concierge/config.
 * All fields optional (partial update semantics — merged with existing config).
 * TTL=0 contract: validated values only ever reach the store.
 */
const patchConciergeConfigSchema = z
  .object({
    /** PR-A3b: ball position persistence (INV-P3) */
    ballPosition: z.object({ x: z.number().finite(), y: z.number().finite() }).nullable(),
    appAssistEnabled: z.boolean(),
    householdReadsAllowed: z.boolean(),
  })
  .partial()
  .strict();

/** Schema for POST /api/concierge/relay body (§1a + §1c INVs) */
const relaySchema = z.object({
  targetThreadId: z.string().min(1).max(100),
  targetCats: z.array(catIdSchema()).min(1),
  /** User's original text verbatim (INV-E1: must be non-empty) */
  originalText: z.string().min(1).max(100000),
  /** Source message ID in the concierge thread */
  sourceMessageId: z.string().min(1).max(100),
  /** Concierge thread ID (for routing credentials template) */
  conciergeThreadId: z.string().min(1).max(100),
});

/** Schema for POST /api/concierge/confirm body (§1b) */
const confirmSchema = z.object({
  confirmationId: z.string().min(1).max(100),
  status: z.enum(['confirmed', 'cancelled']),
});

/** Schema for GET /api/concierge/peek query (concierge_peek) */
const peekSchema = z.object({
  threadId: z.string().min(1).max(100),
  messageId: z.string().min(1).max(100),
  /** Number of messages before/after to show */
  windowSize: z.coerce.number().int().min(1).max(10).default(3),
});

/** Schema for POST /api/concierge/triage body (Phase B §2) */
const triageSchema = z.object({
  sourceMessageId: z.string().min(1).max(100),
  originalText: z.string().min(1).max(100000),
  intent: z.enum(['relay', 'go', 'propose_thread', 'investigate']),
  target: z
    .object({
      threadId: z.string().min(1).max(100).optional(),
      threadTitle: z.string().max(200).optional(),
      targetCats: z.array(z.string().min(1)).optional(),
      candidateCats: z.array(z.string().min(1)).optional(),
      query: z.string().max(10000).optional(),
    })
    .default({}),
});

/** Optional body for POST /api/concierge/triage/:planId/confirm */
const triageConfirmSchema = z
  .object({
    targetCats: z.array(catIdSchema()).min(1).optional(),
  })
  .default({});

interface ConciergeRoutesOptions {
  conciergeConfigStore: IConciergeConfigStore;
  companionSettings: ReadCompanionSettings;
  supportsLiveCarrier: SupportsLiveCarrier;
  conciergeThreadService: ConciergeThreadService;
  conciergeRelayStore: IConciergeRelayStore;
  conciergeConfirmationStore: IConciergeConfirmationStore;
  conciergeTriagePlanStore?: IConciergeTriagePlanStore;
  conciergeInvestigationJobStore?: IConciergeInvestigationJobStore;
  /** Evidence store for investigation search (optional — investigation degrades gracefully) */
  evidenceStore?: import('../domains/concierge/concierge-search-context.js').ConciergeEvidenceStore;
  readInvestigationEvidence?: (
    query: string,
    userId: string,
  ) => Promise<import('../domains/concierge/concierge-search-context.js').ConciergeEvidenceItem[]>;
  messageStore: IMessageStore;
  /** Optional socket manager for notifying sidebar on newly created proposed threads. */
  socketManager?: Pick<SocketManager, 'emitToUser'>;
  /** Bound the receipt, while the existing transition retains the pending write. */
  configWriteTimeoutMs?: number;
  /** Read the existing transition fence, including writes whose receipt timed out. */
  isLiveConfigChangePending?(userId: string): boolean;
  /** Host injects stop-before-save; storage and owner remain in this existing route. */
  withLiveConfigChange?<T>(
    userId: string,
    save: () => Promise<T>,
    patch: Readonly<Record<string, unknown>>,
    onStopped?: () => void,
  ): Promise<T>;
}

const proposeThreadBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(''),
  targetCats: z.array(catIdSchema()).min(1).optional(),
  originalText: z.string().max(100000).optional(),
  sourceMessageId: z.string().min(1).max(100).optional(),
  idempotencyKey: z.string().uuid().optional(),
  /** Explicit retry against an already-created thread owned by the caller. */
  threadId: z.string().min(1).max(100).optional(),
});

function normalizeTargetCatsAgainstRegistry(
  rawCats: readonly string[] | undefined,
): { ok: true; targetCats: string[] | undefined } | { ok: false; error: string } {
  if (!rawCats?.length) return { ok: true, targetCats: undefined };
  const resolved = resolveExplicitTargetCats(rawCats);
  if (resolved.invalidTokens.length > 0) {
    return { ok: false, error: `Invalid target cat: ${resolved.invalidTokens.join(', ')}` };
  }
  if (resolved.candidateCats.length > 0) {
    return { ok: false, error: 'Ambiguous target cat: explicit catId selection is required' };
  }
  return { ok: true, targetCats: resolved.targetCats };
}

function validateTriageTarget(plan: TriagePlan): string | null {
  if (plan.intent === 'relay' && (!plan.target.threadId || !plan.target.targetCats?.length)) {
    return 'Invalid relay target: threadId and targetCats are required';
  }
  if (plan.intent === 'go' && !plan.target.threadId) return 'Invalid go target: threadId is required';
  if (plan.intent === 'propose_thread') {
    if (!plan.target.query?.trim()) {
      return 'Invalid propose_thread target: query is required';
    }
    if (plan.target.candidateCats?.length && !plan.target.targetCats?.length) {
      return 'Invalid propose_thread target: targetCats selection is required';
    }
    const normalized = normalizeTargetCatsAgainstRegistry(plan.target.targetCats);
    if (!normalized.ok) return normalized.error;
  }
  return null;
}

function validateSelectedTargetCats(plan: TriagePlan, selectedTargetCats: string[] | undefined): string | null {
  if (!selectedTargetCats?.length) return null;
  if (plan.intent !== 'relay' && plan.intent !== 'propose_thread') {
    return 'targetCats selection is only valid for relay or propose_thread plans';
  }
  // Uniquely-resolved plans (targetCats present, no candidateCats): server owns the target.
  // Any client-provided targetCats is a redundant echo — validation passes but the caller
  // MUST ignore the client value (use plan as-is). Without this, a client could rewrite
  // the dispatch target to any registered catId.
  if (!plan.target.candidateCats?.length) {
    if (plan.target.targetCats?.length) return null; // redundant echo, caller ignores
    if (plan.intent === 'propose_thread') {
      const normalized = normalizeTargetCatsAgainstRegistry(selectedTargetCats);
      return normalized.ok ? null : normalized.error;
    }
    return 'No candidate targetCats are available for this plan';
  }
  const allowed = new Set(plan.target.candidateCats);
  for (const catId of selectedTargetCats) {
    if (!allowed.has(catId)) return `Invalid selected target cat: ${catId}`;
  }
  return null;
}

const CONFIRMABLE_TRIAGE_STATUSES = new Set(['proposed', 'failed']);

async function loadConfirmableTriagePlan(
  store: IConciergeTriagePlanStore,
  planId: string,
  userId: string,
): Promise<{ ok: true; plan: TriagePlan } | { ok: false; statusCode: number; error: string }> {
  const plan = await store.get(planId);
  if (!plan) return { ok: false, statusCode: 404, error: 'Plan not found' };
  if (plan.userId !== userId) return { ok: false, statusCode: 403, error: 'Not your plan' };
  if (!CONFIRMABLE_TRIAGE_STATUSES.has(plan.status)) {
    return { ok: false, statusCode: 409, error: `Cannot confirm plan in status: ${plan.status}` };
  }
  return { ok: true, plan };
}

function prepareConfirmDispatchPlan(
  plan: TriagePlan,
  rawBody: unknown,
):
  | { ok: true; dispatchPlan: TriagePlan; selectedTargetCatsToPersist?: string[] }
  | { ok: false; statusCode: number; body: Record<string, unknown> } {
  const selectionResult = triageConfirmSchema.safeParse(rawBody ?? {});
  if (!selectionResult.success) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: 'Invalid triage confirmation payload', details: selectionResult.error.flatten().fieldErrors },
    };
  }
  const selectedTargetCats = selectionResult.data.targetCats;
  const selectionError = validateSelectedTargetCats(plan, selectedTargetCats);
  if (selectionError) {
    return { ok: false, statusCode: 422, body: { error: selectionError } };
  }
  // Apply client-selected targetCats when plan has candidateCats (ambiguous resolution),
  // OR when a propose_thread plan had no pre-selected targetCats at all.
  // For uniquely-resolved plans (targetCats present, no candidateCats), server owns the target.
  const canApplySelection = Boolean(
    selectedTargetCats?.length &&
      (plan.target.candidateCats?.length || (plan.intent === 'propose_thread' && !plan.target.targetCats?.length)),
  );
  if (canApplySelection && selectedTargetCats) {
    return {
      ok: true,
      dispatchPlan: { ...plan, target: { ...plan.target, targetCats: selectedTargetCats } },
      selectedTargetCatsToPersist: selectedTargetCats,
    };
  }
  return { ok: true, dispatchPlan: plan };
}

function buildProposeThreadSuccessResponse(
  title: string,
  dispatched: DispatchProposedThreadTaskResult,
): Record<string, unknown> {
  return {
    threadId: dispatched.threadId,
    title,
    status: 'dispatched',
    idempotencyKey: dispatched.dispatchIdempotencyKey,
    ...(dispatched.initialMessageId ? { initialMessageId: dispatched.initialMessageId } : {}),
    ...(dispatched.targetCats.length > 0 ? { targetCats: dispatched.targetCats } : {}),
  };
}

function buildProposeThreadFailureResponse(
  err: unknown,
  title: string,
  fallbackThreadId: string | undefined,
  fallbackIdempotencyKey: string | undefined,
): Record<string, unknown> {
  const isDispatchErr = err instanceof TriageDispatchError;
  const reason = isDispatchErr
    ? err.message
    : err instanceof Error && err.message
      ? err.message
      : 'Initial task dispatch failed';
  const code = isDispatchErr ? err.code : 'PROPOSE_THREAD_DISPATCH_FAILED';
  const createdThreadId = isDispatchErr ? err.threadId : fallbackThreadId;
  const retryKey = isDispatchErr ? err.dispatchIdempotencyKey : fallbackIdempotencyKey;
  return {
    error: reason,
    code,
    status: 'dispatch_failed',
    title,
    retryable: true,
    retryUrl: '/api/concierge/propose-thread',
    ...(createdThreadId ? { threadId: createdThreadId } : {}),
    ...(retryKey ? { idempotencyKey: retryKey } : {}),
  };
}

function mapTriagePlanToConfirmation(plan: TriagePlan): PendingConfirmation | null {
  if (!plan.confirmationMessageId) return null;

  if (plan.status === 'cancelled') {
    return {
      id: `triage:${plan.id}:cancel`,
      userId: plan.userId,
      messageId: plan.confirmationMessageId,
      action: { kind: 'concierge_triage_cancel', planId: plan.id },
      status: 'cancelled',
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    };
  }
  if (plan.status !== 'confirmed' && plan.status !== 'dispatched' && plan.status !== 'completed') return null;

  return {
    id: `triage:${plan.id}:confirm`,
    userId: plan.userId,
    messageId: plan.confirmationMessageId,
    action: {
      kind: 'concierge_triage_confirm',
      planId: plan.id,
      intent: plan.intent,
      summary: plan.originalText || plan.target.threadTitle || plan.target.query || plan.intent,
      // P1-1 fix: include investigationJobId so frontend can restore report on refresh
      ...(plan.result?.investigationJobId ? { investigationJobId: plan.result.investigationJobId } : {}),
      ...(plan.result?.proposedThreadId ? { proposedThreadId: plan.result.proposedThreadId } : {}),
    },
    status: 'confirmed',
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function extractDispatchErrorDetails(
  err: unknown,
  fallbackReason: string,
  fallbackCode: string,
  latestResult: TriagePlan['result'],
): {
  reason: string;
  code: string;
  threadId?: string;
  dispatchIdempotencyKey?: string;
  dispatchedTargetCats?: string[];
} {
  if (err instanceof TriageDispatchError) {
    return {
      reason: err.message,
      code: err.code,
      threadId: err.threadId ?? latestResult?.proposedThreadId,
      dispatchIdempotencyKey: err.dispatchIdempotencyKey ?? latestResult?.dispatchIdempotencyKey,
      dispatchedTargetCats: err.dispatchedTargetCats ?? latestResult?.dispatchedTargetCats,
    };
  }
  const reason = err instanceof Error && err.message ? err.message : fallbackReason;
  return {
    reason,
    code: fallbackCode,
    threadId: latestResult?.proposedThreadId,
    dispatchIdempotencyKey: latestResult?.dispatchIdempotencyKey,
    dispatchedTargetCats: latestResult?.dispatchedTargetCats,
  };
}

async function recordFailedTriageDispatch(opts: {
  conciergeTriagePlanStore: IConciergeTriagePlanStore;
  plan: TriagePlan;
  planId: string;
  err: unknown;
  fallbackReason: string;
  fallbackCode: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const { conciergeTriagePlanStore, plan, planId, err, fallbackReason, fallbackCode } = opts;
  const latestPlan = (await conciergeTriagePlanStore.get(planId)) ?? plan;
  const details = extractDispatchErrorDetails(err, fallbackReason, fallbackCode, latestPlan.result);

  await conciergeTriagePlanStore.setResult(planId, {
    ...latestPlan.result,
    ...(details.threadId ? { proposedThreadId: details.threadId } : {}),
    ...(details.dispatchIdempotencyKey ? { dispatchIdempotencyKey: details.dispatchIdempotencyKey } : {}),
    ...(details.dispatchedTargetCats?.length ? { dispatchedTargetCats: details.dispatchedTargetCats } : {}),
    dispatchError: details.reason,
    dispatchErrorCode: details.code,
  });
  await conciergeTriagePlanStore.updateStatus(planId, 'failed');
  return {
    statusCode: 502,
    body: {
      error: details.reason,
      code: details.code,
      planId,
      status: 'failed',
      retryable: true,
      retryUrl: `/api/concierge/triage/${encodeURIComponent(planId)}/confirm`,
      ...(details.threadId ? { threadId: details.threadId } : {}),
    },
  };
}

async function dispatchConfirmedTriagePlan(opts: {
  app: FastifyInstance;
  conciergeThreadService: ConciergeThreadService;
  conciergeTriagePlanStore: IConciergeTriagePlanStore;
  conciergeInvestigationJobStore?: IConciergeInvestigationJobStore;
  evidenceStore?: import('../domains/concierge/concierge-search-context.js').ConciergeEvidenceStore;
  messageStore: IMessageStore;
  socketManager?: Pick<SocketManager, 'emitToUser'>;
  plan: TriagePlan;
  planId: string;
  userId: string;
}): Promise<{ statusCode?: number; body: Record<string, unknown> }> {
  const {
    app,
    conciergeThreadService,
    conciergeTriagePlanStore,
    conciergeInvestigationJobStore,
    evidenceStore,
    messageStore,
    socketManager,
    plan,
    planId,
    userId,
  } = opts;
  if (plan.intent === 'go') {
    await conciergeTriagePlanStore.updateStatus(planId, 'completed');
    return { body: { planId, status: 'completed', threadId: plan.target.threadId } };
  }
  if (plan.intent === 'investigate') {
    try {
      return await dispatchInvestigateTriage({
        conciergeTriagePlanStore,
        conciergeInvestigationJobStore,
        evidenceStore,
        plan,
        planId,
        userId,
      });
    } catch (err) {
      log.error({ err, planId }, 'InvestigationJob dispatch failed');
      return recordFailedTriageDispatch({
        conciergeTriagePlanStore,
        plan,
        planId,
        err,
        fallbackReason: 'Investigation dispatch failed',
        fallbackCode: 'INVESTIGATION_DISPATCH_FAILED',
      });
    }
  }

  try {
    await conciergeTriagePlanStore.updateStatus(planId, 'dispatched');
    if (plan.intent === 'relay') {
      return await dispatchRelayTriage({ app, conciergeThreadService, conciergeTriagePlanStore, plan, planId, userId });
    }
    return await dispatchProposeThreadTriage({
      app,
      conciergeThreadService,
      conciergeTriagePlanStore,
      messageStore,
      socketManager,
      plan,
      planId,
      userId,
    });
  } catch (err) {
    log.error({ err, planId }, 'TriagePlan dispatch failed');
    return recordFailedTriageDispatch({
      conciergeTriagePlanStore,
      plan,
      planId,
      err,
      fallbackReason: 'Triage dispatch failed',
      fallbackCode: 'TRIAGE_DISPATCH_FAILED',
    });
  }
}

async function dispatchRelayTriage(opts: {
  app: FastifyInstance;
  conciergeThreadService: ConciergeThreadService;
  conciergeTriagePlanStore: IConciergeTriagePlanStore;
  plan: TriagePlan;
  planId: string;
  userId: string;
}): Promise<{ body: Record<string, unknown> }> {
  const { app, conciergeThreadService, conciergeTriagePlanStore, plan, planId, userId } = opts;
  const { threadId, targetCats } = plan.target;
  if (!threadId || !targetCats?.length) throw new Error('Invalid relay target');

  const conciergeThreadId = await conciergeThreadService.findThreadId(userId);
  if (!conciergeThreadId) throw new Error('Concierge thread not found');

  const relayResult = await app.inject({
    method: 'POST',
    url: '/api/concierge/relay',
    payload: {
      targetThreadId: threadId,
      targetCats,
      originalText: plan.originalText,
      sourceMessageId: plan.sourceMessageId,
      conciergeThreadId,
    },
    headers: {
      'x-cat-cafe-user': userId,
      'content-type': 'application/json',
    },
  });

  if (relayResult.statusCode >= 400) {
    const { reason, code } = parseDispatchFailure(relayResult.statusCode, relayResult.body, 'Relay dispatch failed');
    throw new TriageDispatchError(reason, { code, upstreamStatus: relayResult.statusCode });
  }

  const relayBody = JSON.parse(relayResult.body) as { receiptId?: string };
  await conciergeTriagePlanStore.setResult(planId, { relayReceiptId: relayBody.receiptId });
  await conciergeTriagePlanStore.updateStatus(planId, 'completed');
  return { body: { planId, status: 'completed', relayReceiptId: relayBody.receiptId } };
}

async function dispatchProposeThreadTriage(opts: {
  app: FastifyInstance;
  conciergeThreadService: ConciergeThreadService;
  conciergeTriagePlanStore: IConciergeTriagePlanStore;
  messageStore: IMessageStore;
  socketManager?: Pick<SocketManager, 'emitToUser'>;
  plan: TriagePlan;
  planId: string;
  userId: string;
}): Promise<{ body: Record<string, unknown> }> {
  const { app, conciergeThreadService, conciergeTriagePlanStore, messageStore, socketManager, plan, planId, userId } =
    opts;
  const title = plan.target.query?.trim();
  if (!title) throw new Error('Invalid propose_thread target');

  const normalized = normalizeTargetCatsAgainstRegistry(plan.target.targetCats);
  if (!normalized.ok) {
    throw new TriageDispatchError(normalized.error, { code: 'INVALID_TARGET_CATS' });
  }

  const dispatchResult = await dispatchProposedThreadTask({
    app,
    conciergeThreadService,
    messageStore,
    socketManager,
    userId,
    title,
    taskContext: plan.originalText,
    sourceMessageId: plan.sourceMessageId,
    targetCats: normalized.targetCats,
    existingThreadId: plan.result?.proposedThreadId,
    existingIdempotencyKey: plan.result?.dispatchIdempotencyKey,
    previousTargetCats: plan.result?.dispatchedTargetCats,
    onThreadReady: async ({ threadId, dispatchIdempotencyKey, targetCats }) => {
      await conciergeTriagePlanStore.setResult(planId, {
        proposedThreadId: threadId,
        dispatchIdempotencyKey,
        ...(targetCats.length > 0 ? { dispatchedTargetCats: targetCats } : {}),
      });
    },
  });

  await conciergeTriagePlanStore.setResult(planId, {
    proposedThreadId: dispatchResult.threadId,
    dispatchIdempotencyKey: dispatchResult.dispatchIdempotencyKey,
    ...(dispatchResult.initialMessageId ? { initialMessageId: dispatchResult.initialMessageId } : {}),
    ...(dispatchResult.targetCats.length > 0 ? { dispatchedTargetCats: dispatchResult.targetCats } : {}),
  });
  await conciergeTriagePlanStore.updateStatus(planId, 'completed');

  return {
    body: {
      planId,
      status: 'completed',
      threadId: dispatchResult.threadId,
      ...(dispatchResult.initialMessageId ? { initialMessageId: dispatchResult.initialMessageId } : {}),
      ...(dispatchResult.targetCats.length > 0 ? { targetCats: dispatchResult.targetCats } : {}),
    },
  };
}

/** Default investigation deadline: 60 seconds */
const INVESTIGATION_DEADLINE_MS = 60_000;

async function dispatchInvestigateTriage(opts: {
  conciergeTriagePlanStore: IConciergeTriagePlanStore;
  conciergeInvestigationJobStore?: IConciergeInvestigationJobStore;
  evidenceStore?: import('../domains/concierge/concierge-search-context.js').ConciergeEvidenceStore;
  plan: TriagePlan;
  planId: string;
  userId: string;
}): Promise<{ statusCode?: number; body: Record<string, unknown> }> {
  const { conciergeTriagePlanStore, conciergeInvestigationJobStore, evidenceStore, plan, planId, userId } = opts;
  if (!conciergeInvestigationJobStore) {
    // Graceful degradation: store not wired up yet → fall back to confirmed-only
    return { body: { planId, status: 'confirmed' } };
  }
  if (!plan.target.query) {
    await conciergeTriagePlanStore.updateStatus(planId, 'failed');
    return { statusCode: 422, body: { error: 'Invalid investigate target: query is required' } };
  }

  const now = Date.now();
  const job: InvestigationJob = {
    id: randomUUID(),
    userId,
    triagePlanId: planId,
    query: plan.target.query,
    scope: ['memory', 'docs', 'feat_index'],
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    deadline: now + INVESTIGATION_DEADLINE_MS,
  };

  await conciergeInvestigationJobStore.create(job);
  await conciergeTriagePlanStore.setResult(planId, { investigationJobId: job.id });
  await conciergeTriagePlanStore.updateStatus(planId, 'dispatched');

  // Fire-and-forget: kick off async investigation worker.
  // The worker handles its own error recovery (→ failed transition).
  // Client polls GET /investigation/:jobId for status + report.
  executeInvestigation({
    jobId: job.id,
    jobStore: conciergeInvestigationJobStore,
    evidenceStore,
    triagePlanStore: conciergeTriagePlanStore,
  }).catch((err) => log.error({ err, jobId: job.id }, 'Investigation worker uncaught error'));

  log.info({ planId, jobId: job.id, query: plan.target.query }, 'InvestigationJob created');
  return { body: { planId, status: 'dispatched', investigationJobId: job.id } };
}

export const conciergeRoutes: FastifyPluginAsync<ConciergeRoutesOptions> = async (app, opts) => {
  const {
    conciergeConfigStore,
    conciergeThreadService,
    conciergeRelayStore,
    conciergeConfirmationStore,
    conciergeTriagePlanStore,
    conciergeInvestigationJobStore,
    messageStore,
    socketManager,
  } = opts;

  // GET /api/concierge/config — 获取用户前台猫配置
  app.get('/api/concierge/config', async (request, reply) => {
    if ((request.query as { view?: unknown }).view === 'native') {
      reply.header('Cache-Control', 'no-store');
      const access = requirePluginOwnerLocalAccess(request, 'read');
      if ('error' in access) return reply.code(access.status).send({ error: access.error });
      const settings = await opts.companionSettings();
      const config = { ...(await conciergeConfigStore.get(access.operator)), ...settings };
      const transitionInactive =
        !opts.withLiveConfigChange || opts.isLiveConfigChangePending?.(access.operator) === false;
      return { config, behaviorEnabled: settings.behaviorEnabled && transitionInactive };
    }
    if ((request.query as { view?: unknown }).view === 'settings') {
      reply.header('Cache-Control', 'no-store');
      const access = requirePluginOwnerLocalAccess(request, 'read');
      if ('error' in access) return reply.code(access.status).send({ error: access.error });
      try {
        const source = await readCompanionSettingsSource(
          conciergeConfigStore,
          opts.companionSettings,
          access.operator,
          opts.supportsLiveCarrier,
        );
        return reply.code(source.status === 'available' ? 200 : 503).send(source);
      } catch {
        return reply.code(503).send({ status: 'unavailable', reason: 'temporarily_unavailable' });
      }
    }
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }
    const config = await conciergeConfigStore.get(userId);
    return { config };
  });

  // PUT /api/concierge/config — 覆盖写入用户前台猫配置（TTL=0 持久化，铁律 5 LL-048）
  app.put('/api/concierge/config', async (request, reply) => {
    // Mutations require strict identity: session cookie OR X-Cat-Cafe-User (non-browser).
    // Browser requests without a session return null → 401 (prevents overwriting TTL=0
    // config for 'default-user' via trusted-origin fallback).
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }
    // Schema-validated partial update — prevents bad values poisoning TTL=0 persistent config
    const parseResult = patchConciergeConfigSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid config fields', details: parseResult.error.flatten().fieldErrors };
    }
    const patch = parseResult.data;
    let callStatus: 'unchanged' | 'stopped' = 'unchanged';
    let saveStarted = false;
    let writeTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectWriteDeadline: ((error: Error) => void) | undefined;
    const writeDeadline = new Promise<never>((_resolve, reject) => {
      rejectWriteDeadline = reject;
    });
    const save = async () => {
      saveStarted = true;
      // Read inside the serialized permission transition, after media is gone.
      const existing = await readConfigurationForChange(conciergeConfigStore, userId);
      const updated = { ...existing, ...patch };
      writeTimer = setTimeout(
        () => rejectWriteDeadline?.(new Error('Configuration write settlement unconfirmed')),
        opts.configWriteTimeoutMs ?? 3000,
      );
      writeTimer.unref();
      if (conciergeConfigStore.patch) await conciergeConfigStore.patch(userId, patch);
      else await conciergeConfigStore.put(userId, updated);
      return updated;
    };
    let updated: ConciergeConfig;
    try {
      const operation = opts.withLiveConfigChange
        ? opts.withLiveConfigChange(userId, save, patch, () => {
            callStatus = 'stopped';
          })
        : save();
      updated = await Promise.race([operation, writeDeadline]);
    } catch (error) {
      if (error instanceof ConfigurationReadFailedError)
        return reply.code(503).send({
          code: 'configuration_read_failed',
          phase: 'read',
          callStatus,
          error: 'Settings source unavailable; no settings write attempted',
        });
      if (!saveStarted && error instanceof LiveCallAlreadyActiveError) {
        return reply.code(409).send({
          code: 'config_change_in_progress',
          phase: 'admission',
          callStatus,
          error: 'Another call or settings transition is in progress; no settings write attempted',
        });
      }
      return reply.code(503).send(
        saveStarted
          ? {
              code: 'configuration_write_unconfirmed',
              phase: 'save',
              callStatus,
              error: 'Settings result unconfirmed; read current configuration',
            }
          : {
              code: 'live_teardown_unconfirmed',
              phase: 'stop',
              callStatus: 'stop_failed',
              error: 'Media stop unconfirmed; no settings write attempted',
            },
      );
    } finally {
      if (writeTimer) clearTimeout(writeTimer);
    }
    try {
      updated = await conciergeConfigStore.get(userId);
    } catch {
      return reply.code(503).send({
        code: 'configuration_write_unconfirmed',
        phase: 'readback',
        callStatus,
        error: 'Saved settings readback unconfirmed',
      });
    }
    return { config: updated, callStatus };
  });

  // Passive entry initialization discovers its owner carrier without creating or repairing it.
  app.get('/api/concierge/thread', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Identity required' });
    return { threadId: await conciergeThreadService.findThreadId(userId, { repairMetadata: false }) };
  });

  // POST /api/concierge/thread — 懒创建/获取 per-user concierge thread
  app.post('/api/concierge/thread', async (request, reply) => {
    // Mutations require strict identity (same as PUT above).
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }
    const threadId = await conciergeThreadService.getOrCreate(userId);
    return { threadId };
  });

  // POST /api/concierge/relay — 投递 relay 消息到目标 thread (§1a RelayReceipt + §1c EscalationContext)
  //
  // INV R1: 先落记录再投递（store.write 先于 cross_post dispatch）
  // INV R2: dispatch_failed 手动重试（不自动重试）
  // INV R3: 同一 receipt 重试用同一 clientMessageId（幂等）
  // INV-E1: originalText 非空且 sourceMessageId 存在（schema 硬校验）
  // INV-E2: 投递内容 = 原文段 + anchor + routing credentials 模板（机器拼接）
  app.post('/api/concierge/relay', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const parseResult = relaySchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid relay payload', details: parseResult.error.flatten().fieldErrors };
    }
    const { targetThreadId, targetCats, originalText, sourceMessageId, conciergeThreadId } = parseResult.data;

    // Check for existing receipt for retry (INV R3: reuse clientMessageId)
    const receiptId = randomUUID();
    // Cloud P1 fix: idempotencyKey must be a valid UUID (messages.schema.ts:22).
    // `relay-${receiptId}` fails z.string().uuid() → every dispatch would 400.
    // Use receiptId directly — it's already a UUID from randomUUID().
    const clientMessageId = receiptId;
    const now = Date.now();

    const receipt = {
      id: receiptId,
      userId,
      conciergeThreadId,
      targetThreadId,
      targetCats,
      originalText,
      sourceMessageId,
      clientMessageId,
      status: 'confirmed' as const,
      createdAt: now,
      updatedAt: now,
    };

    // R1: 先落记录再投递 — crash window 内可恢复
    await conciergeRelayStore.create(receipt);

    try {
      // R3: use receipt's clientMessageId for idempotent dispatch
      // INV-E2: relay content = user original text + routing credentials template
      const relayContent = buildRelayContent(originalText, conciergeThreadId, targetCats);

      // Dispatch via internal POST /api/messages (reuses full routing pipeline)
      const injectResult = await app.inject({
        method: 'POST',
        url: '/api/messages',
        payload: {
          content: relayContent,
          threadId: targetThreadId,
          mentions: targetCats,
          idempotencyKey: clientMessageId,
        },
        headers: {
          'x-cat-cafe-user': userId,
          'content-type': 'application/json',
        },
      });

      if (injectResult.statusCode >= 400) {
        log.warn(
          { receiptId, targetThreadId, statusCode: injectResult.statusCode, body: injectResult.body },
          'Relay dispatch failed',
        );
        await conciergeRelayStore.updateStatus(receiptId, 'dispatch_failed');
        reply.status(502);
        return { error: 'Relay dispatch failed', receiptId, status: 'dispatch_failed' };
      }

      // Dispatch succeeded
      await conciergeRelayStore.updateStatus(receiptId, 'dispatched');
      log.info({ receiptId, targetThreadId, targetCats }, 'Relay dispatched successfully');

      return { receiptId, status: 'dispatched' };
    } catch (err) {
      log.error({ err, receiptId }, 'Relay dispatch threw');
      await conciergeRelayStore.updateStatus(receiptId, 'dispatch_failed');
      reply.status(502);
      return { error: 'Relay dispatch failed', receiptId, status: 'dispatch_failed' };
    }
  });

  // POST /api/concierge/relay/:receiptId/retry — 手动重试失败的 relay (INV R2)
  app.post<{ Params: { receiptId: string } }>('/api/concierge/relay/:receiptId/retry', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { receiptId } = request.params;
    const receipt = await conciergeRelayStore.get(receiptId);
    if (!receipt || receipt.userId !== userId) {
      reply.status(404);
      return { error: 'Receipt not found' };
    }
    if (receipt.status !== 'dispatch_failed') {
      reply.status(409);
      return { error: `Cannot retry receipt in status: ${receipt.status}` };
    }

    // R3: reuse original clientMessageId for idempotency
    await conciergeRelayStore.updateStatus(receiptId, 'confirmed');

    try {
      const relayContent = buildRelayContent(receipt.originalText, receipt.conciergeThreadId, receipt.targetCats);
      const injectResult = await app.inject({
        method: 'POST',
        url: '/api/messages',
        payload: {
          content: relayContent,
          threadId: receipt.targetThreadId,
          mentions: receipt.targetCats,
          idempotencyKey: receipt.clientMessageId,
        },
        headers: {
          'x-cat-cafe-user': userId,
          'content-type': 'application/json',
        },
      });

      if (injectResult.statusCode >= 400) {
        await conciergeRelayStore.updateStatus(receiptId, 'dispatch_failed');
        reply.status(502);
        return { error: 'Retry dispatch failed', receiptId, status: 'dispatch_failed' };
      }

      await conciergeRelayStore.updateStatus(receiptId, 'dispatched');
      return { receiptId, status: 'dispatched' };
    } catch (err) {
      log.error({ err, receiptId }, 'Retry dispatch threw');
      await conciergeRelayStore.updateStatus(receiptId, 'dispatch_failed');
      reply.status(502);
      return { error: 'Retry dispatch failed', receiptId, status: 'dispatch_failed' };
    }
  });

  // POST /api/concierge/confirm — 更新确认卡状态 (§1b)
  app.post('/api/concierge/confirm', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const parseResult = confirmSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid confirm payload', details: parseResult.error.flatten().fieldErrors };
    }
    const { confirmationId, status } = parseResult.data;

    const confirmation = await conciergeConfirmationStore.get(confirmationId);
    if (!confirmation || confirmation.userId !== userId) {
      reply.status(404);
      return { error: 'Confirmation not found' };
    }
    // C1: only 'rendered' → 'confirmed' | 'cancelled' is valid
    if (confirmation.status !== 'rendered') {
      reply.status(409);
      return { error: `Cannot update confirmation in status: ${confirmation.status}` };
    }

    await conciergeConfirmationStore.updateStatus(confirmationId, status);
    return { confirmationId, status };
  });

  // GET /api/concierge/peek — 获取目标消息的前后上下文 (concierge_peek)
  app.get('/api/concierge/peek', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const parseResult = peekSchema.safeParse(request.query);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid peek query', details: parseResult.error.flatten().fieldErrors };
    }
    const { threadId, messageId, windowSize } = parseResult.data;

    // Fetch messages around the target (scoped to requesting user — cloud review P1)
    const allMessages = await messageStore.getByThread(threadId, 200, userId, {
      includeQueuedCatMessages: true,
    });
    const targetIdx = allMessages.findIndex((m) => m.id === messageId);

    // Cloud R2-P2 + R3-P1 + R4-P1 fix: if target is beyond the 200-message window,
    // verify the user actually owns messages in this thread before falling back to
    // unscoped getById. getByThread includes isSystemUserMessage results (system/
    // scheduler messages visible to all), so allMessages.length > 0 alone does NOT
    // prove user ownership — a non-owning user could bypass via system-message presence.
    // Defense: require at least one message with matching userId (not just system msgs).
    if (targetIdx === -1) {
      const userOwnsThread = allMessages.some((m) => m.userId === userId);
      if (!userOwnsThread) {
        // User has no owned messages in this thread — block access.
        reply.status(404);
        return { error: 'Target message not found in thread' };
      }
      const targetMsg = await messageStore.getById(messageId);
      if (!targetMsg || targetMsg.threadId !== threadId || targetMsg.deletedAt || !isTimelinePublished(targetMsg)) {
        reply.status(404);
        return { error: 'Target message not found in thread' };
      }
      // Target exists but is outside the recent window — return it as sole context
      return {
        window: [
          {
            id: targetMsg.id,
            content: targetMsg.content,
            catId: targetMsg.catId,
            userId: targetMsg.userId,
            timestamp: targetMsg.timestamp,
            isTarget: true,
          },
        ],
      };
    }

    const startIdx = Math.max(0, targetIdx - windowSize);
    const endIdx = Math.min(allMessages.length, targetIdx + windowSize + 1);
    const window = allMessages.slice(startIdx, endIdx).map((m) => ({
      id: m.id,
      content: m.content,
      catId: m.catId,
      userId: m.userId,
      timestamp: m.timestamp,
      isTarget: m.id === messageId,
    }));

    return { threadId, messageId, window };
  });

  // =========================================================================
  // Phase B routes (F229 Phase B: 总机能力)
  // =========================================================================

  // GET /api/concierge/confirmations — mount-time 批量查询确认状态
  // userId 从 session identity 解析（砚砚 P1: 不从 query 传）
  app.get('/api/concierge/confirmations', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }
    const confirmations = await conciergeConfirmationStore.listByUser(userId);
    const triageConfirmations = conciergeTriagePlanStore
      ? (await conciergeTriagePlanStore.listByUser(userId)).map(mapTriagePlanToConfirmation).filter((entry) => entry)
      : [];
    confirmations.push(...(triageConfirmations as PendingConfirmation[]));
    confirmations.sort((a, b) => b.createdAt - a.createdAt);
    return { confirmations };
  });

  // POST /api/concierge/propose-thread — propose_thread action 的后端执行面 (Phase B §2b)
  // 前端 CardBlock concierge_propose_thread → 此 endpoint → 创建新群聊并自动派发首条任务消息唤醒目标猫
  app.post('/api/concierge/propose-thread', async (request, reply) => {
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const parseResult = proposeThreadBodySchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid propose-thread payload', details: parseResult.error.flatten().fieldErrors };
    }
    const { title, description, targetCats, originalText, sourceMessageId, idempotencyKey, threadId } =
      parseResult.data;

    const normalized = normalizeTargetCatsAgainstRegistry(targetCats);
    if (!normalized.ok) {
      reply.status(422);
      return { error: normalized.error };
    }

    try {
      const dispatched = await dispatchProposedThreadTask({
        app,
        conciergeThreadService,
        messageStore,
        socketManager,
        userId,
        title,
        taskContext: originalText?.trim() || description,
        sourceMessageId,
        targetCats: normalized.targetCats,
        existingThreadId: threadId,
        requireExistingThread: Boolean(threadId),
        existingIdempotencyKey: idempotencyKey,
      });
      log.info(
        {
          threadId: dispatched.threadId,
          title,
          userId,
          targetCats: dispatched.targetCats,
          initialMessageId: dispatched.initialMessageId,
        },
        'Proposed thread created and initial task dispatched',
      );
      return buildProposeThreadSuccessResponse(title, dispatched);
    } catch (err) {
      if (err instanceof ProposedThreadNotFoundError) {
        reply.status(err.statusCode);
        return { error: err.message, code: err.code };
      }
      log.error({ err, title, userId }, 'Proposed thread initial task dispatch failed');
      reply.status(502);
      return buildProposeThreadFailureResponse(err, title, threadId, idempotencyKey);
    }
  });

  // GET /api/concierge/triage/:planId — 查询 TriagePlan 状态与失败详情（用于重试与恢复）
  app.get<{ Params: { planId: string } }>('/api/concierge/triage/:planId', async (request, reply) => {
    if (!conciergeTriagePlanStore) {
      reply.status(501);
      return { error: 'Triage not available' };
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }
    const { planId } = request.params;
    const plan = await conciergeTriagePlanStore.get(planId);
    if (!plan) {
      reply.status(404);
      return { error: 'Plan not found' };
    }
    if (plan.userId !== userId) {
      reply.status(403);
      return { error: 'Not your plan' };
    }
    return { plan };
  });

  // POST /api/concierge/triage — 创建 TriagePlan（INV T1: 先落 proposed 再出确认卡）
  app.post('/api/concierge/triage', async (request, reply) => {
    if (!conciergeTriagePlanStore) {
      reply.status(501);
      return { error: 'Triage not available' };
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const parseResult = triageSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid triage payload', details: parseResult.error.flatten().fieldErrors };
    }
    const { sourceMessageId, originalText, intent, target } = parseResult.data;

    const planId = randomUUID();
    const now = Date.now();
    const plan = {
      id: planId,
      userId,
      sourceMessageId,
      originalText,
      intent: intent as import('@cat-cafe/shared').TriagePlanIntent,
      target,
      status: 'proposed' as const,
      createdAt: now,
      updatedAt: now,
    };

    // T1: 先落记录再出确认卡
    await conciergeTriagePlanStore.create(plan);
    log.info({ planId, intent, userId }, 'TriagePlan created');

    return { planId, status: 'proposed' };
  });

  // POST /api/concierge/triage/:planId/confirm — 确认 TriagePlan（proposed → confirmed）
  app.post<{ Params: { planId: string } }>('/api/concierge/triage/:planId/confirm', async (request, reply) => {
    if (!conciergeTriagePlanStore) {
      reply.status(501);
      return { error: 'Triage not available' };
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { planId } = request.params;
    const loaded = await loadConfirmableTriagePlan(conciergeTriagePlanStore, planId, userId);
    if (!loaded.ok) {
      reply.status(loaded.statusCode);
      return { error: loaded.error };
    }
    const { plan } = loaded;

    const prepared = prepareConfirmDispatchPlan(plan, request.body);
    if (!prepared.ok) {
      reply.status(prepared.statusCode);
      return prepared.body;
    }

    const targetError = validateTriageTarget(prepared.dispatchPlan);
    if (targetError) {
      const claimedForFail = await conciergeTriagePlanStore.claimTransition(planId, plan.status, 'failed');
      reply.status(claimedForFail ? 422 : 409);
      return { error: claimedForFail ? targetError : 'Plan already processed by another request' };
    }

    // Atomic claim: current status → confirmed. Only the winner dispatches.
    // Supports both proposed → confirmed and failed → confirmed (retry).
    const claimed = await conciergeTriagePlanStore.claimTransition(planId, plan.status, 'confirmed');
    if (!claimed) {
      reply.status(409);
      return { error: 'Plan already confirmed or cancelled' };
    }
    log.info({ planId, intent: plan.intent }, 'TriagePlan confirmed');

    // Write selectedTargetCats AFTER claiming so a losing concurrent request cannot mutate targetCats.
    if (prepared.selectedTargetCatsToPersist) {
      await conciergeTriagePlanStore.setTargetCats(planId, prepared.selectedTargetCatsToPersist);
    }

    const { readInvestigationEvidence } = opts;
    const result = await dispatchConfirmedTriagePlan({
      app,
      conciergeThreadService,
      conciergeTriagePlanStore,
      conciergeInvestigationJobStore,
      evidenceStore: readInvestigationEvidence
        ? { search: (query) => readInvestigationEvidence(query, userId) }
        : opts.evidenceStore,
      messageStore,
      socketManager,
      plan: prepared.dispatchPlan,
      planId,
      userId,
    });
    if (result.statusCode) reply.status(result.statusCode);
    return result.body;
  });

  // POST /api/concierge/triage/:planId/cancel — 取消 TriagePlan（proposed → cancelled）
  app.post<{ Params: { planId: string } }>('/api/concierge/triage/:planId/cancel', async (request, reply) => {
    if (!conciergeTriagePlanStore) {
      reply.status(501);
      return { error: 'Triage not available' };
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { planId } = request.params;
    const plan = await conciergeTriagePlanStore.get(planId);
    if (!plan) {
      reply.status(404);
      return { error: 'Plan not found' };
    }
    if (plan.userId !== userId) {
      reply.status(403);
      return { error: 'Not your plan' };
    }
    // Fast-fail for obviously stale requests
    if (plan.status !== 'proposed') {
      reply.status(409);
      return { error: `Cannot cancel plan in status: ${plan.status}` };
    }

    // Atomic claim: proposed → cancelled (prevents race with concurrent confirm)
    const claimed = await conciergeTriagePlanStore.claimTransition(planId, 'proposed', 'cancelled');
    if (!claimed) {
      reply.status(409);
      return { error: 'Plan already confirmed or cancelled' };
    }
    log.info({ planId }, 'TriagePlan cancelled');

    return { planId, status: 'cancelled' };
  });

  // GET /api/concierge/investigation/:jobId — InvestigationJob 状态查询 (Phase B2)
  app.get<{ Params: { jobId: string } }>('/api/concierge/investigation/:jobId', async (request, reply) => {
    if (!conciergeInvestigationJobStore) {
      reply.status(501);
      return { error: 'Investigation not available' };
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { jobId } = request.params;
    const job = await conciergeInvestigationJobStore.get(jobId);
    if (!job) {
      reply.status(404);
      return { error: 'Investigation job not found' };
    }
    if (job.userId !== userId) {
      reply.status(403);
      return { error: 'Not your investigation job' };
    }

    // Deadline check: if job is past deadline and still active, auto-cancel (INV I3)
    if (isJobExpired(job)) {
      const cancelled = await conciergeInvestigationJobStore.claimTransition(job.id, job.status, 'cancelled');
      if (cancelled) {
        // Propagate cancellation to parent TriagePlan
        if (conciergeTriagePlanStore) {
          await conciergeTriagePlanStore.updateStatus(job.triagePlanId, 'cancelled');
        }
        log.info({ jobId: job.id }, 'InvestigationJob auto-cancelled (deadline expired)');
        const updated = await conciergeInvestigationJobStore.get(job.id);
        return { job: updated };
      }
    }

    return { job };
  });

  // POST /api/concierge/investigation/:jobId/cancel — 取消调查 (Phase B2)
  app.post<{ Params: { jobId: string } }>('/api/concierge/investigation/:jobId/cancel', async (request, reply) => {
    if (!conciergeInvestigationJobStore) {
      reply.status(501);
      return { error: 'Investigation not available' };
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const { jobId } = request.params;
    const job = await conciergeInvestigationJobStore.get(jobId);
    if (!job) {
      reply.status(404);
      return { error: 'Investigation job not found' };
    }
    if (job.userId !== userId) {
      reply.status(403);
      return { error: 'Not your investigation job' };
    }

    // Can only cancel active jobs (queued or running)
    if (job.status !== 'queued' && job.status !== 'running') {
      reply.status(409);
      return { error: `Cannot cancel investigation in status: ${job.status}` };
    }

    const claimed = await conciergeInvestigationJobStore.claimTransition(jobId, job.status, 'cancelled');
    if (!claimed) {
      reply.status(409);
      return { error: 'Investigation already completed or cancelled' };
    }
    // Propagate cancellation to parent TriagePlan
    if (conciergeTriagePlanStore) {
      await conciergeTriagePlanStore.updateStatus(job.triagePlanId, 'cancelled');
    }
    log.info({ jobId }, 'InvestigationJob cancelled by user');
    return { jobId, status: 'cancelled' };
  });
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build relay content (INV-E2): original text + anchor list + routing credentials template.
 * Machine-assembled, model only produces anchor selection.
 */
function buildRelayContent(originalText: string, conciergeThreadId: string, targetCats: string[]): string {
  const targetHandles = targetCats.map((c) => `@${c}`).join(' ');
  // R-review P1 fix (R2): neutralize line-start @mentions in user text.
  // The a2a-mentions router strips markdown prefixes (> , - , * , 1. ) before
  // checking startsWith('@') — so `> @codex` still routes after prefix strip.
  // Fix: insert ZWNJ (‌) between `> ` and the line content. After the
  // router strips `> `, it sees `‌@codex` which does NOT startsWith('@'),
  // so routing is skipped. ZWNJ is zero-width — display is identical.
  const ZWNJ = '‌';
  const quotedText = originalText
    .split('\n')
    .map((line) => `> ${ZWNJ}${line}`)
    .join('\n');
  return [
    `${targetHandles}`,
    '',
    '---',
    '**前台猫转达的消息：**',
    '',
    quotedText,
    '',
    '---',
    `*完成后请回复到前台 thread (cross_post threadId: ${conciergeThreadId})*`,
  ].join('\n');
}
