import type {
  cueBatchReadDispatchSchema,
  cueBatchReadResultSchema,
  cueMatterReadDispatchSchema,
  cueMatterReadResultSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { admitInvocationThread } from '../../domains/cats/services/stores/invocation-ownership.js';
import type { IThreadStore } from '../../domains/cats/services/stores/ports/ThreadStore.js';
import { resolveHeaderUserId, resolveSessionUserId } from '../../utils/request-identity.js';
import { withRecallMetricsSignal } from '../recall-metrics-request.js';
import { parseCueInvocationBatch } from './cue-query.js';

interface CueRequestScope {
  userId: string;
  privateOwnerAccess: boolean;
  signal: AbortSignal;
}

interface CuePluginRoutesOptions {
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  readBatch(
    input: z.infer<typeof cueBatchReadDispatchSchema>['input'],
    scope: CueRequestScope,
  ): Promise<z.infer<typeof cueBatchReadResultSchema>>;
  readMatter(
    input: z.infer<typeof cueMatterReadDispatchSchema>['input'],
    scope: CueRequestScope,
  ): Promise<z.infer<typeof cueMatterReadResultSchema>>;
}

export const cuePluginRoutes: FastifyPluginAsync<CuePluginRoutesOptions> = async (app, opts) => {
  async function readBatch(
    request: FastifyRequest,
    reply: FastifyReply,
    threadId: string,
    userId: string,
    invocationIds: string[],
    single: boolean,
  ) {
    const access = await admitInvocationThread(opts.threadStore, userId, threadId);
    if (access) return reply.status(access.status).send({ error: access.error });
    const unavailableError = single ? 'Cue source unavailable' : 'Cue batch unavailable';
    try {
      return await withRecallMetricsSignal(request, reply, async (signal) => {
        const includeMatter = resolveSessionUserId(request) === userId;
        const projected = await opts.readBatch(
          { threadId, invocationIds, includeMatter },
          { userId, privateOwnerAccess: includeMatter, signal },
        );
        const access = await admitInvocationThread(opts.threadStore, userId, threadId);
        if (access) return reply.status(access.status).send({ error: access.error });
        signal.throwIfAborted();
        if (!single) return projected;
        const first = projected.invocations[0];
        if (!first) return reply.status(503).send({ error: unavailableError });
        if (first.status !== 200) return reply.status(first.status).send({ error: first.error });
        return { threadId, invocationId: first.invocationId, cues: first.cues };
      });
    } catch {
      return reply.status(503).send({ error: unavailableError });
    }
  }

  app.get<{ Params: { threadId: string; invocationId: string } }>(
    '/api/threads/:threadId/invocations/:invocationId/memory-cues',
    async (request, reply) => {
      const userId = resolveHeaderUserId(request);
      if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });
      const { threadId, invocationId } = request.params;
      if (!threadId || !invocationId)
        return reply.status(400).send({ error: 'threadId and invocationId are required' });
      return readBatch(request, reply, threadId, userId, [invocationId], true);
    },
  );

  app.get<{ Params: { threadId: string }; Querystring: { invocationIds?: string } }>(
    '/api/threads/:threadId/memory-cues',
    async (request, reply) => {
      const userId = resolveHeaderUserId(request);
      if (!userId) return reply.status(401).send({ error: 'Missing X-Cat-Cafe-User header' });
      const invocationIds = parseCueInvocationBatch(request.query.invocationIds);
      if (!invocationIds)
        return reply.status(400).send({ error: 'Expected 1–100 invocation IDs within the query budget' });
      return readBatch(request, reply, request.params.threadId, userId, invocationIds, false);
    },
  );

  app.get<{ Params: { threadId: string; invocationId: string; cueId: string }; Querystring: { catId?: string } }>(
    '/api/threads/:threadId/invocations/:invocationId/memory-cues/:cueId/matter',
    async (request, reply) => {
      const userId = resolveSessionUserId(request);
      if (!userId) return reply.status(401).send({ error: 'Session required' });
      const { threadId, invocationId, cueId } = request.params;
      const { catId } = request.query;
      if (!catId || (await admitInvocationThread(opts.threadStore, userId, threadId)))
        return reply.status(404).send({ error: 'not_available' });
      try {
        return await withRecallMetricsSignal(request, reply, async (signal) => {
          const result = await opts.readMatter(
            { threadId, invocationId, cueId, consumerCatId: catId },
            { userId, privateOwnerAccess: true, signal },
          );
          if (typeof result.status === 'number') return reply.status(result.status).send({ error: result.error });
          return result;
        });
      } catch {
        return reply.status(503).send({ error: 'Cue source unavailable' });
      }
    },
  );
};
