import { messageSearchResponseSchema } from '@cat-cafe/shared';
import { memorySearchAnswerReadResultSchema } from '@clowder-ai/plugin-memory-contract/search';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MessageSearchAnswerPublicationService } from '../domains/memory/MessageSearchAnswerPublicationService.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';

const coordinate = z.object({ messageId: z.string().min(1).max(256), blockId: z.string().min(1).max(128) });
export function registerMessageSearchAnswerRoute(
  app: FastifyInstance,
  service?: Pick<MessageSearchAnswerPublicationService, 'read'>,
  provider?: Pick<MemoryPluginHost, 'attempt'>,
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
      if (provider) {
        const signal = controller.signal;
        const assertCurrent = async () => {
          signal.throwIfAborted();
          request.assertSessionCurrent?.();
        };
        const outcome = await provider.attempt(
          { operation: 'search.answer.read', input: parsed.data },
          {
            catId: 'user',
            userId,
            threadId: 'evidence',
            invocationId: request.id,
            memoryPrivateOwnerAccess: true,
            memorySearchAnswerRead: { ...parsed.data, signal },
            assertCurrent,
          },
        );
        await assertCurrent();
        if (outcome.status === 'failed') return reply.status(503).send({ status: 'unavailable' });
        const result = memorySearchAnswerReadResultSchema.parse(outcome.value);
        if (result.status !== 'available') return result;
        const { responseJson, ...view } = result;
        return { ...view, response: messageSearchResponseSchema.parse(JSON.parse(responseJson)) };
      }
      if (!service) return reply.status(503).send({ status: 'unavailable' });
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
