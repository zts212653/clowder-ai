import { knowledgeDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../../utils/request-identity.js';

const routes = [
  ['GET', '/api/knowledge/feed', 'knowledge.feed'],
  ['GET', '/api/knowledge/stats', 'knowledge.stats'],
  ['POST', '/api/knowledge/approve', 'knowledge.approve'],
  ['POST', '/api/knowledge/reject', 'knowledge.reject'],
  ['POST', '/api/knowledge/undo', 'knowledge.undo'],
] as const;
const rejection = z
  .object({
    status: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(409), z.literal(500), z.literal(503)]),
    error: z.string(),
    detail: z.string().optional(),
  })
  .strict();

export const knowledgeFeedPluginRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, provider }) => {
  for (const [method, url, operation] of routes) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        const userId = resolveSessionUserId(request);
        if (!userId) return reply.code(401).send({ error: 'Session required' });
        if (userId !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
        const parsed = knowledgeDispatchSchema.safeParse({ operation, input: method === 'GET' ? {} : request.body });
        if (!parsed.success) return reply.code(400).send({ error: 'markerId required' });
        const grant =
          parsed.data.operation === 'knowledge.approve'
            ? { markerId: parsed.data.input.markerId, targetCollectionId: parsed.data.input.targetCollectionId }
            : undefined;
        const assertOpen = () => {
          if (request.raw.aborted || reply.raw.destroyed) throw new Error('Knowledge feed request closed');
        };
        const outcome = await provider.attempt(parsed.data, {
          catId: 'user',
          userId,
          threadId: 'default',
          invocationId: request.id,
          memoryPrivateOwnerAccess: resolveDirectLocalAuthorizationUserId(request) === ownerUserId,
          memoryKnowledgeApproval: grant,
          memoryKnowledgeRead: true,
          assertCurrent: async () => assertOpen(),
          assertWriteCurrent: assertOpen,
        });
        if (outcome.status === 'failed') return reply.code(503).send({ error: 'Knowledge feed unavailable' });
        const error = rejection.safeParse(outcome.value);
        if (error.success) {
          const { status, ...body } = error.data;
          return reply.code(status).send(body);
        }
        return outcome.value;
      },
    });
  }
};
