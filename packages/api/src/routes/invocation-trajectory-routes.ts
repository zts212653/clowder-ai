import type { InvocationTrajectorySummary, SessionRecord } from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import { resolveCanonicalInvocationTrajectory } from '../domains/cats/services/session/CanonicalInvocationTrajectoryResolver.js';
import { catMayReadSession } from '../domains/cats/services/session/session-scope.js';
import type { TranscriptEvent } from '../domains/cats/services/session/TranscriptReader.js';
import {
  filterThreadRecords,
  resolveThreadAccess,
  threadAccessDeniedBody,
} from '../domains/cats/services/session/thread-access-policy.js';
import {
  projectRequestGenerationGaps,
  projectRequestGenerations,
} from '../domains/cats/services/session/transcript-index/RequestGenerationProjector.js';
import {
  requestGenerationSourceKey,
  resolveRequestGenerationSourceStates,
} from '../domains/cats/services/session/transcript-index/request-generation-source-policy.js';
import type { InvocationListBoundary } from '../domains/cats/services/session/transcript-index/transcript-invocation-index-types.js';
import type { TranscriptReadObserver } from '../domains/cats/services/session/transcript-index/transcript-read-observer.js';
import type { TranscriptReadStage } from '../infrastructure/transcript-read-diagnostics.js';
import {
  resolveDirectLocalAuthorizationUserId,
  resolveSessionUserId,
  resolveUserId,
} from '../utils/request-identity.js';
import { createCueAvailabilityReader } from './memory/cue-source-display-provider.js';
import { createPersonCueAvailabilityReader } from './memory/people-recall-display-provider.js';
import { createTasteCueAvailabilityReader } from './memory/taste-cue-display-provider.js';
import { strictParseTranscriptInteger } from './session-transcript-route-helpers.js';
import type { ReadableSession, SessionTranscriptRouteOptions } from './session-transcript-route-types.js';
import { withTranscriptReadSignal } from './transcript-read-cancellation.js';

interface InvocationTrajectoryRouteDependencies {
  stores: Pick<
    SessionTranscriptRouteOptions,
    'invocationRecordStore' | 'turnExecutionStore' | 'sessionChainStore' | 'threadStore'
  >;
  listInvocationSummaries: (
    sessions: SessionRecord[],
    limit: number,
    userId: string,
    signal?: AbortSignal,
    before?: InvocationListBoundary,
  ) => Promise<{
    invocations: InvocationTrajectorySummary[];
    pinned?: InvocationTrajectorySummary[];
    total: number;
    nextCursor?: string;
  }>;
  readInvocationEvents: (
    sessions: ReadableSession[],
    invocationId: string,
    signal?: AbortSignal,
    observer?: TranscriptReadObserver,
  ) => Promise<ReadonlyMap<string, readonly TranscriptEvent[]>>;
  createReadObserver?: (requestId: string, stage: TranscriptReadStage) => TranscriptReadObserver | undefined;
  messageStore?: SessionTranscriptRouteOptions['messageStore'];
  keyedContentDigest?: (value: string) => Promise<string>;
  readProfile?: SessionTranscriptRouteOptions['readProfile'];
  peopleSourceProvider?: SessionTranscriptRouteOptions['peopleSourceProvider'];
  tasteSourceProvider?: SessionTranscriptRouteOptions['tasteSourceProvider'];
  cueSourceProvider?: SessionTranscriptRouteOptions['cueSourceProvider'];
  readOwnedSeedAvailability?: SessionTranscriptRouteOptions['readOwnedSeedAvailability'];
}

