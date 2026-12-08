import { type EventPageDispatch, eventReadUsageResultSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { eventMemoryRevision } from '../domains/memory/EventMemoryStore.js';
import { createLegacyMemoryDirectReadAcknowledgement } from '../domains/memory/read-usage/MemoryDirectReadEvidence.js';
import { readMemoryUsage } from '../domains/memory/read-usage/MemoryReadUsageReader.js';
import type { MemoryReadItem } from '../domains/plugin/host-surface/memory/library/memory-direct-read-acknowledgement.js';
import { resolveSessionUserId } from '../utils/request-identity.js';
import type { EventsRoutesOptions } from './events.js';
import { finishMemoryDirectRead, memoryDirectReadRequestSemantics } from './memory-direct-read-response.js';
import { projectMemoryUsageThreads } from './memory-usage-threads.js';

type EventViewAcknowledgement = Extract<
  EventPageDispatch,
  { operation: 'event.view.list' }
>['input']['acknowledgement'];

export function eventViewAcknowledgement(request: FastifyRequest): EventViewAcknowledgement {
  const principal = request.callbackPrincipal;
  if (!principal || resolveSessionUserId(request)) return undefined;
  const { kind, userId, catId } = principal;
  return {
    principal:
      kind === 'invocation'
        ? {
            kind,
            userId,
            catId,
            invocationId: principal.invocationId,
            threadId: principal.threadId,
            parentInvocationId: principal.parentInvocationId,
          }
        : { kind, userId, catId, agentKeyId: principal.agentKeyId },
    readRequestId: (request.query as { readRequestId?: unknown }).readRequestId,
    requestSemantics: memoryDirectReadRequestSemantics(request),
  };
}

export function finishEventRead<T extends object>(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Database.Database | undefined,
  result: T,
  items: readonly { eventId: string; revision: string; summaryTruncated?: boolean }[],
) {
  const principal = request.callbackPrincipal;
  // Browser reads, even if supplied a request-id query, are not model reads.
  if (!principal || resolveSessionUserId(request)) return result;
  const parsed = z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .safeParse((request.query as { readRequestId?: unknown }).readRequestId);
  if (!parsed.success) return reply.code(400).send({ error: 'invalid_read_request' });
  const observations: MemoryReadItem[] = items
    .filter((item) => !item.summaryTruncated)
    .map((item) => ({
      family: 'event',
      anchor: `event-memory:${item.eventId}`,
      sourceRevision: item.revision,
      memoryRevision: item.revision,
    }));
  return finishMemoryDirectRead(
    request,
    reply,
    createLegacyMemoryDirectReadAcknowledgement(db),
    principal,
    parsed.data,
    result,
    observations,
  );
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
      if (opts.eventUsageProvider) {
        const value = await opts.eventUsageProvider.attempt(
          { operation: 'event.read_usage', input: { eventId: request.params.eventId, revision } },
          {
            catId: 'user',
            threadId: 'default',
            userId: owner,
            invocationId: request.id,
            assertCurrent: async () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Event usage request closed');
            },
          },
        );
        const result = eventReadUsageResultSchema.safeParse(value.status === 'failed' ? undefined : value.value);
        if (!result.success) return reply.code(503).send({ error: 'usage_unavailable' });
        if ('error' in result.data) return reply.code(result.data.status).send({ error: result.data.error });
        return projectMemoryUsageThreads(result.data, owner, opts.threadStore);
      }
      const event = await opts.eventMemoryStore.getEvent(request.params.eventId, owner);
      if (!event || event.ownerUserId !== owner) return reply.code(404).send({ error: 'not_available' });
      if (eventMemoryRevision(event) !== revision) return reply.code(409).send({ error: 'Revision changed' });
      if (!opts.readEvidenceDb) return reply.code(503).send({ error: 'usage_unavailable' });
      try {
        return await projectMemoryUsageThreads(
          readMemoryUsage(opts.readEvidenceDb, {
            owner,
            family: 'event',
            anchor: `event-memory:${event.eventId}`,
            revision,
            cueRevision: revision,
          }),
          owner,
          opts.threadStore,
        );
      } catch (error) {
        request.log.warn({ err: error }, 'Event usage unavailable');
        return reply.code(503).send({ error: 'usage_unavailable' });
      }
    },
  );
}
