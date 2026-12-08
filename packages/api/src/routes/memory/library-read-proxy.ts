import {
  type LibraryReadDispatch,
  libraryReadErrorSchema,
  libraryReadOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/library';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { isDirectLoopbackRequest } from '../../utils/loopback-request.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../../utils/request-identity.js';

export function createLibraryReadProxy(provider: Pick<MemoryPluginHost, 'attempt'>, ownerUserId: string) {
  return async (operation: LibraryReadDispatch, request: FastifyRequest, reply: FastifyReply) => {
    const input = operation.input;
    if (
      operation.operation !== 'library.page_overview' &&
      operation.operation !== 'library.feed' &&
      !isDirectLoopbackRequest(request)
    )
      return reply.status(403).send({ error: 'Forbidden: localhost only' });
    const localUser = resolveDirectLocalAuthorizationUserId(request);
    const userId = resolveSessionUserId(request) ?? localUser ?? 'default-user';
    const result = await provider.attempt(operation, {
      userId,
      catId: 'user',
      threadId: 'default',
      invocationId: request.id,
      memoryPrivateOwnerAccess: localUser === ownerUserId,
      memoryLibraryRead: {
        operation: operation.operation,
        ...('collectionId' in input ? { collectionId: input.collectionId } : {}),
      },
      assertCurrent: async () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Library request closed');
      },
    });
    if (result.status === 'failed') return reply.status(503).send({ error: 'Library unavailable' });
    const error = libraryReadErrorSchema.safeParse(result.value);
    if (error.success) return reply.status(error.data.status).send({ error: error.data.error });
    const output = libraryReadOutputSchemas[operation.operation].safeParse(result.value);
    return output.success ? output.data : reply.status(503).send({ error: 'Library unavailable' });
  };
}
