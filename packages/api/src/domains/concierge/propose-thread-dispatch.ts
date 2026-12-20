/**
 * Proposed-thread creation & initial task wake dispatch for Catball (猫猫球 / F229).
 *
 * Ensures confirming a new task/thread in Catball:
 * 1. Creates (or idempotently reuses on retry) the target thread with `preferredCats`.
 * 2. Persists checkpoint metadata (`proposedThreadId`, `dispatchIdempotencyKey`) before dispatch.
 * 3. Dispatches the complete task context into the new thread via canonical `POST /api/messages`
 *    so the assigned cat(s) are admitted as participants and woken immediately.
 * 4. Surfaces structured failure details on dispatch errors so callers can retry without
 *    duplicating threads or messages.
 */

import { randomUUID } from 'node:crypto';
import type { CatId } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import type { SocketManager } from '../../infrastructure/websocket/index.js';
import { primaryMentionHandleForCatId } from '../../utils/cat-mention-handle.js';
import type { IMessageStore } from '../cats/services/stores/ports/MessageStore.js';
import type { ConciergeThreadService } from './ConciergeThreadService.js';

const ZWNJ = '\u200C';

export class TriageDispatchError extends Error {
  readonly code: string;
  readonly upstreamStatus?: number;
  readonly threadId?: string;
  readonly dispatchIdempotencyKey?: string;
  readonly dispatchedTargetCats?: string[];

  constructor(
    message: string,
    details: {
      code: string;
      upstreamStatus?: number;
      threadId?: string;
      dispatchIdempotencyKey?: string;
      dispatchedTargetCats?: string[];
    },
  ) {
    super(message);
    this.name = 'TriageDispatchError';
    this.code = details.code;
    this.upstreamStatus = details.upstreamStatus;
    this.threadId = details.threadId;
    this.dispatchIdempotencyKey = details.dispatchIdempotencyKey;
    this.dispatchedTargetCats = details.dispatchedTargetCats;
  }
}

export class ProposedThreadNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'PROPOSED_THREAD_NOT_FOUND';

  constructor(message = 'Proposed thread not found or no longer accessible') {
    super(message);
    this.name = 'ProposedThreadNotFoundError';
  }
}

export function parseDispatchFailure(
  statusCode: number,
  rawBody: string,
  fallbackPrefix = 'Initial task dispatch failed',
): { reason: string; code: string } {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: unknown;
      detail?: unknown;
      message?: unknown;
      code?: unknown;
    };
    const errorText = typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim() : '';
    const detailText = typeof parsed.detail === 'string' && parsed.detail.trim() ? parsed.detail.trim() : '';
    const messageText = typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : '';
    const reason = errorText || detailText || messageText || `${fallbackPrefix} (HTTP ${statusCode})`;
    const code =
      typeof parsed.code === 'string' && parsed.code.trim() ? parsed.code.trim() : 'PROPOSE_THREAD_DISPATCH_FAILED';
    return { reason, code };
  } catch {
    return {
      reason: `${fallbackPrefix} (HTTP ${statusCode})`,
      code: 'PROPOSE_THREAD_DISPATCH_FAILED',
    };
  }
}

function sameTargetCatList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a) return b.length === 0;
  if (a.length !== b.length) return false;
  return a.every((cat, idx) => cat === b[idx]);
}

export function buildProposedThreadInitialContent(input: {
  title: string;
  taskContext: string;
  targetCats: readonly string[];
  conciergeThreadId?: string | null;
}): string {
  const { title, taskContext, targetCats, conciergeThreadId } = input;
  const trimmedTitle = title.trim();
  const trimmedContext = taskContext.trim() || trimmedTitle;
  const lines: string[] = [];

  if (targetCats.length > 0) {
    const handles = targetCats.map((catId) => primaryMentionHandleForCatId(catId) ?? `@${catId}`).join(' ');
    lines.push(handles, '');
  }

  if (trimmedTitle) {
    lines.push(`**任务主题：** ${trimmedTitle}`, '');
  }

  // When explicit targetCats own routing, neutralize line-start @mentions in quoted user text
  // with ZWNJ (matches buildRelayContent R2 P1 fix) so stray @mentions never hijack routing.
  const quotePrefix = targetCats.length > 0 ? `> ${ZWNJ}` : '> ';
  const quotedContext = trimmedContext
    .split('\n')
    .map((line) => `${quotePrefix}${line}`)
    .join('\n');

  lines.push('**任务上下文（来自猫猫球）：**', '', quotedContext, '', '请直接开始处理上述任务。');

  if (conciergeThreadId) {
    lines.push('', `*来源对话：猫猫球 (threadId: ${conciergeThreadId})*`);
  }

  return lines.join('\n');
}

