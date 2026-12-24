import { randomUUID } from 'node:crypto';
import { type CatId, catRegistry, type NativeSessionBinding } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify';
import { freezeExecutionWorkspace } from '../domains/cats/services/agents/invocation/execution-workspace.js';
import {
  captureInvocationL0Input,
  type OpeningIdentityReader,
} from '../domains/cats/services/agents/providers/l0-input-capture.js';
import type { AgentRegistry } from '../domains/cats/services/agents/registry/AgentRegistry.js';
import { ExecutionAdmissionConflict } from '../domains/cats/services/agents/registry/AgentServiceUnavailableError.js';
import type { ContextEpochOwner } from '../domains/cats/services/session/context/ContextEpochOwner.js';
import type { DeliveryCursorStore } from '../domains/cats/services/stores/ports/DeliveryCursorStore.js';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type {
  AgentService,
  ProviderCompactionObservation,
  ProviderNativeControlScope,
} from '../domains/cats/services/types.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';
import { resolveStrictUserId } from '../utils/request-identity.js';
import { nativeControlScope } from './native-session-target.js';

interface NativeSessionControlRouteOptions extends FastifyPluginOptions {
  readonly enabled: boolean;
  readonly readOpeningIdentity?: OpeningIdentityReader;
  readonly agentRegistry: AgentRegistry;
  readonly contextEpochOwner: ContextEpochOwner;
  readonly deliveryCursorStore: Pick<DeliveryCursorStore, 'getCursor' | 'getSeenCursor'>;
  readonly sessionChainStore: ISessionChainStore;
  readonly threadStore: IThreadStore;
  readonly isSessionBusy?: (threadId: string, catId: string, userId: string) => boolean;
}

interface NativeSessionControlRequest {
  Params: { threadId: string; catId: string };
  Body: { sessionId?: string } | undefined;
}

interface NativeCompactionTarget {
  readonly recordId: string;
  readonly workingDirectory?: string;
  readonly policyRevision: string;
  readonly catId: string;
  readonly threadId: string;
  readonly userId: string;
  readonly requestNativeCompaction: NonNullable<AgentService['requestNativeCompaction']>;
  readonly sessionId: string;
  readonly nativeSessionBinding?: NativeSessionBinding;
  readonly scope: ProviderNativeControlScope;
}

export async function nativeSessionControlRoutes(
  app: FastifyInstance,
  options: NativeSessionControlRouteOptions,
): Promise<void> {
  const compacting = new Set<string>();
  app.get<{ Params: { threadId: string } }>(
    '/api/threads/:threadId/native-compaction-capabilities',
    async (request, reply) => {
      const userId = resolveStrictUserId(request);
      if (!userId) return reply.status(401).send({ error: 'Identity required' });
      const thread = await options.threadStore.get(request.params.threadId);
      if (!thread) return reply.status(404).send({ error: 'Thread not found' });
      if (!canAccessThread(thread, userId)) return reply.status(403).send({ error: 'Access denied' });
      return {
        catIds: [...options.agentRegistry.getAllEntries()]
          .filter(([, service]) => options.enabled && !!service.requestNativeCompaction)
          .map(([catId]) => catId),
      };
    },
  );
  app.post<NativeSessionControlRequest>('/api/threads/:threadId/sessions/:catId/compact-native', (request, reply) =>
    handleNativeCompaction(request, reply, options, compacting),
  );
}

