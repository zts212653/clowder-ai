import { DEFAULT_MESSAGE_SEARCH_SORT, type MessageSearchInput } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';
import {
  MessageSearchAccessError,
  type MessageSearchCaller,
  MessageSearchProviderUnavailable,
  type MessageSearchReader,
  MessageSelectionError,
} from './memory/message-search-provider.js';

const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value, {
    message: 'Expected a valid ISO date, e.g. 2026-10-02',
  });
const dateFilter = z.string().datetime({ offset: true }).or(dateOnly).optional();

export const messageSearchQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(2000),
    resultUnit: z.enum(['document', 'message']).optional(),
    messageSort: z.enum(['time', 'relevance']).optional(),
    limit: z.coerce.number().int().min(1).max(20).optional(),
    threadId: z.string().min(1).max(256).optional(),
    scope: z.enum(['docs', 'memory', 'threads', 'sessions', 'all']).optional(),
    mode: z.enum(['lexical', 'semantic', 'hybrid']).optional(),
    dimension: z.enum(['project', 'global', 'library', 'collection', 'all']).optional(),
    intent: z.enum(['topk', 'coverage']).optional(),
    dateFrom: dateFilter,
    dateTo: dateFilter,
  })
  .refine(
    (input) =>
      input.resultUnit !== 'message' ||
      ((!input.scope || input.scope === 'threads') &&
        (!input.dimension || input.dimension === 'project') &&
        input.intent !== 'coverage'),
    { message: 'Message search requires scope=threads, project data and topk intent' },
  );

export function toMessageSearchInput(query: z.infer<typeof messageSearchQuerySchema>): MessageSearchInput {
  return {
    query: query.q,
    threadId: query.threadId,
    sort: query.messageSort ?? DEFAULT_MESSAGE_SEARCH_SORT,
    mode: query.mode ?? 'hybrid',
    limit: query.limit ?? 20,
    ...(query.dateFrom ? { dateFrom: query.dateFrom } : {}),
    ...(query.dateTo ? { dateTo: query.dateTo } : {}),
  };
}

export async function executeMessageSearch(
  service: MessageSearchReader | undefined,
  input: MessageSearchInput,
  principal: MessageSearchCaller,
  reply: FastifyReply,
) {
  if (!service) {
    reply.status(503);
    return { error: 'Message search unavailable', degraded: true, degradeReason: 'message_search_unavailable' };
  }
  return executeMessageSearchOperation((execution) => service.search(input, principal, execution), reply);
}

/** The existing 15s cancellation owner also bounds explicit answer preparation. */
export async function executeMessageSearchOperation<T>(
  run: (execution: {
    signal: AbortSignal;
    deadlineAt: number;
    onTrace: (trace: Record<string, unknown>) => void;
  }) => Promise<T>,
  reply: FastifyReply,
) {
  const controller = new AbortController();
  const deadlineAt = Date.now() + 15_000;
  const timeout = setTimeout(
    () => controller.abort(new DOMException('Message search deadline exceeded', 'TimeoutError')),
    15_000,
  );
  const disconnect = () => {
    if (!reply.raw.writableEnded)
      controller.abort(new DOMException('Message search client disconnected', 'AbortError'));
  };
  reply.request.raw.once('aborted', disconnect);
  reply.raw.once('close', disconnect);
  try {
    return await run({
      signal: controller.signal,
      deadlineAt,
      onTrace: (trace) => {
        try {
          reply.log.info({ messageSearchTrace: trace }, 'Message search execution');
        } catch {
          /* Logging does not own search outcome. */
        }
      },
    });
  } catch (error) {
    if (error instanceof MessageSelectionError)
      return reply.status(error.statusCode).send({ error: error.message, code: 'ANSWER_SELECTION_INVALID' });
    if (
      error instanceof Error &&
      ['ANSWER_OPERATION_CONFLICT', 'ANSWER_INVOCATION_ALREADY_PREPARED'].includes(error.message)
    )
      return reply.status(409).send({ error: 'Answer operation conflicts with its accepted use', code: error.message });
    if (error instanceof MessageSearchAccessError) {
      reply.status(error.statusCode);
      return { error: error.message, code: 'MESSAGE_SEARCH_ACCESS_DENIED' };
    }
    if (error instanceof MessageSearchProviderUnavailable) {
      reply.status(503);
      return { error: 'Message search unavailable', degraded: true, degradeReason: 'message_search_unavailable' };
    }
    reply.log.warn({ err: error }, 'Message search unavailable');
    reply.status(503);
    return {
      error: 'Message search unavailable',
      degraded: true,
      degradeReason:
        error instanceof Error && error.name === 'TimeoutError' ? 'message_search_timeout' : 'message_search_error',
    };
  } finally {
    clearTimeout(timeout);
    reply.request.raw.removeListener('aborted', disconnect);
    reply.raw.removeListener('close', disconnect);
  }
}

/** The chat surface reads messages only. Invocation credentials are handled by the callback surface. */
export function registerMessageSearchRoute(app: FastifyInstance, service: MessageSearchReader) {
  app.get('/api/messages/search', async (request, reply) => {
    if (request.headers['x-invocation-id'] !== undefined || request.headers['x-callback-token'] !== undefined)
      return reply.code(401).send({ error: 'Direct message search identity required' });
    const userId = resolveDirectLocalAuthorizationUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Message search identity required' });
    const query = messageSearchQuerySchema.safeParse(request.query);
    if (!query.success || query.data.resultUnit !== 'message')
      return reply.code(400).send({ error: 'Invalid message search parameters' });
    return executeMessageSearch(
      service,
      toMessageSearchInput(query.data),
      {
        userId,
        viewer: { type: 'user' },
        authority: { ownerAuthProvenance: 'strict', assertCurrent: async () => request.assertSessionCurrent?.() },
      },
      reply,
    );
  });
}
