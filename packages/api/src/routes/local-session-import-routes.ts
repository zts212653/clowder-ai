import { catRegistry, humanSessionFirstLine } from '@cat-cafe/shared';
import {
  type AgentAdapterSessionIdPattern,
  agentAdapterSessionIdPatternSchema,
  matchesAgentAdapterSessionId,
} from '@clowder-ai/agent-contract';
import type { FastifyInstance } from 'fastify';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { LocalSessionList, LocalSessionMetadata } from '../domains/cats/services/types.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';
import { resolveOwnerGate } from '../utils/owner-gate.js';
import { validateProjectPathDetailed } from '../utils/project-path.js';
import { resolveUserId } from '../utils/request-identity.js';
import { registerLocalSessionListRoute } from './local-session-list-routes.js';

type LocalSessionReadOperation = 'listLocalSessions' | 'inspectLocalSession';

export interface LocalSessionImportOptions {
  threadStore: IThreadStore;
  sessionChainStore: ISessionChainStore;
  inspectLocalSession?: (
    catId: string,
    sessionId: string,
    owner: { userId: string; threadId?: string },
  ) => Promise<LocalSessionMetadata>;
  listLocalSessions?: (catId: string, limit: number) => Promise<LocalSessionList>;
  supportsLocalSessionRead?: (catId: string, operation: LocalSessionReadOperation) => boolean;
  /** Null means the adapter is unavailable; undefined means it has no declared grammar. */
  localSessionIdPattern?: (catId: string) => Promise<AgentAdapterSessionIdPattern | null | undefined>;
}

const opaqueSessionIdPattern = agentAdapterSessionIdPatternSchema.parse('^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$');

export function supportsLocalSessionRead(
  options: LocalSessionImportOptions,
  catId: string,
  ...operations: LocalSessionReadOperation[]
): boolean {
  return operations.every((operation) => options.supportsLocalSessionRead?.(catId, operation) === true);
}

export function isReadableLocalSessionId(sessionId: string, pattern?: AgentAdapterSessionIdPattern | null): boolean {
  return pattern !== null && matchesAgentAdapterSessionId(pattern ?? opaqueSessionIdPattern, sessionId);
}

export async function localSessionConflict(
  options: LocalSessionImportOptions,
  sessionId: string,
  userId: string,
  targetThreadId?: string,
) {
  const claimed = await options.sessionChainStore.getByCliSessionId(sessionId);
  if (!claimed || (claimed.threadId === targetThreadId && claimed.userId === userId)) return null;
  const thread = await options.threadStore.get(claimed.threadId);
  return {
    error: 'This session is already connected to a conversation',
    code: 'SESSION_ALREADY_BOUND',
    ...(thread && !thread.deletedAt && canAccessThread(thread, userId)
      ? { boundThread: { id: thread.id, title: thread.title } }
      : {}),
  };
}

export function localSessionFailure(error: unknown): { code: string; error: string } {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'SESSION_NOT_TOP_LEVEL')
    return { code, error: 'Subagent sessions cannot be imported. Choose the original parent session.' };
  return code === 'SESSION_ACTIVE_WRITER'
    ? { code, error: 'This session is running in its original tool. Close it there, then check again.' }
    : {
        code: 'SESSION_RESUME_FAILED',
        error: 'The original session could not be resumed. Check the ID and try again.',
      };
}

export function registerLocalSessionImportRoutes(app: FastifyInstance, options: LocalSessionImportOptions): void {
  registerLocalSessionListRoute(app, options);
  app.get('/api/local-sessions', async (request, reply) => {
    const userId = resolveUserId(request, { defaultUserId: 'default-user' });
    if (!userId) return reply.status(401).send({ error: 'Identity required' });
    const ownerError = resolveOwnerGate(userId);
    if (ownerError)
      return reply.status(ownerError.status).send({ code: 'SESSION_OWNER_REQUIRED', error: ownerError.error });
    const catIds = Object.values(catRegistry.getAllConfigs())
      .filter(({ id }) => supportsLocalSessionRead(options, id, 'listLocalSessions', 'inspectLocalSession'))
      .map(({ id }) => id);
    return { catIds };
  });
  app.get<{ Params: { catId: string; sessionId: string } }>(
    '/api/local-sessions/:catId/:sessionId',
    async (request, reply) => {
      const userId = resolveUserId(request, { defaultUserId: 'default-user' });
      if (!userId) return reply.status(401).send({ error: 'Identity required' });
      const ownerError = resolveOwnerGate(userId);
      if (ownerError)
        return reply.status(ownerError.status).send({ code: 'SESSION_OWNER_REQUIRED', error: ownerError.error });
      const { catId, sessionId } = request.params;
      const cat = catRegistry.tryGet(catId);
      if (
        !cat ||
        !supportsLocalSessionRead(options, catId, 'inspectLocalSession') ||
        !isReadableLocalSessionId(sessionId, await options.localSessionIdPattern?.(catId))
      ) {
        return reply.status(400).send({ error: 'Choose a supported local member and a valid native session ID' });
      }
      const conflict = await localSessionConflict(options, sessionId, userId);
      if (conflict) return reply.status(409).send(conflict);
      if (!options.inspectLocalSession) return reply.status(503).send({ error: 'Session inspection is unavailable' });
      try {
        const session = await options.inspectLocalSession(catId, sessionId, { userId });
        if (session.sessionId !== sessionId || session.clientId !== cat.config.clientId)
          throw new Error('Native session inspection returned a different identity');
        const project = await validateProjectPathDetailed(session.projectPath);
        if (!project.ok && project.reason === 'denied_root')
          return reply.status(403).send({
            code: 'SESSION_PROJECT_DENIED',
            error: '此会话的项目目录不在当前实例的授权范围内。请改选已授权项目的会话，或在原项目已获授权的实例中导入。',
          });
        return { session: { ...session, firstPrompt: humanSessionFirstLine(session.firstPrompt) } };
      } catch (error) {
        return reply.status(409).send(localSessionFailure(error));
      }
    },
  );
}