export function registerInvocationTrajectoryRoutes(
  app: FastifyInstance,
  dependencies: InvocationTrajectoryRouteDependencies,
): void {
  const { invocationRecordStore, turnExecutionStore, sessionChainStore, threadStore } = dependencies.stores;

  app.get<{
    Params: { invocationId: string };
    Querystring: { threadId?: string; sessionId?: string };
  }>('/api/invocations/:invocationId/trajectory', async (request, reply) => {
    const userId = resolveUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Identity required', code: 'IDENTITY_REQUIRED' });
    if (!turnExecutionStore) {
      return reply
        .status(503)
        .send({ error: 'Invocation resolver unavailable', code: 'INVOCATION_RESOLVER_UNAVAILABLE' });
    }
    const result = await withTranscriptReadSignal(request, reply, (signal) =>
      resolveCanonicalInvocationTrajectory(
        {
          invocationId: request.params.invocationId,
          userId,
          threadIdHint: request.query.threadId,
          sessionIdHint: request.query.sessionId,
          callerCatId: request.headers['x-cat-id'] as string | undefined,
          signal,
        },
        {
          invocationRecordStore,
          turnExecutionStore,
          sessionChainStore,
          threadStore,
          readInvocationEvents: dependencies.readInvocationEvents,
        },
      ),
    );
    return reply.status(result.status).send(result.body);
  });

  app.get<{
    Params: { invocationId: string };
    Querystring: { threadId?: string; sessionId?: string; reveal?: string };
  }>('/api/invocations/:invocationId/request-generations', async (request, reply) => {
    const userId = resolveUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Identity required', code: 'IDENTITY_REQUIRED' });
    if (!turnExecutionStore) {
      return reply
        .status(503)
        .send({ error: 'Invocation resolver unavailable', code: 'INVOCATION_RESOLVER_UNAVAILABLE' });
    }
    if (request.query.reveal !== undefined && request.query.reveal !== 'exact') {
      return reply.status(400).send({ error: 'Invalid reveal mode', code: 'INVOCATION_GENERATION_REVEAL_INVALID' });
    }
    // The resolver has already read every authorized candidate and selected the
    // matching sessions. Reuse that request's snapshot instead of hydrating it
    // again; the next HTTP request still performs its own fresh read.
    let canonicalEvents: ReadonlyMap<string, readonly TranscriptEvent[]> = new Map();
    const readCanonicalEvents = async (sessions: ReadableSession[], invocationId: string, signal?: AbortSignal) => {
      let observer: TranscriptReadObserver | undefined;
      try {
        observer = dependencies.createReadObserver?.(request.id, 'canonical');
      } catch {
        /* Observation is optional. */
      }
      canonicalEvents = await dependencies.readInvocationEvents(sessions, invocationId, signal, observer);
      return canonicalEvents;
    };
    const result = await withTranscriptReadSignal(request, reply, (signal) =>
      resolveCanonicalInvocationTrajectory(
        {
          invocationId: request.params.invocationId,
          userId,
          threadIdHint: request.query.threadId,
          sessionIdHint: request.query.sessionId,
          callerCatId: request.headers['x-cat-id'] as string | undefined,
          signal,
        },
        {
          invocationRecordStore,
          turnExecutionStore,
          sessionChainStore,
          threadStore,
          readInvocationEvents: readCanonicalEvents,
        },
      ),
    );
    if (result.status !== 200) return reply.status(result.status).send(result.body);
    const sessionIds = result.body.sessionIds ?? [result.body.sessionId];
    const sessions = await Promise.all(sessionIds.map((sessionId) => sessionChainStore.get(sessionId)));
    if (sessions.some((session) => !session)) {
      return reply
        .status(409)
        .send({ error: 'Invocation session chain changed during read', code: 'INVOCATION_SESSION_CHAIN_CHANGED' });
    }
    try {
      const events = sessionIds.flatMap((sessionId) => [...(canonicalEvents.get(sessionId) ?? [])]);
      const hidden = projectRequestGenerations(events);
      const gaps = projectRequestGenerationGaps(events);
      let generations = hidden;
      if (request.query.reveal === 'exact') {
        const sourceRefs = hidden.flatMap(({ envelope }) => envelope.channels.flatMap((channel) => channel.sourceRefs));
        const states = await withTranscriptReadSignal(request, reply, (signal) => {
          const threadId = result.body.threadId;
          const invocationId = request.params.invocationId;
          const catId = (sessions[0] as ReadableSession).catId;
          const scope = { ownerUserId: userId, threadId, invocationId };
          const privateOwner =
            resolveSessionUserId(request) === userId || resolveDirectLocalAuthorizationUserId(request) === userId;
          const readOwnedSeed = dependencies.readOwnedSeedAvailability;
          const cueAvailability = (target: Parameters<typeof createCueAvailabilityReader>[4]) =>
            createCueAvailabilityReader(dependencies.cueSourceProvider, request, scope, signal, target);
          return resolveRequestGenerationSourceStates(sourceRefs, {
            userId,
            threadId,
            invocationId,
            catId,
            messageStore: dependencies.messageStore,
            threadStore,
            keyedContentDigest: dependencies.keyedContentDigest,
            readProfile: dependencies.readProfile,
            readPersonCueAvailability: createPersonCueAvailabilityReader(
              dependencies.peopleSourceProvider,
              request,
              { ownerUserId: userId, threadId, invocationId },
              signal,
            ),
            readEventCueAvailability: cueAvailability({ family: 'event' }),
            readProfileCueAvailability: cueAvailability({ family: 'profile' }),
            readEvidenceCueAvailability: cueAvailability({ family: 'evidence' }),
            readMatterCueAvailability: cueAvailability({ family: 'matter', consumerCatId: catId }),
            readThreadOverviewCueAvailability: cueAvailability({ family: 'thread_overview', consumerCatId: catId }),
            readOwnedSeedCueAvailability: readOwnedSeed
              ? async ({ anchor, revision }) => {
                  if (!privateOwner) return { status: 'not_available', invalidationReason: 'scope_revoked' };
                  signal.throwIfAborted();
                  request.assertSessionCurrent?.();
                  const result = await readOwnedSeed({ ownerUserId: userId, consumerCatId: catId, anchor, revision });
                  signal.throwIfAborted();
                  request.assertSessionCurrent?.();
                  return result;
                }
              : undefined,
            readTasteCueAvailability: createTasteCueAvailabilityReader(
              dependencies.tasteSourceProvider,
              request,
              { ownerUserId: userId, threadId, invocationId },
              signal,
            ),
          });
        });
        generations = projectRequestGenerations(
          events,
          (sourceRef) => states.get(requestGenerationSourceKey(sourceRef)) ?? 'unknown',
        );
      }
      return reply.send({
        invocationId: request.params.invocationId,
        threadId: result.body.threadId,
        generations,
        gaps,
      });
    } catch {
      return reply.status(409).send({
        error: 'Invocation request-generation evidence is inconsistent',
        code: 'INVOCATION_GENERATION_INTEGRITY_MISMATCH',
      });
    }
  });

  app.get<{
    Params: { threadId: string };
    Querystring: { limit?: string; cursor?: string };
  }>('/api/threads/:threadId/invocations', async (request, reply) => {
    const userId = resolveUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Identity required' });
    const thread = await threadStore.get(request.params.threadId);
    if (!thread) return reply.status(404).send({ error: 'Thread not found' });
    const access = await resolveThreadAccess({
      threadStore,
      thread,
      userId,
      request: { resource: 'invocations', action: 'read' },
    });
    if (access.status === 403) return reply.status(403).send(threadAccessDeniedBody(access));
    const visibleSessions = filterThreadRecords(
      access,
      await sessionChainStore.getChainByThread(request.params.threadId),
    );
    const callerCatId = request.headers['x-cat-id'] as string | undefined;
    const scopedSessions = visibleSessions.filter((session) => catMayReadSession(callerCatId, session));
    const limitValue = request.query.limit === undefined ? 200 : strictParseTranscriptInteger(request.query.limit);
    if (Number.isNaN(limitValue) || limitValue < 1) {
      return reply.status(400).send({ error: 'Invalid limit: must be a positive integer' });
    }
    const cursor = request.query.cursor;
    let before: InvocationListBoundary | undefined;
    if (cursor !== undefined) {
      try {
        if (!/^[A-Za-z0-9_-]{1,4096}$/.test(cursor)) throw new Error('Invalid cursor encoding');
        const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (
          !Array.isArray(value) ||
          value.length !== 3 ||
          typeof value[0] !== 'number' ||
          !Number.isFinite(value[0]) ||
          typeof value[1] !== 'string' ||
          !value[1] ||
          typeof value[2] !== 'string' ||
          !value[2]
        )
          throw new Error('Invalid cursor coordinates');
        before = { startedAt: value[0], invocationId: value[1], sessionId: value[2] };
      } catch {
        return reply.status(400).send({ error: 'Invalid invocation cursor' });
      }
    }
    return reply.send(
      await withTranscriptReadSignal(request, reply, (signal) =>
        dependencies.listInvocationSummaries(scopedSessions, Math.min(limitValue, 500), userId, signal, before),
      ),
    );
  });
}
