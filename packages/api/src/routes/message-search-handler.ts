import { DEFAULT_MESSAGE_SEARCH_SORT, type MessageSearchInput, type MessageSearchResponse } from '@cat-cafe/shared';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { logMemberSearchOutcome, observeMemberHttp, withMemberSearch } from '../domains/memory/index-yield-workload.js';
import {
  MessageSearchAccessError,
  type MessageSearchPrincipal,
  type MessageSearchService,
} from '../domains/memory/MessageSearchService.js';
import { MessageSelectionError } from '../domains/memory/message-selected-quote.js';
import { withVectorSearchRequestId } from '../domains/memory/vector-search-degrade-report.js';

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

export type MessageSearchCaller =
  | { role: 'member'; invocationId: string }
  | { role: 'watcher' | 'user' | 'agent_key' | 'scoped_callback' | 'unknown' };

const observedDegradeReasons = new Set([
  'passage_vector_admission_budget_insufficient',
  'passage_vector_budget_exhausted',
  'passage_vector_search_error',
  'passage_embedding_unavailable',
  'raw_lexical_only',
  'evidence_store_error',
  'message_search_unavailable',
  'message_search_timeout',
  'message_search_error',
]);

export async function executeMessageSearch(
  service: MessageSearchService | undefined,
  input: MessageSearchInput,
  principal: MessageSearchPrincipal,
  reply: FastifyReply,
  caller: MessageSearchCaller = { role: principal.viewer.type === 'user' ? 'user' : 'unknown' },
) {
  const run = async (): ReturnType<typeof executeMessageSearchOperation<MessageSearchResponse>> => {
    if (service)
      return withVectorSearchRequestId(reply.request?.id, () =>
        executeMessageSearchOperation((execution) => service.search(input, principal, execution), reply),
      );
    reply.status(503);
    return { error: 'Message search unavailable', degraded: true, degradeReason: 'message_search_unavailable' };
  };
  const searchStartedAt = caller.role === 'member' ? Date.now() : undefined;
  return withMemberSearch(caller.role === 'member', async (trialId) => {
    const response = await observeMemberHttp(reply.request?.id, run, (value) => ({
      failed:
        'error' in value ||
        Boolean(value.meta?.degraded) ||
        (input.mode !== 'lexical' && value.meta?.effectiveMode === 'lexical'),
      effectiveMode: 'meta' in value ? value.meta.effectiveMode : null,
    }));
    logMemberSearchOutcome(trialId, () => {
      const meta = 'meta' in response ? response.meta : undefined;
      const reason = meta?.degradeReason ?? ('degradeReason' in response ? response.degradeReason : undefined);
      reply.log.info(
        {
          messageSearchOutcome: {
            caller,
            searchStartedAt,
            requestedMode: input.mode ?? 'hybrid',
            effectiveMode: meta?.effectiveMode ?? null,
            degradeReason: reason ? (observedDegradeReasons.has(reason) ? reason : 'other') : null,
          },
        },
        'Message search outcome',
      );
    });
    return response;
  });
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
    reply.raw.removeListener('close', disconnect);
  }
}