async function resolveTaskContext(input: {
  explicitText?: string;
  title: string;
  sourceMessageId?: string;
  userId: string;
  messageStore: IMessageStore;
}): Promise<string> {
  const trimmed = input.explicitText?.trim();
  if (trimmed) return trimmed;

  if (input.sourceMessageId && typeof input.messageStore.getById === 'function') {
    try {
      const sourceMsg = await input.messageStore.getById(input.sourceMessageId);
      if (
        sourceMsg &&
        sourceMsg.userId === input.userId &&
        !sourceMsg.deletedAt &&
        sourceMsg.from?.kind === 'user' &&
        sourceMsg.content.trim()
      ) {
        return sourceMsg.content.trim();
      }
    } catch {
      // Best-effort source message recovery; fall back to task title.
    }
  }

  return input.title.trim();
}

export interface DispatchProposedThreadTaskInput {
  app: FastifyInstance;
  conciergeThreadService: ConciergeThreadService;
  messageStore: IMessageStore;
  socketManager?: Pick<SocketManager, 'emitToUser'>;
  userId: string;
  title: string;
  taskContext?: string;
  sourceMessageId?: string;
  targetCats?: readonly string[];
  existingThreadId?: string;
  /** When true, an invalid/unowned existingThreadId fails with 404 instead of creating a new thread. */
  requireExistingThread?: boolean;
  existingIdempotencyKey?: string;
  previousTargetCats?: readonly string[];
  /** Invoked after thread creation/reuse and before POST /api/messages for crash/retry checkpointing. */
  onThreadReady?: (checkpoint: {
    threadId: string;
    dispatchIdempotencyKey: string;
    targetCats: string[];
  }) => Promise<void>;
}

export interface DispatchProposedThreadTaskResult {
  threadId: string;
  initialMessageId?: string;
  dispatchIdempotencyKey: string;
  targetCats: string[];
}

async function ensureProposedThread(opts: {
  conciergeThreadService: ConciergeThreadService;
  socketManager?: Pick<SocketManager, 'emitToUser'>;
  userId: string;
  trimmedTitle: string;
  resolvedContext: string;
  effectiveTargetCats: readonly string[];
  existingThreadId?: string;
  requireExistingThread?: boolean;
}): Promise<{ threadId: string; reusedThread: boolean }> {
  const {
    conciergeThreadService,
    socketManager,
    userId,
    trimmedTitle,
    resolvedContext,
    effectiveTargetCats,
    existingThreadId,
    requireExistingThread,
  } = opts;

  if (existingThreadId) {
    const active = await conciergeThreadService.getOwnedActiveThread(userId, existingThreadId);
    if (active) {
      if (effectiveTargetCats.length > 0) {
        await conciergeThreadService.syncProposedThreadPreferredCats(active.id, effectiveTargetCats as CatId[]);
      }
      return { threadId: active.id, reusedThread: true };
    }
    if (requireExistingThread) {
      throw new ProposedThreadNotFoundError();
    }
  }

  const threadId = await conciergeThreadService.createProposedThread(userId, trimmedTitle, resolvedContext, {
    preferredCats: effectiveTargetCats.length > 0 ? (effectiveTargetCats as CatId[]) : undefined,
  });
  if (socketManager) {
    const createdThread = await conciergeThreadService.getOwnedActiveThread(userId, threadId);
    if (createdThread) {
      socketManager.emitToUser(userId, 'thread_created', createdThread);
    }
  }
  return { threadId, reusedThread: false };
}

function resolveDispatchIdempotencyKey(opts: {
  existingThreadId?: string;
  reusedThread: boolean;
  existingIdempotencyKey?: string;
  previousTargetCats?: readonly string[];
  effectiveTargetCats: readonly string[];
}): string {
  const { existingThreadId, reusedThread, existingIdempotencyKey, previousTargetCats, effectiveTargetCats } = opts;
  const threadReplaced = Boolean(existingThreadId && !reusedThread);
  const targetCatsUnchanged =
    previousTargetCats === undefined || sameTargetCatList(previousTargetCats, effectiveTargetCats);
  if (!threadReplaced && existingIdempotencyKey && targetCatsUnchanged) {
    return existingIdempotencyKey;
  }
  return randomUUID();
}