async function handleNativeCompaction(
  request: FastifyRequest<NativeSessionControlRequest>,
  reply: FastifyReply,
  options: NativeSessionControlRouteOptions,
  compacting: Set<string>,
): Promise<unknown> {
  const target = await resolveNativeCompactionTarget(request, reply, options);
  if (!target) return;
  const key = JSON.stringify([target.userId, target.threadId, target.catId]);
  if (compacting.has(key)) return reply.status(409).send({ error: 'Session is busy', code: 'NATIVE_SESSION_BUSY' });
  compacting.add(key);
  try {
    const frozenL0Input = target.nativeSessionBinding
      ? captureInvocationL0Input({
          catId: target.catId,
          userId: target.userId,
          catConfig: catRegistry.getOrThrow(target.catId).config,
          openingIdentity: await options.readOpeningIdentity?.(target.userId, target.catId),
        })
      : undefined;
    // Evidence canary, not a transactional guard: observeCompaction commits the
    // epoch transition before the second snapshot. A mismatch fails this UAT
    // journey but cannot roll the provider event back, and concurrent delivery
    // may conservatively produce the same failure.
    const cursorsBefore = await readCursorSnapshot(options.deliveryCursorStore, target);
    let observedDecision: Awaited<ReturnType<ContextEpochOwner['observeCompaction']>> | undefined;
    let observedEventId: string | undefined;
    const recordContextUsage = async (event: ProviderCompactionObservation) => {
      if (!event.contextUsage) return;
      const { usedTokens, windowTokens } = event.contextUsage;
      await options.sessionChainStore.update(target.recordId, {
        contextHealth: {
          usedTokens,
          windowTokens,
          fillRatio: usedTokens / windowTokens,
          source: 'exact',
          measuredAt: Date.now(),
        },
      });
    };
    const onObserved: NonNullable<Parameters<typeof target.requestNativeCompaction>[0]['onObserved']> = async (
      event,
    ) => {
      observedDecision = await options.contextEpochOwner.observeCompaction({
        userId: target.userId,
        catId: target.catId,
        threadId: target.threadId,
        event,
      });
      observedEventId = event.eventId;
      // The epoch owner is replay-aware; only a newly committed boundary may
      // advance the session record's compression count.
      if (!observedDecision.replayed)
        await options.sessionChainStore.recordCompressionEvent(target.recordId, target.policyRevision, event.eventId);
      await recordContextUsage(event);
    };
    const event = await target.requestNativeCompaction({
      ...(frozenL0Input ? { frozenL0Input } : {}),
      sessionId: target.sessionId,
      invocationId: `native-compact-${randomUUID()}`,
      timeoutMs: 120_000,
      scope: target.scope,
      userId: target.userId,
      workingDirectory: target.workingDirectory,
      ...(target.nativeSessionBinding ? { nativeSessionBinding: target.nativeSessionBinding } : {}),
      onObserved,
    });
    if (!event) return reply.status(409).send(unsupported());
    if ('outcome' in event) {
      const after = await readCursorSnapshot(options.deliveryCursorStore, target);
      if (after.delivery !== cursorsBefore.delivery || after.seen !== cursorsBefore.seen)
        return reply.status(502).send({ code: 'NATIVE_COMPACTION_CURSOR_CHANGED', error: 'Cursor state changed' });
      return reply.send({ outcome: 'not_needed', cursorState: 'preserved' });
    }
    if (observedEventId !== event.eventId) await onObserved(event);
    // A provider may publish the boundary before its transport settles and only
    // return the measured usage with the final event.
    else await recordContextUsage(event);
    const decision = observedDecision!;
    const cursorsAfter = await readCursorSnapshot(options.deliveryCursorStore, target);
    if (cursorsBefore.delivery !== cursorsAfter.delivery || cursorsBefore.seen !== cursorsAfter.seen) {
      return reply.status(502).send({
        error: 'Cursor state changed during native compaction',
        code: 'NATIVE_COMPACTION_CURSOR_CHANGED',
      });
    }
    return reply.send({
      outcome: 'observed',
      transition: decision.transition,
      replayed: decision.replayed,
      contextEpoch: decision.contextEpoch,
      contextMode: decision.contextMode,
      cursorState: 'preserved',
      ...(event.contextUsageStatus ? { contextUsageStatus: event.contextUsageStatus } : {}),
    });
  } catch (error) {
    const unavailable = isNativeSessionUnavailable(error);
    return reply.status(unavailable ? 409 : 502).send({
      error: unavailable ? 'Native session unavailable' : 'Provider compaction failed',
      code: unavailable ? 'NATIVE_SESSION_UNAVAILABLE' : 'NATIVE_COMPACTION_FAILED',
    });
  } finally {
    compacting.delete(key);
  }
}

