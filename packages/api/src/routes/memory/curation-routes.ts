import {
  curationConfigInputSchema,
  curationConfigResultSchema,
  type curationDispatchSchema,
  curationOperationErrorSchema,
  curationReadStatusResultSchema,
  curationSetResultSchema,
} from '@clowder-ai/plugin-memory-contract/curation';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';

export const memoryCurationProxyRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  operationsThreadId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, operationsThreadId, provider }) => {
  app.addHook('preHandler', async (request, reply) => {
    const userId = resolveSessionUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Authentication required' });
    if (userId !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
  });

  async function forward<T>(
    input: z.infer<typeof curationDispatchSchema>,
    schema: z.ZodType<T>,
    unavailable: string,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const permission =
      input.operation === 'curation.config.get'
        ? 'config.get'
        : input.operation === 'curation.config.set'
          ? 'config.set'
          : 'status';
    const assertOpen = () => {
      if (request.raw.aborted || reply.raw.destroyed) throw new Error('Curation request closed');
    };
    const outcome = await provider.attempt(input, {
      catId: 'user',
      userId: ownerUserId,
      threadId: operationsThreadId,
      invocationId: request.id,
      memoryPrivateOwnerAccess: true,
      memoryCuration: permission,
      assertCurrent: async () => assertOpen(),
      assertWriteCurrent: assertOpen,
    });
    const result = schema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
    if (!result.success) return reply.code(503).send({ error: unavailable });
    const failure = curationOperationErrorSchema.safeParse(result.data);
    if (failure.success) {
      const { status, ...body } = failure.data;
      return reply.code(status).send(body);
    }
    return reply.send(result.data);
  }

  app.get('/api/config/memory-curation', async (request, reply) =>
    forward(
      { operation: 'curation.config.get', input: {} },
      curationConfigResultSchema,
      'Curation setting unavailable',
      request,
      reply,
    ),
  );
  app.put('/api/config/memory-curation', async (request, reply) => {
    const parsed = curationConfigInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid curation setting' });
    return forward(
      { operation: 'curation.config.set', input: parsed.data },
      curationSetResultSchema,
      'Curation setting could not be saved',
      request,
      reply,
    );
  });
  app.get('/api/memory/curation', async (request, reply) =>
    forward(
      { operation: 'curation.status', input: {} },
      curationReadStatusResultSchema,
      'Recent curation unavailable',
      request,
      reply,
    ),
  );
};
