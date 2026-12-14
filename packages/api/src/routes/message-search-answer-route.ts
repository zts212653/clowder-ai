import { messageSearchResponseSchema } from '@cat-cafe/shared';
import { memorySearchAnswerReadResultSchema } from '@clowder-ai/plugin-memory-contract/search';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { callMemoryOwner, type MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';
import type { MessageSearchCaller } from './memory/message-search-provider.js';

const coordinate = z.object({ messageId: z.string().min(1).max(256), blockId: z.string().min(1).max(128) });
export function createSearchAnswerPluginReader(provider: MemoryPluginHost) {
  return {
    async read(
      messageId: string,
      blockId: string,
      principal: Pick<MessageSearchCaller, 'userId' | 'viewer'>,
      signal?: AbortSignal,
    ) {
      const result = await callMemoryOwner(
        provider,
        { operation: 'search.answer.read', input: { messageId, blockId } },
        memorySearchAnswerReadResultSchema,
        principal.userId,
        { privateOwnerAccess: true, signal },
      );
      if (result.status !== 'available') return result;
      const { responseJson, ...view } = result;
      return { ...view, response: messageSearchResponseSchema.parse(JSON.parse(responseJson)) };
    },
  };
}

export function registerMessageSearchAnswerRoute(
  app: FastifyInstance,
  service: ReturnType<typeof createSearchAnswerPluginReader>,
) {
  app.get('/api/evidence/answer', async (request, reply) => {
    const userId = resolveDirectLocalAuthorizationUserId(request);
    if (!userId) return reply.status(401).send({ status: 'unavailable' });
    const parsed = coordinate.safeParse(request.query);
    if (!parsed.success) return reply.status(400).send({ status: 'unavailable' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const disconnect = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once('close', disconnect);
    try {
      return await service.read(
        parsed.data.messageId,
        parsed.data.blockId,
        { userId, viewer: { type: 'user' } },
        controller.signal,
      );
    } catch {
      return reply.status(503).send({ status: 'unavailable' });
    } finally {
      clearTimeout(timer);
      reply.raw.removeListener('close', disconnect);
    }
  });
}
