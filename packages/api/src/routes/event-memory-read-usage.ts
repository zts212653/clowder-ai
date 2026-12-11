import { eventReadUsageResultSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { callMemoryOwner } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../utils/request-identity.js';
import type { EventsRoutesOptions } from './events.js';
import { memoryDirectReadRequestSemantics } from './memory-direct-read-response.js';
import { projectMemoryUsageThreads } from './memory-usage-threads.js';

export function eventViewAcknowledgement(request: FastifyRequest) {
  const principal = request.callbackPrincipal;
  if (!principal || resolveSessionUserId(request)) return undefined;
  const { kind, catId, userId } = principal;
  return {
    principal:
      kind === 'invocation'
        ? {
            kind,
            catId,
            userId,
            invocationId: principal.invocationId,
            threadId: principal.threadId,
            parentInvocationId: principal.parentInvocationId,
          }
        : { kind, catId, userId, agentKeyId: principal.agentKeyId },
    readRequestId: (request.query as { readRequestId?: unknown }).readRequestId,
    requestSemantics: memoryDirectReadRequestSemantics(request),
  };
}

export function registerEventMemoryUsage(app: FastifyInstance, opts: EventsRoutesOptions) {
  app.get<{ Params: { eventId: string }; Querystring: { revision?: string } }>(
    '/api/memory/events/:eventId/usage',
    async (request, reply) => {
      const owner = resolveSessionUserId(request);
      if (!owner) return reply.code(401).send({ error: 'Session required' });
      const revision = request.query.revision;
      if (!revision || !/^sha256:[a-f0-9]{64}$/.test(revision))
        return reply.code(400).send({ error: 'Revision required' });
      try {
        const usage = await callMemoryOwner(
          opts.eventPageProvider,
          { operation: 'event.read_usage', input: { eventId: request.params.eventId, revision } },
          eventReadUsageResultSchema,
          owner,
          {
            assertCurrent: () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Event usage request closed');
              request.assertSessionCurrent?.();
            },
          },
        );
        if ('error' in usage) return reply.code(usage.status).send({ error: usage.error });
        return await projectMemoryUsageThreads(usage, owner, opts.threadStore);
      } catch (error) {
        request.log.warn({ err: error }, 'Event usage unavailable');
        return reply.code(503).send({ error: 'usage_unavailable' });
      }
    },
  );
}
