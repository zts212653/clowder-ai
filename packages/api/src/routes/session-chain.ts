import { resolve } from 'node:path';
import type { CacheRetentionWarmProof } from '../domains/cats/services/session/cache/cache-retention-proof.js';
import { sessionCacheRuntimeKey } from '../domains/cats/services/session/cache/session-cache-runtime.js';
import { projectSessionCacheWarmth } from '../domains/cats/services/session/cache/session-cache-warmth.js';
import {
  type LocalSessionImportOptions,
  localSessionConflict,
  localSessionFailure,
  registerLocalSessionImportRoutes,
} from './local-session-import-routes.js';
/**
 * Session Chain Routes
 * F24: API endpoints for session chain + context health data.
 *
 * GET   /api/threads/:threadId/sessions            - List sessions (optional catId filter)
 * GET   /api/sessions/:sessionId                   - Get single session record
 * POST  /api/sessions/:sessionId/seal              - Safely seal an idle active session
 * POST  /api/sessions/:sessionId/unseal            - Restore historical session as current (#F062)
 * PATCH /api/threads/:threadId/sessions/:catId/bind - Manual bind CLI session ID (#72)
 */

import {
  type CatId,
  catRegistry,
  humanSessionFirstLine,
  isLocalSessionId,
  localSessionImportTool,
  type SessionCacheWarmth,
  type SessionRecord,
} from '@cat-cafe/shared';
import type { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { z } from 'zod';
import { AuditEventTypes, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import type { RuntimeSessionMetadata } from '../domains/cats/services/runtime-session/RuntimeSessionMetadata.js';
import type { IRuntimeSessionStore } from '../domains/cats/services/runtime-session/RuntimeSessionStore.js';
import { backfillBoundSessionHistory } from '../domains/cats/services/session/BoundSessionHistoryImporter.js';
import type { ISessionSealer } from '../domains/cats/services/session/SessionSealer.js';
import {
  catMayReadSession,
  isHomeSession,
  isWatcherPanelSession,
} from '../domains/cats/services/session/session-scope.js';
import type { TranscriptReader } from '../domains/cats/services/session/TranscriptReader.js';
import {
  canReadThreadRecord,
  filterThreadRecords,
  resolveThreadAccess,
  type ThreadAccessDecision,
  threadAccessDeniedBody,
  threadRecordAccessDeniedBody,
} from '../domains/cats/services/session/thread-access-policy.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type {
  ISessionChainStore,
  RestoreActiveSessionResult,
} from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { SYSTEM_USER_IDS } from '../domains/cats/services/stores/visibility.js';
import { canAccessThread, isSharedDefaultThread } from '../domains/guides/guide-state-access.js';
import { resolveOwnerGate } from '../utils/owner-gate.js';
import { resolveUserId } from '../utils/request-identity.js';
import { createSessionListReadDiagnostics } from './session-list-read-diagnostics.js';

const bindSessionSchema = z.object({
  cliSessionId: z.string().min(1).max(500),
  externalImport: z.literal(true).optional(),
});

const restoreSessionSchema = z
  .object({
    expectedActiveSessionId: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();
const listSessionPageSchema = z.object({
  view: z.enum(['import', 'panel']).optional(),
  catId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

type RestoreSessionBody = z.infer<typeof restoreSessionSchema>;

interface RestoreRouteResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

interface SessionChainRouteOptions extends FastifyPluginOptions, LocalSessionImportOptions {
  readRetentionProof?: (record: SessionRecord) => Promise<CacheRetentionWarmProof | undefined>;
  resolveImportExecutionBoundary?: (input: {
    catId: CatId;
    threadId: string;
    userId: string;
  }) => Promise<NonNullable<SessionRecord['hostExecutionBoundary']>>;
  sessionChainStore: ISessionChainStore;
  threadStore: IThreadStore;
  messageStore?: IMessageStore;
  transcriptReader?: TranscriptReader;
  sessionSealer?: ISessionSealer;
  runtimeSessionStore?: IRuntimeSessionStore;
  /** Process-local busy probe: true while the cat has a live invocation or queued work for this user. */
  isSessionSwitchBusy?: (threadId: string, catId: string, userId: string) => boolean;
  /** Process-local control plane. Any live provider turn for the cat must block a manual seal. */
  invocationTracker?: {
    has(threadId: string, catId: string): boolean;
    guardSessionSeal?(threadId: string, catId: string): { acquired: boolean; release(): void };
  };
  /** Canonical durable/provider liveness projection. Incomplete reads fail closed. */
  resolveSessionSealLiveness?: (
    threadId: string,
    ownerUserId: string,
  ) => Promise<{ catIds: readonly string[]; complete: boolean }>;
}

interface RuntimeSessionSummary {
  runtime: RuntimeSessionMetadata['runtime'];
  runtimeSessionId: string;
  runtimeConversationId?: string;
  lifecycleState: RuntimeSessionMetadata['lifecycle']['state'];
  lastObservedAt: number;
  retryFragment?: RuntimeSessionMetadata['lifecycle']['retryFragment'];
  unexpectedRuntimeSessionSwitch?: RuntimeSessionMetadata['lifecycle']['unexpectedRuntimeSessionSwitch'];
}

type ManualSealCandidate =
  | { kind: 'ready'; session: SessionRecord }
  | { kind: 'error'; status: 403 | 404 | 409; body: Record<string, unknown> };

async function resolveManualSealCandidate(input: {
  sessionId: string;
  userId: string;
  sessionChainStore: ISessionChainStore;
  threadStore: IThreadStore;
}): Promise<ManualSealCandidate> {
  const session = await input.sessionChainStore.get(input.sessionId);
  if (!session) {
    return { kind: 'error', status: 404, body: { error: 'Session not found', code: 'SESSION_NOT_FOUND' } };
  }
  const thread = await input.threadStore.get(session.threadId);
  if (!thread) {
    return { kind: 'error', status: 404, body: { error: 'Thread not found', code: 'THREAD_NOT_FOUND' } };
  }
  const access = await resolveThreadAccess({
    threadStore: input.threadStore,
    thread,
    userId: input.userId,
    request: { resource: 'sessions', action: 'read' },
  });
  if (!canReadThreadRecord(access, session)) {
    return { kind: 'error', status: 403, body: { error: 'Access denied', code: 'SESSION_ACCESS_DENIED' } };
  }
  if (!isHomeSession(session)) {
    return {
      kind: 'error',
      status: 409,
      body: {
        error: 'Only ordinary conversation sessions can be manually sealed',
        code: 'SESSION_NOT_HOME',
      },
    };
  }
  if (session.status !== 'active') {
    return {
      kind: 'error',
      status: 409,
      body: {
        error: 'Only an active session can be sealed',
        code: 'SESSION_NOT_ACTIVE',
        currentStatus: session.status,
      },
    };
  }
  return { kind: 'ready', session };
}

function canAccessSessionRecord(
  thread: {
    id: string;
    createdBy: string;
    externalRuntimeAnchorState?: { userId: string } | undefined;
  } | null,
  session: { userId: string } | null,
  userId: string,
): boolean {
  if (!thread || !session) return false;
  if (thread.createdBy === userId) return true;
  if (thread.externalRuntimeAnchorState?.userId === userId && session.userId === userId) return true;
  return isSharedDefaultThread(thread) && session.userId === userId;
}

function formatRuntimeSessionSummary(metadata: RuntimeSessionMetadata): RuntimeSessionSummary {
  return {
    runtime: metadata.runtime,
    runtimeSessionId: metadata.runtimeSessionId,
    ...('runtimeConversationId' in metadata && metadata.runtimeConversationId
      ? { runtimeConversationId: metadata.runtimeConversationId }
      : {}),
    lifecycleState: metadata.lifecycle.state,
    lastObservedAt: metadata.lifecycle.lastObservedAt,
    ...(metadata.lifecycle.retryFragment ? { retryFragment: metadata.lifecycle.retryFragment } : {}),
    ...(metadata.lifecycle.unexpectedRuntimeSessionSwitch
      ? { unexpectedRuntimeSessionSwitch: metadata.lifecycle.unexpectedRuntimeSessionSwitch }
      : {}),
  };
}

async function attachRuntimeSessionSummary<T extends SessionRecord>(
  session: T,
  runtimeSessionStore?: IRuntimeSessionStore,
  readRetentionProof?: SessionChainRouteOptions['readRetentionProof'],
): Promise<
  Omit<T, 'hostExecutionBoundary'> & { cacheWarmth: SessionCacheWarmth; runtimeSession?: RuntimeSessionSummary }
> {
  const { hostExecutionBoundary: _privateBoundary, ...visibleSession } = session;
  const config = catRegistry.tryGet(session.catId)?.config;
  const publicSession = {
    ...visibleSession,
    cacheWarmth: {
      ...projectSessionCacheWarmth(
        session,
        Date.now(),
        config ? { model: config.defaultModel, runtime: sessionCacheRuntimeKey(config) ?? '' } : undefined,
        readRetentionProof ? await readRetentionProof(session).catch(() => undefined) : undefined,
      ),
      bindingSource: config ? ('catalog_default' as const) : ('observed_session' as const),
    },
  };
  if (!runtimeSessionStore) return publicSession;
  const metadata = await runtimeSessionStore.getBySessionId(session.id);
  if (!metadata) return publicSession;
  return {
    ...publicSession,
    runtimeSession: formatRuntimeSessionSummary(metadata),
  };
}

interface PanelSessionAllowedActions {
  seal: boolean;
  compact: boolean;
  restore: boolean;
  bind: boolean;
}

interface PanelSessionMeta {
  ownerScope: 'viewer' | 'legacy_system';
  allowedActions: PanelSessionAllowedActions;
}

function isPanelVisibleSession(
  session: SessionRecord,
  access: Extract<ThreadAccessDecision, { status: 200 }>,
  viewerUserId: string,
): boolean {
  if (session.sessionPurpose === 'watcher') return false;
  if (session.userId === viewerUserId) return true;
  return access.scope === 'thread' && SYSTEM_USER_IDS.has(session.userId);
}

function resolvePanelSessionMeta(session: SessionRecord, viewerUserId: string, threadId: string): PanelSessionMeta {
  const isViewerOwned = session.userId === viewerUserId;
  const home = isHomeSession(session);
  const activeHome = home && session.status === 'active';
  const sealedHome = home && session.status === 'sealed';
  return {
    ownerScope: isViewerOwned ? 'viewer' : 'legacy_system',
    allowedActions: {
      seal: activeHome,
      compact: activeHome && isViewerOwned && Boolean(session.cliSessionId),
      restore: sealedHome && isViewerOwned,
      bind: activeHome && isViewerOwned && threadId !== 'default',
    },
  };
}

async function resolveCanonicalActiveId(
  candidates: readonly SessionRecord[],
  sessionChainStore: ISessionChainStore,
): Promise<string | null> {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]?.id ?? null;
  const matches = await Promise.all(
    candidates.map(async (session) =>
      (await sessionChainStore.isActiveOwnerSession(session.id, session.cliSessionId)) ? session.id : null,
    ),
  );
  const canonicalIds = matches.filter((id): id is string => id !== null);
  return canonicalIds.length === 1 ? (canonicalIds[0] ?? null) : null;
}

async function resolveCanonicalActiveHomeFlags(
  sessions: readonly SessionRecord[],
  sessionChainStore: ISessionChainStore,
  viewerUserId: string,
  panelView: boolean,
): Promise<Map<string, boolean>> {
  const activeHomeByGroup = new Map<string, SessionRecord[]>();
  for (const session of sessions) {
    if (!isHomeSession(session) || session.status !== 'active') continue;
    const key = panelView
      ? `${session.catId}\0${session.threadId}`
      : `${session.userId}\0${session.catId}\0${session.threadId}`;
    const list = activeHomeByGroup.get(key);
    if (list) list.push(session);
    else activeHomeByGroup.set(key, [session]);
  }
  const flags = new Map<string, boolean>();
  for (const list of activeHomeByGroup.values()) {
    if (panelView) {
      const viewerSessions = list.filter((session) => session.userId === viewerUserId);
      const canonicalId = await resolveCanonicalActiveId(viewerSessions, sessionChainStore);
      for (const session of list) {
        if (session.userId !== viewerUserId) {
          flags.set(session.id, false);
        } else if (canonicalId) {
          flags.set(session.id, session.id === canonicalId);
        }
      }
      continue;
    }
    const canonicalId = await resolveCanonicalActiveId(list, sessionChainStore);
    if (!canonicalId) continue;
    for (const session of list) {
      flags.set(session.id, session.id === canonicalId);
    }
  }
  return flags;
}

async function attachRuntimeSessionSummaries<T extends SessionRecord>(
  sessions: T[],
  runtimeSessionStore?: IRuntimeSessionStore,
  readRetentionProof?: SessionChainRouteOptions['readRetentionProof'],
  canonicalActiveFlags?: ReadonlyMap<string, boolean>,
  panelContext?: { viewerUserId: string; threadId: string },
): Promise<
  Array<
    Omit<T, 'hostExecutionBoundary'> & {
      cacheWarmth: SessionCacheWarmth;
      runtimeSession?: RuntimeSessionSummary;
      isCanonicalActive?: boolean;
      ownerScope?: PanelSessionMeta['ownerScope'];
      allowedActions?: PanelSessionAllowedActions;
    }
  >
> {
  return Promise.all(
    sessions.map(async (session) => {
      const summary = await attachRuntimeSessionSummary(session, runtimeSessionStore, readRetentionProof);
      const isCanonicalActive = canonicalActiveFlags?.get(session.id);
      const panelMeta = panelContext
        ? resolvePanelSessionMeta(session, panelContext.viewerUserId, panelContext.threadId)
        : undefined;
      return {
        ...summary,
        ...(isCanonicalActive === undefined ? {} : { isCanonicalActive }),
        ...(panelMeta ?? {}),
      };
    }),
  );
}

async function prepareRestore(
  session: SessionRecord,
  body: unknown,
  store: ISessionChainStore,
  isBusy: SessionChainRouteOptions['isSessionSwitchBusy'],
  userId: string,
): Promise<{ active: SessionRecord | null } | { response: RestoreRouteResponse }> {
  const parsedBody = restoreSessionSchema.safeParse(body ?? {});
  if (!parsedBody.success) {
    return {
      response: {
        statusCode: 400,
        body: { error: 'Invalid restore request', details: parsedBody.error.flatten() },
      },
    };
  }

  const active = await store.getActive(session.catId, session.threadId, session.userId);
  const expectedActiveSessionId = parsedBody.data.expectedActiveSessionId;
  if (active && active.id !== session.id && expectedActiveSessionId === undefined) {
    return {
      response: {
        statusCode: 409,
        body: {
          code: 'active_session_confirmation_required',
          error: 'Confirm the currently active session before restoring this historical session',
          activeSessionId: active.id,
          activeSessionSeq: active.seq,
          activeMessageCount: active.messageCount ?? 0,
        },
      },
    };
  }
  if ((active?.id ?? null) !== (expectedActiveSessionId ?? null)) {
    return {
      response: {
        statusCode: 409,
        body: {
          code: 'active_session_changed',
          error: 'The active session changed; refresh before restoring',
          ...(active ? { activeSessionId: active.id } : {}),
        },
      },
    };
  }
  if (isBusy?.(session.threadId, session.catId, userId)) {
    return {
      response: {
        statusCode: 409,
        body: {
          code: 'session_switch_busy',
          error: 'This cat has queued or running work in the thread; wait for it to finish before restoring',
          ...(active ? { activeSessionId: active.id } : {}),
        },
      },
    };
  }
  return { active };
}

function formatNonRestoredResult(
  result: Exclude<RestoreActiveSessionResult, { status: 'restored' }>,
): RestoreRouteResponse {
  switch (result.status) {
    case 'target_missing':
      return { statusCode: 404, body: { error: 'Session not found' } };
    case 'target_not_restorable':
      return { statusCode: 409, body: { error: `Session status ${result.targetStatus} cannot be restored` } };
    case 'active_changed':
      return {
        statusCode: 409,
        body: {
          code: 'active_session_changed',
          error: 'The active session changed; refresh before restoring',
          ...(result.activeSessionId ? { activeSessionId: result.activeSessionId } : {}),
        },
      };
    case 'already_active':
      return { statusCode: 200, body: { session: result.session, mode: 'already_active' } };
  }
}

async function loadRestoreTarget(
  sessionId: string,
  userId: string,
  sessionChainStore: ISessionChainStore,
  threadStore: IThreadStore,
): Promise<{ session: SessionRecord } | { response: RestoreRouteResponse }> {
  const session = await sessionChainStore.get(sessionId);
  if (!session) {
    return { response: { statusCode: 404, body: { error: 'Session not found' } } };
  }
  const thread = await threadStore.get(session.threadId);
  if (!thread) {
    return { response: { statusCode: 404, body: { error: 'Thread not found' } } };
  }
  const access = await resolveThreadAccess({
    threadStore,
    thread,
    userId,
    request: { resource: 'sessions', action: 'read' },
  });
  if (!canReadThreadRecord(access, session)) {
    return { response: { statusCode: 403, body: { error: 'Access denied' } } };
  }
  if (session.userId !== userId) {
    return {
      response: {
        statusCode: 409,
        body: {
          error: 'Legacy system or scheduler sessions cannot be restored as your current session',
          code: 'SESSION_OWNER_MISMATCH',
        },
      },
    };
  }
  if (session.status === 'active') {
    return {
      response: { statusCode: 200, body: { session, mode: 'already_active' } },
    };
  }
  if (session.status !== 'sealed') {
    return {
      response: { statusCode: 409, body: { error: `Session status ${session.status} cannot be restored` } },
    };
  }
  return { session };
}

export async function sessionChainRoutes(app: FastifyInstance, opts: SessionChainRouteOptions): Promise<void> {
  registerLocalSessionImportRoutes(app, opts);
  const {
    sessionChainStore,
    threadStore,
    messageStore,
    transcriptReader,
    sessionSealer,
    runtimeSessionStore,
    isSessionSwitchBusy,
  } = opts;

  app.get<{
    Params: { threadId: string };
    Querystring: { catId?: string; limit?: string; offset?: string; view?: 'import' | 'panel' };
  }>('/api/threads/:threadId/sessions', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }

    const { threadId } = request.params;
    const diagnostic = createSessionListReadDiagnostics(request);
    const thread = await threadStore.get(threadId);
    diagnostic.phase('access_check');
    const access = await resolveThreadAccess({
      threadStore,
      thread,
      userId,
      request: { resource: 'sessions', action: 'list' },
    });
    if (access.status === 403) {
      return reply.status(403).send(threadAccessDeniedBody(access));
    }

    const parsedPage = listSessionPageSchema.safeParse(request.query);
    if (!parsedPage.success) return reply.status(400).send({ error: 'Invalid session list page' });
    const { catId, limit, offset } = parsedPage.data;
    const callerCatId = request.headers['x-cat-id'] as string | undefined;

    // When caller identifies as a specific cat (MCP tool), restrict to own sessions only.
    // Query param `catId` is ignored when it differs from caller — prevents cross-cat enumeration.
    const effectiveCatId = callerCatId ?? catId;
    diagnostic.scope(effectiveCatId ? 'cat' : 'thread');
    if (callerCatId && catId && catId !== callerCatId) {
      return reply.status(403).send({ error: `Cannot query sessions for cat '${catId}' — you are '${callerCatId}'` });
    }
    if (parsedPage.data.view === 'import') {
      diagnostic.scope('import');
      diagnostic.phase('import_record');
      const coordinate = thread?.sessionImport;
      const session =
        coordinate && (!effectiveCatId || coordinate.catId === effectiveCatId)
          ? await sessionChainStore.get(coordinate.sessionId)
          : null;
      const imported =
        session &&
        session.threadId === threadId &&
        session.catId === coordinate?.catId &&
        canReadThreadRecord(access, session) &&
        session.cliSessionId &&
        session.externalImport?.cliSessionId === session.cliSessionId
          ? session
          : null;
      return reply.send({ importedSession: imported ? { catId: imported.catId, ...imported.externalImport } : null });
    }
    const isPanelView = parsedPage.data.view === 'panel';
    const panelContext = isPanelView ? { viewerUserId: userId, threadId } : undefined;
    const sendSessions = async (visibleSessions: SessionRecord[]) => {
      const scopedSessions = isPanelView
        ? visibleSessions.filter((session) => isPanelVisibleSession(session, access, userId))
        : visibleSessions;
      diagnostic.phase('runtime_metadata');
      const canonicalActiveFlags = await resolveCanonicalActiveHomeFlags(
        scopedSessions,
        sessionChainStore,
        userId,
        isPanelView,
      );
      if (limit === undefined && offset === undefined) {
        const sessions = await attachRuntimeSessionSummaries(
          scopedSessions,
          runtimeSessionStore,
          opts.readRetentionProof,
          canonicalActiveFlags,
          panelContext,
        );
        diagnostic.phase('response');
        return reply.send({ sessions });
      }
      const pageLimit = limit ?? 20;
      const pageOffset = offset ?? 0;
      const selected = scopedSessions.slice(pageOffset, pageOffset + pageLimit);
      const hasMore = pageOffset + selected.length < scopedSessions.length;
      const sessions = await attachRuntimeSessionSummaries(
        selected,
        runtimeSessionStore,
        opts.readRetentionProof,
        canonicalActiveFlags,
        panelContext,
      );
      diagnostic.phase('response');
      return reply.send({
        sessions,
        hasMore,
        ...(hasMore ? { nextOffset: pageOffset + selected.length } : {}),
      });
    };

    if (effectiveCatId) {
      diagnostic.phase('chain_read');
      const sessions = await sessionChainStore.getChain(
        effectiveCatId as CatId,
        threadId,
        access.scope === 'user' ? userId : undefined,
      );
      diagnostic.phase('visibility_filter');
      const visibleSessions = filterThreadRecords(access, sessions).filter((session) =>
        catMayReadSession(callerCatId, session),
      );
      return sendSessions(visibleSessions);
    }

    // No catId filter at all (hub UI god-view) — shared system threads stay user-scoped.
    diagnostic.phase('chain_read');
    const sessions = await sessionChainStore.getChainByThread(threadId, diagnostic.chainOptions);
    diagnostic.phase('visibility_filter');
    const visibleSessions = filterThreadRecords(access, sessions);
    return sendSessions(visibleSessions);
  });

  app.get<{
    Params: { sessionId: string };
  }>('/api/sessions/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }

    const { sessionId } = request.params;
    const session = await sessionChainStore.get(sessionId);
    if (!session) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    // Verify thread ownership via session -> thread
    const thread = await threadStore.get(session.threadId);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    const access = await resolveThreadAccess({
      threadStore,
      thread,
      userId,
      request: { resource: 'sessions', action: 'read' },
    });
    if (access.status === 403) {
      return reply.status(403).send(threadAccessDeniedBody(access));
    }
    if (!canReadThreadRecord(access, session)) {
      return reply.status(403).send(threadRecordAccessDeniedBody());
    }
    const callerCatId = request.headers['x-cat-id'] as string | undefined;
    if (callerCatId && isWatcherPanelSession(session)) return reply.status(404).send({ error: 'Session not found' });

    return reply.send(await attachRuntimeSessionSummary(session, runtimeSessionStore, opts.readRetentionProof));
  });

  // POST /api/sessions/:sessionId/seal — manual, idle-only session rotation.
  // The endpoint intentionally has no fallback that writes a replacement session:
  // successful requestSeal() clears the active pointer and the next real activation
  // owns creation of its fresh session.
  app.post<{
    Params: { sessionId: string };
  }>('/api/sessions/:sessionId/seal', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }
    if (!sessionSealer) {
      reply.status(503);
      return { error: 'Session sealing is temporarily unavailable', code: 'SESSION_SEAL_UNAVAILABLE' };
    }

    const candidate = await resolveManualSealCandidate({
      sessionId: request.params.sessionId,
      userId,
      sessionChainStore,
      threadStore,
    });
    if (candidate.kind === 'error') {
      reply.status(candidate.status);
      return candidate.body;
    }
    const { session } = candidate;

    let liveness: { catIds: readonly string[]; complete: boolean };
    try {
      if (!opts.resolveSessionSealLiveness) throw new Error('session seal liveness resolver missing');
      liveness = await opts.resolveSessionSealLiveness(session.threadId, session.userId);
    } catch {
      reply.status(503);
      return {
        error: 'Unable to verify whether this Agent is still running',
        code: 'SESSION_LIVENESS_UNAVAILABLE',
      };
    }
    if (!liveness.complete) {
      reply.status(503);
      return {
        error: 'Unable to verify whether this Agent is still running',
        code: 'SESSION_LIVENESS_UNAVAILABLE',
      };
    }
    if (liveness.catIds.includes(session.catId)) {
      reply.status(409);
      return { error: '请先停止该 Agent，再封存会话', code: 'SESSION_ACTIVE_INVOCATION', catId: session.catId };
    }

    // The check and the session-store transition are separated by awaits. Use
    // the tracker slot guard when available so a local invocation cannot start
    // and capture this still-active record in that window. It is released as
    // soon as requestSeal atomically removes the old active pointer.
    const sealGuard = opts.invocationTracker?.guardSessionSeal
      ? opts.invocationTracker.guardSessionSeal(session.threadId, session.catId)
      : {
          acquired: !opts.invocationTracker?.has(session.threadId, session.catId),
          release: () => {},
        };
    if (!sealGuard.acquired) {
      reply.status(409);
      return { error: '请先停止该 Agent，再封存会话', code: 'SESSION_ACTIVE_INVOCATION', catId: session.catId };
    }

    let seal;
    try {
      seal = await sessionSealer.requestSeal({ sessionId: session.id, reason: 'manual' });
    } finally {
      sealGuard.release();
    }
    if (!seal.accepted) {
      const latest = await sessionChainStore.get(session.id);
      reply.status(409);
      return {
        error: '会话状态已变化，请刷新后重试',
        code: 'SESSION_SEAL_RACE',
        currentStatus: latest?.status ?? seal.status,
      };
    }

    // Keep the user-visible response honest: the card may move to sealed only after
    // transcript/digest finalization has completed. SessionSealer itself retains a
    // reaper backstop if terminal persistence cannot complete.
    const finalization = await sessionSealer.finalize({ sessionId: session.id });
    const sealed = await sessionChainStore.get(session.id);
    if (!sealed || sealed.status !== 'sealed' || !finalization.sealed) {
      reply.status(503);
      return { error: 'Session sealing has not completed yet', code: 'SESSION_SEAL_PENDING' };
    }
    if (!finalization.clean) {
      reply.status(503);
      return {
        error: 'Session sealed, but transcript or digest finalization did not complete',
        code: 'SESSION_SEAL_PARTIAL',
      };
    }
    return reply.send({
      mode: 'sealed' as const,
      session: await attachRuntimeSessionSummary(sealed, runtimeSessionStore, opts.readRetentionProof),
    });
  });

  // POST /api/sessions/:sessionId/unseal — Manual recovery fallback (#F062)
  // Restore the selected sealed record in place. When a newer record is
  // active, the client must explicitly confirm its exact ID before the store
  // atomically seals it and moves the active pointers to the selected record.
  app.post<{
    Params: { sessionId: string };
    Body: RestoreSessionBody;
  }>('/api/sessions/:sessionId/unseal', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }

    const target = await loadRestoreTarget(request.params.sessionId, userId, sessionChainStore, threadStore);
    if ('response' in target) {
      return reply.status(target.response.statusCode).send(target.response.body);
    }

    const prepared = await prepareRestore(target.session, request.body, sessionChainStore, isSessionSwitchBusy, userId);
    if ('response' in prepared) {
      return reply.status(prepared.response.statusCode).send(prepared.response.body);
    }

    const restored = await sessionChainStore.restoreActiveSession({
      targetSessionId: target.session.id,
      expectedActiveSessionId: prepared.active?.id ?? null,
      displacedSealReason: 'manual_session_switch',
    });
    if (restored.status !== 'restored') {
      const response = formatNonRestoredResult(restored);
      return reply.status(response.statusCode).send(response.body);
    }

    if (restored.displacedSessionId && sessionSealer) {
      sessionSealer.finalize({ sessionId: restored.displacedSessionId }).catch(() => {});
    }

    getEventAuditLog()
      .append({
        type: AuditEventTypes.SESSION_BIND,
        threadId: target.session.threadId,
        data: {
          mode: 'restore_as_current',
          restoredSessionId: target.session.id,
          displacedSessionId: restored.displacedSessionId,
          catId: target.session.catId,
          cliSessionId: target.session.cliSessionId,
          userId,
        },
      })
      .catch(() => {
        /* best-effort */
      });

    return reply.send({
      mode: 'restored' as const,
      session: restored.session,
      ...(restored.displacedSessionId ? { displacedSessionId: restored.displacedSessionId } : {}),
    });
  });

  // PATCH /api/threads/:threadId/sessions/:catId/bind — Manual bind (#72)
  // Allows co-creator to bind a known-good CLI session ID to a cat's thread session.
  // If active session exists → update cliSessionId; otherwise → create new session.
  app.patch<{
    Params: { threadId: string; catId: string };
  }>('/api/threads/:threadId/sessions/:catId/bind', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required (session cookie or X-Cat-Cafe-User header)' };
    }

    const { threadId, catId } = request.params;

    // Validate catId against runtime registry
    if (!catRegistry.has(catId)) {
      reply.status(400);
      return { error: `Invalid catId: ${catId}. Must be one of: ${catRegistry.getAllIds().join(', ')}` };
    }

    // Validate body
    const parseResult = bindSessionSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parseResult.error.issues };
    }

    const { cliSessionId } = parseResult.data;
    if (parseResult.data.externalImport) {
      const ownerError = resolveOwnerGate(userId);
      if (ownerError)
        return reply.status(ownerError.status).send({ code: 'SESSION_OWNER_REQUIRED', error: ownerError.error });
    }

    // Verify thread exists + ownership
    const thread = await threadStore.get(threadId);
    if (!thread) {
      reply.status(404);
      return { error: 'Thread not found' };
    }
    if (!canAccessThread(thread, userId)) {
      reply.status(403);
      return { error: 'Access denied' };
    }

    // Check for active session
    const active = await sessionChainStore.getActive(catId as CatId, threadId, userId);
    if (active && !canAccessSessionRecord(thread, active, userId)) {
      reply.status(403);
      return { error: 'Access denied' };
    }

    let importMetadata: Awaited<ReturnType<NonNullable<LocalSessionImportOptions['inspectLocalSession']>>> | undefined;
    let importBoundary: SessionRecord['hostExecutionBoundary'];
    if (parseResult.data.externalImport) {
      const member = catRegistry.tryGet(catId)?.config;
      if (!member || !localSessionImportTool(member) || !isLocalSessionId(member.clientId, cliSessionId))
        return reply.status(400).send({ error: 'Invalid session ID' });
      const conflict = await localSessionConflict(opts, cliSessionId, userId, threadId);
      if (conflict) return reply.status(409).send(conflict);
      if (isSessionSwitchBusy?.(threadId, catId, userId)) {
        return reply.status(409).send({ code: 'SESSION_ACTIVE_WRITER', error: 'Wait for the running cat to finish' });
      }
      if (active?.cliSessionId && active.cliSessionId !== cliSessionId) {
        return reply
          .status(409)
          .send({ code: 'SESSION_ALREADY_SELECTED', error: 'This cat already has another session' });
      }
      if (!opts.inspectLocalSession) return reply.status(503).send({ error: 'Session inspection is unavailable' });
      try {
        importMetadata = await opts.inspectLocalSession(catId, cliSessionId);
        if (importMetadata.sessionId !== cliSessionId || importMetadata.clientId !== member.clientId)
          throw new Error('Native session inspection returned a different identity');
        importMetadata = { ...importMetadata, firstPrompt: humanSessionFirstLine(importMetadata.firstPrompt) };
      } catch (error) {
        return reply.status(409).send(localSessionFailure(error));
      }
      if (importMetadata.projectPath !== thread.projectPath || importMetadata.sessionId !== cliSessionId) {
        return reply
          .status(409)
          .send({ code: 'SESSION_PROJECT_MISMATCH', error: 'The project must follow the original session' });
      }
      if (!opts.resolveImportExecutionBoundary)
        return reply.status(503).send({ error: 'Session execution boundary verification is unavailable' });
      try {
        importBoundary = await opts.resolveImportExecutionBoundary({ catId: catId as CatId, threadId, userId });
        const project = resolve(importMetadata.projectPath);
        const expectedRoot = process.platform === 'win32' ? project.toLowerCase() : project;
        if (importBoundary.clientId !== importMetadata.clientId || importBoundary.workspaceRoot !== expectedRoot)
          throw new Error('Imported session execution boundary does not match the inspected client and project');
      } catch (error) {
        return reply.status(409).send(localSessionFailure(error));
      }
    }
    const persistImport = async (record: SessionRecord) => {
      if (!importMetadata || !importBoundary) return true;
      // Establish the selected boundary while the new logical owner is still
      // unbound. Existing unknown histories retain the store's refusal rule.
      const bound = await sessionChainStore.bindHostExecutionBoundary(record.id, record.cliSessionId, importBoundary);
      if (!bound) return false;
      await sessionChainStore.update(record.id, {
        externalImport: {
          cliSessionId,
          clientId: importMetadata.clientId,
          firstPrompt: importMetadata.firstPrompt,
          projectPath: importMetadata.projectPath,
          lastActivityAt: importMetadata.lastActivityAt,
          importedAt: Date.now(),
        },
        workingDirectory: importMetadata.projectPath,
      });
      return true;
    };

    let session;
    let mode: 'updated' | 'created';

    if (active) {
      // Late-bind through the store's atomic CLI-ID claim path. A generic
      // update can race another logical node and steal its runtime identity.
      if (!(await persistImport(active)))
        return reply.status(409).send({ error: 'The existing session has no proven execution boundary' });
      const updated = await sessionChainStore.bindCliSessionId(active.id, cliSessionId);
      if (!updated) {
        reply.status(409);
        return { error: 'CLI session ID is already bound or the active session changed; please retry' };
      }
      session = updated;
      mode = 'updated';
    } else {
      // Establish the logical owner node first, then claim the runtime ID
      // through the same atomic path as a late bind. A direct create could
      // overwrite another chain's CLI index when this owner has no active node.
      const claimed = await sessionChainStore.getByCliSessionId(cliSessionId);
      if (claimed) {
        reply.status(409);
        return { error: 'CLI session ID is already bound or the active session changed; please retry' };
      }
      const logical = await sessionChainStore.getOrCreateActive({
        threadId,
        catId: catId as CatId,
        userId,
      });
      if (!(await persistImport(logical)))
        return reply.status(409).send({ error: 'The session changed before its import boundary was verified' });
      const bound = await sessionChainStore.bindCliSessionId(logical.id, cliSessionId);
      if (!bound) {
        reply.status(409);
        return { error: 'CLI session ID is already bound or the active session changed; please retry' };
      }
      session = bound;
      mode = 'created';
    }

    if (importMetadata && importBoundary) {
      const bound = await sessionChainStore.bindHostExecutionBoundary(session.id, cliSessionId, importBoundary);
      if (!bound)
        return reply.status(409).send({ error: 'Imported session changed before its execution boundary was bound' });
      session = bound;
      await threadStore.setSessionImport(threadId, { sessionId: session.id, catId });
    }

    // Audit trail (best-effort, fire-and-forget)
    getEventAuditLog()
      .append({
        type: AuditEventTypes.SESSION_BIND,
        threadId,
        data: { catId, cliSessionId, mode, sessionId: session.id, userId },
      })
      .catch(() => {
        /* best-effort */
      });

    const historyImport = await backfillBoundSessionHistory({
      sessionChainStore,
      transcriptReader,
      messageStore,
      threadId,
      catId: catId as CatId,
      userId,
    });

    return reply.send({ session, mode, historyImport });
  });
}
