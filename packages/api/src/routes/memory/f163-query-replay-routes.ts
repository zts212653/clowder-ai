import { queryReplayInputSchema, queryReplayResponseSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyPluginAsync } from 'fastify';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { isDirectLoopbackRequest } from '../../utils/loopback-request.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';

export const f163QueryReplayRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, provider }) => {
  app.post('/api/f163/query-replay', async (request, reply) => {
    if (!isDirectLoopbackRequest(request)) return reply.status(403).send({ error: 'only allowed from localhost' });
    const userId = resolveSessionUserId(request);
    if (!userId) return reply.status(401).send({ error: 'Authentication required' });
    if (userId !== ownerUserId) return reply.status(403).send({ error: 'Owner required' });
    const parsed = queryReplayInputSchema.strip().safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'captureId (number) is required' });
    const outcome = await provider.attempt(
      { operation: 'f163.query_replay', input: parsed.data },
      {
        catId: 'user',
        userId,
        threadId: 'default',
        invocationId: request.id,
        memoryQueryReplay: { captureId: parsed.data.captureId },
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed) throw new Error('Query replay request closed');
        },
      },
    );
    const response = queryReplayResponseSchema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
    if (!response.success) return reply.status(503).send({ error: 'KnowledgeResolver not available' });
    if ('status' in response.data) return reply.status(response.data.status).send({ error: response.data.error });
    return response.data;
  });
};
