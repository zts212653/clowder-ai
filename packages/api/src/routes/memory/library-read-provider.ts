import { randomUUID } from 'node:crypto';
import {
  type knowledgeDispatchSchema,
  type LibraryPageDocumentDispatch,
  type LibraryReadDispatch,
  libraryPageDocumentOutputSchemas,
  libraryReadErrorSchema,
  libraryReadOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/library';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type {
  MemoryPluginHost,
  MemoryProviderState,
} from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { memoryProviderUnavailableBody } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { isDirectLoopbackRequest, isTrustedLocalApiRequest } from '../../utils/loopback-request.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../../utils/request-identity.js';

type KnowledgeDispatch = z.infer<typeof knowledgeDispatchSchema>;
const knowledgeFailure = z.object({ status: z.number().int().min(400).max(599), error: z.string() }).passthrough();

export function libraryReadProvider(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  owner: string,
  memoryStatus?: () => MemoryProviderState,
) {
  const unavailable = () => memoryProviderUnavailableBody(memoryStatus?.() ?? 'unavailable');
  const unavailableReply = (reply: FastifyReply) => {
    const body = unavailable();
    if (body.retryable) reply.header('Retry-After', '2');
    return reply.code(503).send(body);
  };
  return async (
    input: LibraryReadDispatch | LibraryPageDocumentDispatch | KnowledgeDispatch,
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const localRequest = isDirectLoopbackRequest(request) && isTrustedLocalApiRequest(request);
    const local = localRequest ? resolveDirectLocalAuthorizationUserId(request) : null;
    const session = resolveSessionUserId(request);
    const userId = local ?? session;
    if (userId && userId !== owner && input.operation.startsWith('knowledge.'))
      return reply.code(403).send({ error: 'Owner required' });
    if (!userId && !localRequest) return reply.code(401).send({ error: 'Session required' });
    const response = await provider.attempt(input, {
      userId: userId ?? owner,
      catId: 'user',
      threadId: 'default',
      invocationId: randomUUID(),
      ownerAuthProvenance: local === owner ? 'strict' : 'compatibility_fallback',
      assertCurrent: async () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Library read was cancelled');
        if (session) request.assertSessionCurrent?.();
      },
    });
    if (response.status === 'failed') return unavailableReply(reply);
    if (input.operation.startsWith('knowledge.')) {
      const failed = knowledgeFailure.safeParse(response.value);
      if (!failed.success) return response.value;
      const { status, ...body } = failed.data;
      return reply.code(status).send(body);
    }
    const denied = libraryReadErrorSchema.safeParse(response.value);
    if (denied.success) return reply.code(denied.data.status).send({ error: denied.data.error });
    const operation = input.operation;
    const schema =
      input.operation === 'library.search_document' || input.operation === 'library.page_search_documents'
        ? libraryPageDocumentOutputSchemas[input.operation]
        : libraryReadOutputSchemas[operation as LibraryReadDispatch['operation']];
    const result = schema.safeParse(response.value);
    return result.success ? result.data : unavailableReply(reply);
  };
}