async function readCursorSnapshot(
  cursorStore: Pick<DeliveryCursorStore, 'getCursor' | 'getSeenCursor'>,
  target: Pick<NativeCompactionTarget, 'userId' | 'catId' | 'threadId'>,
): Promise<{ delivery: string | undefined; seen: string | undefined }> {
  const catId = target.catId as CatId;
  const [delivery, seen] = await Promise.all([
    cursorStore.getCursor(target.userId, catId, target.threadId),
    cursorStore.getSeenCursor(target.userId, catId, target.threadId),
  ]);
  return { delivery, seen };
}

async function resolveNativeCompactionTarget(
  request: FastifyRequest<NativeSessionControlRequest>,
  reply: FastifyReply,
  options: NativeSessionControlRouteOptions,
): Promise<NativeCompactionTarget | null> {
  if (!options.enabled) return reply.status(404).send({ error: 'Not found' });
  const userId = resolveStrictUserId(request);
  if (!userId) return reply.status(401).send({ error: 'Identity required' });
  const { threadId, catId } = request.params;
  const thread = await options.threadStore.get(threadId);
  if (!thread) return reply.status(404).send({ error: 'Thread not found' });
  if (!canAccessThread(thread, userId)) return reply.status(403).send({ error: 'Access denied' });
  if (options.isSessionBusy?.(threadId, catId, userId)) {
    return reply.status(409).send({ error: 'Session is busy', code: 'NATIVE_SESSION_BUSY' });
  }
  if (!options.agentRegistry.has(catId)) return reply.status(409).send(unsupported());
  const session = await options.sessionChainStore.getActive(catId as CatId, threadId, userId);
  const service = options.agentRegistry.get(catId);
  const requestNativeCompaction = service.requestNativeCompaction?.bind(service);
  if (!session?.cliSessionId || !requestNativeCompaction) {
    return reply.status(409).send(unsupported());
  }
  if (request.body?.sessionId && request.body.sessionId !== session.cliSessionId)
    return reply.status(409).send({ error: 'Native session changed', code: 'NATIVE_SESSION_CHANGED' });
  const { directory, failure } = await resolveCompactionDirectory(options, session, userId);
  // Nowhere is proven to load the session: stop before the provider instead of
  // guessing a directory. The client shows a fixed notice for this code, so the
  // reason is both logged and returned.
  if (failure) {
    request.log.warn({ threadId, catId, reason: failure }, 'Native compaction working directory unavailable');
    return reply.status(409).send({
      error: 'Native session unavailable',
      code: 'NATIVE_SESSION_UNAVAILABLE',
      message: failure,
    });
  }
  return {
    recordId: session.id,
    workingDirectory: directory,
    policyRevision: session.appliedPolicy?.revision ?? 'native-control',
    userId,
    threadId,
    catId,
    requestNativeCompaction,
    sessionId: session.cliSessionId,
    scope: nativeControlScope(session, thread.projectPath),
    ...(session.nativeSessionBinding ? { nativeSessionBinding: session.nativeSessionBinding } : {}),
  };
}

/**
 * The directory a compact must load the session in. An ACP carrier never
 * stores one on its session record: a turn resolves it from the thread, so the
 * compact resolves it the same way instead of using the service root. A
 * recorded directory is exact and needs no thread lookup.
 */
async function resolveCompactionDirectory(
  options: NativeSessionControlRouteOptions,
  session: { readonly threadId: string; readonly workingDirectory?: string },
  userId: string,
): Promise<{ readonly directory?: string; readonly failure?: string }> {
  if (session.workingDirectory) return { directory: session.workingDirectory };
  try {
    const workspace = await freezeExecutionWorkspace({
      threadStore: options.threadStore,
      threadId: session.threadId,
      userId,
    });
    return { directory: workspace.workingDirectory };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}

function isNativeSessionUnavailable(error: unknown): boolean {
  return (
    error instanceof ExecutionAdmissionConflict ||
    (error instanceof Error &&
      (error.message === 'codex_native_session_owner_unavailable' ||
        error.message === 'agy_native_session_owner_unavailable' ||
        error.message === 'mcode_native_session_owner_unavailable' ||
        error.message === 'ACP session already has an active or closing turn' ||
        error.message.includes('already has an active host lease')))
  );
}

function unsupported(): { error: string; code: string } {
  return { error: 'Native compaction unsupported', code: 'NATIVE_COMPACTION_UNSUPPORTED' };
}