function extractInitialMessageId(rawBody: string): string | undefined {
  try {
    const parsed = JSON.parse(rawBody) as { userMessageId?: unknown; id?: unknown };
    if (typeof parsed.userMessageId === 'string' && parsed.userMessageId) return parsed.userMessageId;
    if (typeof parsed.id === 'string' && parsed.id) return parsed.id;
  } catch {
    // Non-JSON 2xx stub response — treat dispatch as accepted without message ID
  }
  return undefined;
}

async function postInitialTaskMessage(opts: {
  app: FastifyInstance;
  userId: string;
  threadId: string;
  content: string;
  effectiveTargetCats: string[];
  dispatchIdempotencyKey: string;
}): Promise<string | undefined> {
  const { app, userId, threadId, content, effectiveTargetCats, dispatchIdempotencyKey } = opts;
  let injectResult: Awaited<ReturnType<FastifyInstance['inject']>>;
  try {
    injectResult = await app.inject({
      method: 'POST',
      url: '/api/messages',
      payload: {
        content,
        threadId,
        ...(effectiveTargetCats.length > 0 ? { mentions: effectiveTargetCats } : {}),
        idempotencyKey: dispatchIdempotencyKey,
      },
      headers: {
        'x-cat-cafe-user': userId,
        'content-type': 'application/json',
      },
    });
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : 'Initial task dispatch threw unexpectedly';
    throw new TriageDispatchError(reason, {
      code: 'PROPOSE_THREAD_DISPATCH_FAILED',
      threadId,
      dispatchIdempotencyKey,
      dispatchedTargetCats: effectiveTargetCats,
    });
  }

  if (injectResult.statusCode >= 400) {
    const { reason, code } = parseDispatchFailure(injectResult.statusCode, injectResult.body);
    throw new TriageDispatchError(reason, {
      code,
      upstreamStatus: injectResult.statusCode,
      threadId,
      dispatchIdempotencyKey,
      dispatchedTargetCats: effectiveTargetCats,
    });
  }

  return extractInitialMessageId(injectResult.body);
}

export async function dispatchProposedThreadTask(
  input: DispatchProposedThreadTaskInput,
): Promise<DispatchProposedThreadTaskResult> {
  const {
    app,
    conciergeThreadService,
    messageStore,
    socketManager,
    userId,
    title,
    taskContext,
    sourceMessageId,
    existingThreadId,
    requireExistingThread,
    existingIdempotencyKey,
    previousTargetCats,
    onThreadReady,
  } = input;

  const trimmedTitle = title.trim();
  const effectiveTargetCats = Array.from(new Set((input.targetCats ?? []).filter(Boolean)));
  const resolvedContext = await resolveTaskContext({
    explicitText: taskContext,
    title: trimmedTitle,
    sourceMessageId,
    userId,
    messageStore,
  });

  // 1. Reuse existing thread on retry, or create a fresh thread with preferredCats.
  const { threadId, reusedThread } = await ensureProposedThread({
    conciergeThreadService,
    socketManager,
    userId,
    trimmedTitle,
    resolvedContext,
    effectiveTargetCats,
    existingThreadId,
    requireExistingThread,
  });

  // 2. Preserve idempotencyKey unless the previous thread had to be replaced or targetCats changed.
  const dispatchIdempotencyKey = resolveDispatchIdempotencyKey({
    existingThreadId,
    reusedThread,
    existingIdempotencyKey,
    previousTargetCats,
    effectiveTargetCats,
  });

  // 3. Persist threadId + idempotencyKey checkpoint before dispatching so retry never duplicates threads.
  await onThreadReady?.({
    threadId,
    dispatchIdempotencyKey,
    targetCats: effectiveTargetCats,
  });

  // 4. Build complete task prompt and dispatch through canonical POST /api/messages.
  const conciergeThreadId = await conciergeThreadService.findThreadId(userId);
  const content = buildProposedThreadInitialContent({
    title: trimmedTitle,
    taskContext: resolvedContext,
    targetCats: effectiveTargetCats,
    conciergeThreadId,
  });

  const initialMessageId = await postInitialTaskMessage({
    app,
    userId,
    threadId,
    content,
    effectiveTargetCats,
    dispatchIdempotencyKey,
  });

  return {
    threadId,
    ...(initialMessageId ? { initialMessageId } : {}),
    dispatchIdempotencyKey,
    targetCats: effectiveTargetCats,
  };
}
