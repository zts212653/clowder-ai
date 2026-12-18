import { randomUUID } from 'node:crypto';
import type { CatId, NativeSessionBinding } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify';
import type { AgentRegistry } from '../domains/cats/services/agents/registry/AgentRegistry.js';
import type { ContextEpochOwner } from '../domains/cats/services/session/context/ContextEpochOwner.js';
import type { DeliveryCursorStore } from '../domains/cats/services/stores/ports/DeliveryCursorStore.js';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';
import { resolveStrictUserId } from '../utils/request-identity.js';

interface NativeSessionControlRouteOptions extends FastifyPluginOptions {
  readonly enabled: boolean | ((catId: string) => boolean);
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
  readonly service: ReturnType<AgentRegistry['get']>;
  readonly sessionId: string;
  readonly nativeSessionBinding?: NativeSessionBinding;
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
          .filter(([catId, service]) => compactionEnabled(options, catId) && !!service.requestNativeCompaction)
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
    // Evidence canary, not a transactional guard: observeCompaction commits the
    // epoch transition before the second snapshot. A mismatch fails this UAT
    // journey but cannot roll the provider event back, and concurrent delivery
    // may conservatively produce the same failure.
    const cursorsBefore = await readCursorSnapshot(options.deliveryCursorStore, target);
    let observedDecision: Awaited<ReturnType<ContextEpochOwner['observeCompaction']>> | undefined;
    let observedEventId: string | undefined;
    const onObserved: NonNullable<
      Parameters<NonNullable<typeof target.service.requestNativeCompaction>>[0]['onObserved']
    > = async (event) => {
      if (observedEventId !== event.eventId) {
        observedDecision = await options.contextEpochOwner.observeCompaction({
          userId: target.userId,
          catId: target.catId,
          threadId: target.threadId,
          event,
        });
        observedEventId = event.eventId;
        if (!observedDecision.replayed)
          await options.sessionChainStore.recordCompressionEvent(target.recordId, target.policyRevision, event.eventId);
      }
      if (event.contextUsage) {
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
      }
    };
    const event = await target.service.requestNativeCompaction?.({
      sessionId: target.sessionId,
      invocationId: `native-compact-${randomUUID()}`,
      timeoutMs: 120_000,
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
    await onObserved(event);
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
  if (!compactionEnabled(options, request.params.catId)) return reply.status(404).send({ error: 'Not found' });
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
  if (!session?.cliSessionId || !service.requestNativeCompaction) {
    return reply.status(409).send(unsupported());
  }
  if (request.body?.sessionId && request.body.sessionId !== session.cliSessionId)
    return reply.status(409).send({ error: 'Native session changed', code: 'NATIVE_SESSION_CHANGED' });
  return {
    recordId: session.id,
    workingDirectory: session.workingDirectory,
    policyRevision: session.appliedPolicy?.revision ?? 'native-control',
    userId,
    threadId,
    catId,
    service,
    sessionId: session.cliSessionId,
    ...(session.nativeSessionBinding ? { nativeSessionBinding: session.nativeSessionBinding } : {}),
  };
}

function compactionEnabled(options: NativeSessionControlRouteOptions, catId: string): boolean {
  return typeof options.enabled === 'function' ? options.enabled(catId) : options.enabled;
}

function isNativeSessionUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === 'codex_native_session_owner_unavailable' ||
      error.message === 'agy_native_session_owner_unavailable' ||
      error.message === 'mcode_native_session_owner_unavailable' ||
      error.message === 'ACP session has an active lease; refusing concurrent ownership' ||
      error.message.includes('already has an active host lease'))
  );
}

function unsupported(): { error: string; code: string } {
  return { error: 'Native compaction unsupported', code: 'NATIVE_COMPACTION_UNSUPPORTED' };
}
