import { randomUUID } from 'node:crypto';
import {
  COGNITIVE_TRANSITIONS,
  EVENT_CONFIDENCES,
  EVENT_TRIGGERS,
  type EventMemoryOwnerAction,
  eventMemoryOwnerActionSchema,
} from '@cat-cafe/shared';
import { eventOutputSchemas } from '@clowder-ai/plugin-memory-contract/event';
import {
  type EventPageDispatch,
  eventOwnerActionResultSchemas,
  eventPageResultSchemas,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { loadCompiledGovernanceL0Sync } from '../domains/cats/services/context/governance-l0.js';
import { loadStagingBody } from '../domains/cats/services/context/StagingContent.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../utils/request-identity.js';
import type { AgentKeyAuthRegistry, CallbackAuthRegistry } from './callback-auth-prehandler.js';
import { registerCallbackAuthHook } from './callback-auth-prehandler.js';
import { eventViewAcknowledgement, registerEventMemoryUsage } from './event-memory-read-usage.js';
import type { projectMemoryUsageThreads } from './memory-usage-threads.js';
import { authorizeOwnerBrowserAction, ownerMemoryActionHttpStatus } from './owner-memory-browser-auth.js';
import { requestLifetime } from './plugin/plugin-webhook-forwarding-routes.js';

/**
 * F227 (砚砚 P1): Event Memory routes expose stored events + broadcast teleport
 * side effects — they must not be unauthenticated. Accept either a logged-in user
 * session (Hub frontend) or a verified callback principal (MCP via callbackPost).
 * The global callback-auth preHandler decorates request.callbackPrincipal;
 * the session middleware decorates request.sessionUserId.
 */
function isAuthenticated(request: FastifyRequest): boolean {
  const r = request as FastifyRequest & { sessionUserId?: string; callbackPrincipal?: unknown };
  return Boolean(r.sessionUserId) || Boolean(r.callbackPrincipal);
}

/**
 * Resolve the caller's owner scope (session user, else callback principal). Returns null
 * when no owner can be determined — callers MUST fail closed rather than fall back to a
 * shared/global scope (cloud-review P1 / 砚砚: no unknown/default fallback).
 */
function ownerUserIdOf(request: FastifyRequest): string | null {
  const r = request as FastifyRequest & { sessionUserId?: string; callbackPrincipal?: { userId?: string } };
  return r.sessionUserId ?? r.callbackPrincipal?.userId ?? null;
}

// F227 Task 8 (AC-A5): magic-word meanings come from their injected governance
// sources (compiled L0 + ADR-038 staging), never a hardcoded meaning table.
// Static + small → lazy-load once and cache.
function readMagicWordGovernance() {
  try {
    return loadCompiledGovernanceL0Sync().content + '\n' + loadStagingBody();
  } catch {
    return '';
  }
}

/** Query params — z.coerce handles GET string → number; enums reuse shared arrays. */
const listSchema = z.object({
  preview: z.enum(['true', 'false']).optional(),
  trigger: z.enum(EVENT_TRIGGERS).optional(),
  cat: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  threadId: z.string().min(1).optional(),
  confidence: z.enum(EVENT_CONFIDENCES).optional(),
  cognitiveTransition: z.enum(COGNITIVE_TRANSITIONS).optional(),
  since: z.coerce.number().int().optional(),
  until: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export interface EventsRoutesOptions {
  eventPageProvider: Pick<MemoryPluginHost, 'attempt'>;
  ownerAction?: { ownerUserId: string; provider: Pick<MemoryPluginHost, 'attempt'> };
  /** F227: socket emitter for thread:teleport navigation events. */
  socketEmit?: (event: string, data: unknown, room: string) => void;
  /** F227 (砚砚 R2 P1): callback auth for the MCP path (cat_cafe_teleport via
   * callbackPost). Fastify encapsulation means a sibling plugin's hook does NOT
   * cover us — register our own in this plugin's scope. */
  callbackRegistry?: CallbackAuthRegistry;
  agentKeyRegistry?: AgentKeyAuthRegistry;
  threadStore?: Parameters<typeof projectMemoryUsageThreads>[2];
}

async function runEventPage(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  request: FastifyRequest,
  reply: FastifyReply,
  userId: string,
  command: EventPageDispatch,
  preview = false,
) {
  const acknowledgement = 'acknowledgement' in command.input ? command.input.acknowledgement : undefined;
  const actor = acknowledgement?.principal;
  const caller = {
    userId,
    catId: actor?.catId ?? 'user',
    threadId: actor?.kind === 'invocation' ? actor.threadId : 'default',
    invocationId: actor?.kind === 'invocation' ? actor.invocationId : (actor?.agentKeyId ?? request.id),
    assertCurrent: async () => {
      if (request.raw.aborted || reply.raw.destroyed) throw new Error('Event view request closed');
      request.assertSessionCurrent?.();
    },
  };
  const outcome = await provider.attempt(command, caller);
  if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
  const result = eventPageResultSchemas[command.operation].safeParse(outcome.value);
  if (!result.success) throw new MemoryProviderCallError('unknown');
  if ('error' in result.data) {
    const { status, ...body } = result.data;
    return reply.code(status).send(body);
  }
  const page = result.data;
  if (!preview || !('events' in page) || request.callbackPrincipal || resolveSessionUserId(request) !== userId) {
    return page;
  }
  reply.header('Cache-Control', 'private, no-store');
  if (page.events.some((event) => event.ownerUserId !== userId)) {
    return reply.code(403).send({ error: 'owner scope required' });
  }

  // Source visibility and revision checks belong to the same plugin operation used by detail reads.
  const unavailable = { status: 'unavailable', sources: [] } as const;
  const previews = await Promise.all(
    page.events.map(async ({ eventId, revision }) => {
      const source = await provider.attempt({ operation: 'event.view.source', input: { eventId, revision } }, caller);
      if (source.status === 'failed') return unavailable;
      const parsed = eventPageResultSchemas['event.view.source'].safeParse(source.value);
      if (!parsed.success) return unavailable;
      if ('error' in parsed.data && parsed.data.status !== 401 && parsed.data.status !== 403) return unavailable;
      return parsed.data;
    }),
  );
  await caller.assertCurrent();
  const denied = previews.find((source) => 'error' in source);
  if (denied) return reply.code(denied.status).send({ error: denied.error });
  return {
    ...page,
    events: page.events.map((event, index) => ({ ...event, preview: { sources: previews[index] } })),
  };
}

export const eventsRoutes: FastifyPluginAsync<EventsRoutesOptions> = async (app, opts) => {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MemoryProviderCallError) {
      void reply.code(503).send({ error: 'memory_unavailable', effect: error.effect });
      return;
    }
    throw error;
  });
  // F227 (砚砚 R2 P1): register callback auth in THIS plugin's scope so MCP
  // callbackPost (cat_cafe_teleport) X-Invocation-Id/X-Callback-Token headers
  // actually decorate request.callbackPrincipal. Fastify encapsulation means a
  // sibling plugin's hook does not reach sibling routes.
  if (opts.callbackRegistry) {
    registerCallbackAuthHook(app, opts.callbackRegistry, { agentKeyRegistry: opts.agentKeyRegistry });
  }
  registerEventMemoryUsage(app, opts);

  app.get('/api/memory/events', async (request, reply) => {
    if (!isAuthenticated(request)) {
      reply.status(401);
      return { error: 'auth required' };
    }
    const owner = ownerUserIdOf(request);
    if (!owner) {
      reply.status(403);
      return { error: 'owner scope required' };
    }
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid query parameters', details: parsed.error.issues };
    }

    const { preview, ...filters } = parsed.data;
    return runEventPage(
      opts.eventPageProvider,
      request,
      reply,
      owner,
      {
        operation: 'event.view.list',
        input: {
          filters,
          callbackEnvelope: Boolean(request.callbackPrincipal),
          acknowledgement: eventViewAcknowledgement(request),
        },
      },
      preview === 'true',
    );
  });

  app.get<{
    Params: { eventId: string };
    Querystring: { charOffset?: string; revision?: string; readRequestId?: string };
  }>('/api/memory/events/:eventId', async (request, reply) => {
    if (!isAuthenticated(request)) return reply.status(401).send({ error: 'auth required' });
    const owner = ownerUserIdOf(request);
    if (!owner) return reply.status(403).send({ error: 'owner scope required' });
    return runEventPage(opts.eventPageProvider, request, reply, owner, {
      operation: 'event.view.detail',
      input: {
        eventId: request.params.eventId,
        charOffset: request.query.charOffset,
        revision: request.query.revision,
        acknowledgement: eventViewAcknowledgement(request),
      },
    });
  });

  app.get<{ Params: { eventId: string }; Querystring: { revision?: string } }>(
    '/api/memory/events/:eventId/source',
    async (request, reply) => {
      const owner = resolveSessionUserId(request);
      if (!owner) return reply.status(401).send({ error: 'Session required' });
      if (!request.query.revision) return reply.status(400).send({ error: 'Revision required' });
      return runEventPage(opts.eventPageProvider, request, reply, owner, {
        operation: 'event.view.source',
        input: { eventId: request.params.eventId, revision: request.query.revision },
      });
    },
  );

  app.post<{ Params: { eventId: string }; Body: EventMemoryOwnerAction }>(
    '/api/memory/events/:eventId/actions',
    async (request, reply) => {
      const browserAuth = authorizeOwnerBrowserAction(request);
      if (!browserAuth) return reply.status(403).send({ error: 'invalid_action' });
      const owner = resolveSessionUserId(request);
      if (!owner) return reply.status(403).send({ error: 'invalid_action' });
      const body = eventMemoryOwnerActionSchema.safeParse(request.body);
      if (!body.success) return reply.status(400).send({ error: 'invalid_request', details: body.error.issues });
      if (!opts.ownerAction) return reply.status(503).send({ error: 'mutation_unavailable' });
      if (owner !== opts.ownerAction.ownerUserId) return reply.status(403).send({ error: 'invalid_action' });
      try {
        const result = await callMemoryOwner(
          opts.ownerAction.provider,
          {
            operation: 'event.owner_action',
            input: {
              eventId: request.params.eventId,
              command: body.data,
              updatedAt: Date.now(),
            },
          },
          eventOwnerActionResultSchemas['event.owner_action'],
          owner,
          {
            privateOwnerAccess: true,
            browserAuthority: 'confirmed',
            assertCurrent: () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Event action request closed');
              request.assertSessionCurrent?.();
            },
          },
        );
        return 'error' in result ? reply.status(ownerMemoryActionHttpStatus(result.error)).send(result) : result;
      } catch (error) {
        request.log.warn({ err: error }, '[F227] Owner Event mutation unavailable');
        return reply.status(503).send({ error: 'mutation_unavailable' });
      }
    },
  );

  // F227 Task 8 (AC-A5): magic-word meanings (word → meaning/action) read from injected governance.
  // The timeline's meaning popover consumes this; no hardcoded word table.
  app.get('/api/memory/magic-words', async (request, reply) => {
    if (!isAuthenticated(request)) {
      reply.status(401);
      return { error: 'auth required' };
    }
    const owner = ownerUserIdOf(request);
    if (!owner) return reply.code(403).send({ error: 'owner scope required' });
    const lifetime = requestLifetime(request, reply);
    try {
      return await callMemoryOwner(
        opts.eventPageProvider,
        { operation: 'event.magic_word_meanings', input: { governanceContent: readMagicWordGovernance() } },
        eventOutputSchemas['event.magic_word_meanings'],
        owner,
        {
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]),
          assertCurrent: request.assertSessionCurrent,
        },
      );
    } catch {
      return reply.code(503).send({ error: 'memory_unavailable' });
    } finally {
      lifetime.close();
    }
  });

  // F227 Task 4: generic teleport — POST /api/memory/teleport → socket thread:teleport.
  // Independent socket event (does NOT reuse workspace:navigate, per design gate).
  // Takes a real (threadId, messageId); the Hub switches thread + scrolls to it.
  app.post<{ Body: { threadId?: string; messageId?: string; catId?: string } }>(
    '/api/memory/teleport',
    async (request, reply) => {
      if (!isAuthenticated(request)) {
        reply.status(401);
        return { error: 'auth required' };
      }
      const owner = ownerUserIdOf(request);
      if (!owner) {
        reply.status(403);
        return { error: 'owner scope required' };
      }
      const { threadId, messageId } = request.body ?? {};
      if (!threadId || !messageId) {
        reply.status(400);
        return { error: 'threadId and messageId required' };
      }
      // F227 (cloud-review P1 / 砚砚): only teleport to one of the caller's OWN event
      // coordinates — a client cannot drive navigation to another user's event.
      const lifetime = requestLifetime(request, reply);
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
      try {
        const matches = await callMemoryOwner(
          opts.eventPageProvider,
          { operation: 'event.by_coordinate', input: { threadId, messageId } },
          eventOutputSchemas['event.by_coordinate'],
          owner,
          { signal, assertCurrent: request.assertSessionCurrent },
        );
        signal.throwIfAborted();
        request.assertSessionCurrent?.();
        if (matches.length === 0) return reply.status(404).send({ error: 'no such event for this owner' });
        opts.socketEmit?.('thread:teleport', { threadId, messageId, eventId: randomUUID() }, 'workspace:global');
        return { ok: true, threadId, messageId };
      } finally {
        lifetime.close();
      }
    },
  );

  // F227 Task 7: backfill historical magic-word events from the message corpus.
  // Idempotent (store atomic UNIQUE owner+coord+type) — safe to re-run and safe vs the
  // PR-1 live path. Operator/cat-triggered (cat_cafe_backfill_events). Owner-scoped: only
  // the caller's own messages are scanned and written (cloud-review P1).
  app.post('/api/memory/events/backfill', async (request, reply) => {
    if (!isAuthenticated(request)) {
      reply.status(401);
      return { error: 'auth required' };
    }
    const owner = ownerUserIdOf(request);
    if (!owner) {
      reply.status(403);
      return { error: 'owner scope required' };
    }
    const actor = resolveSessionUserId(request) ? undefined : request.callbackPrincipal;
    const lifetime = requestLifetime(request, reply);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
    try {
      const outcome = await opts.eventPageProvider.attempt(
        { operation: 'event.backfill', input: { governanceContent: readMagicWordGovernance() } },
        {
          userId: owner,
          catId: actor?.catId ?? 'user',
          threadId: actor?.kind === 'invocation' ? actor.threadId : 'default',
          invocationId: actor?.kind === 'invocation' ? actor.invocationId : (actor?.agentKeyId ?? request.id),
          signal,
          assertCurrent: async () => {
            signal.throwIfAborted();
            request.assertSessionCurrent?.();
          },
        },
        signal,
      );
      if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
      const parsed = eventOutputSchemas['event.backfill'].safeParse(outcome.value);
      if (!parsed.success) throw new MemoryProviderCallError('unknown');
      return { ok: true, ...parsed.data };
    } finally {
      lifetime.close();
    }
  });
};
