import type { LibraryPageDocumentDispatch } from '@clowder-ai/plugin-memory-contract/library';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../../utils/request-identity.js';
import type { SearchExecution } from '../memory-search-types.js';

export async function dispatchPageDocumentWithPlugin(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  ownerUserId: string,
  operation: LibraryPageDocumentDispatch,
  request: FastifyRequest,
  reply: FastifyReply,
  execution?: SearchExecution,
) {
  const grant =
    operation.operation === 'library.page_search_documents'
      ? {
          kind: 'search' as const,
          query: operation.input.q,
          depth: operation.input.depth,
          limit: operation.input.limit,
          ...execution,
        }
      : { kind: 'detail' as const, collectionId: operation.input.collection, anchor: operation.input.anchor };
  const outcome = await provider.attempt(
    operation,
    {
      userId: ownerUserId,
      catId: 'user',
      threadId: 'default',
      invocationId: request.id,
      memoryPrivateOwnerAccess: resolveDirectLocalAuthorizationUserId(request) === ownerUserId,
      memoryPageDocuments: grant,
      assertCurrent: async () => {
        execution?.signal?.throwIfAborted();
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Document request closed');
      },
    },
    execution?.signal,
  );
  return outcome.status === 'failed' ? undefined : outcome.value;
}
