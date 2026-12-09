import { callbackEvidenceResultSchema } from '@clowder-ai/plugin-memory-contract/search';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import { assertCallbackResponseOpen } from './callback-message-search-answer-publication.js';
import { registerCallbackMessageSearchAnswerRoutes } from './callback-message-search-answer-routes.js';
import { registerCallbackRecallMetrics } from './callback-recall-metrics.js';
import type { MessageSearchReader } from './memory/message-search-provider.js';
import { type MatterRouteProvider, registerCallbackMatterMemoryRoutes } from './memory-matter-routes.js';
import { executeMessageSearch, messageSearchQuerySchema, toMessageSearchInput } from './message-search-handler.js';

interface CallbackMemoryRoutesDeps {
  matterRouteProvider?: MatterRouteProvider;
  cloudReturnGrantStore?: Pick<
    import('../domains/cats/services/cloud-bridge/cloud-return-grant.js').CloudReturnGrantStore,
    'claim' | 'release'
  >;
  messageSearchAnswerService?: import('./memory/search-answer-publication-provider.js').SearchAnswerPublicationProvider;
  registry?: Pick<
    import('../domains/cats/services/agents/invocation/InvocationRegistry.js').InvocationRegistry,
    'isLatest' | 'verify'
  >;
  messageSearchService?: MessageSearchReader;
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
  documentSearch?: Pick<MemoryPluginHost, 'attempt'>;
  reflectMemory?: import('../domains/plugin/host-surface/memory/memory-plugin-host.js').MemoryPluginHost['reflect'];
}

const searchEvidenceQuerySchema = messageSearchQuerySchema;
const degradedEvidence = { results: [], degraded: true, degradeReason: 'evidence_store_error' } as const;

const reflectSchema = z.object({
  query: z.string().trim().min(1),
});

export async function registerCallbackMemoryRoutes(
  app: FastifyInstance,
  deps: CallbackMemoryRoutesDeps,
): Promise<void> {
  const assertInvocationCurrent = async (
    request: FastifyRequest,
    reply: FastifyReply,
    record: NonNullable<ReturnType<typeof requireCallbackAuth>>,
  ) => {
    assertCallbackResponseOpen(request.raw, reply.raw);
    if (!(await deps.registry?.verify(record.invocationId, record.callbackToken))?.ok)
      throw new Error('Memory callback is no longer current');
  };
  registerCallbackMatterMemoryRoutes(app, deps.matterRouteProvider);
  await registerCallbackRecallMetrics(app);
  registerCallbackMessageSearchAnswerRoutes(app, {
    service: deps.messageSearchAnswerService,
    threadStore: deps.threadStore,
    registry: deps.registry,
    cloudReturnGrantStore: deps.cloudReturnGrantStore,
  });
  app.get('/api/callbacks/search-evidence', async (request, reply) => {
    // Persistent agents have no invocation or trigger message. Only the message
    // query consumes their verified, user-bound principal; legacy reads retain
    // their invocation-only admission.
    const agentKey =
      request.callbackPrincipal?.kind === 'agent_key' &&
      (request.query as { resultUnit?: unknown }).resultUnit === 'message'
        ? request.callbackPrincipal
        : undefined;
    const record = agentKey ? undefined : requireCallbackAuth(request, reply);
    if (!record && !agentKey) return;

    const parsed = searchEvidenceQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid query parameters', details: parsed.error.issues };
    }
    const { q, limit } = parsed.data;

    if (parsed.data.resultUnit === 'message') {
      const authenticated = record ?? agentKey;
      if (!authenticated) return;
      const messageId = record?.originTriggerMessageId ?? record?.a2aTriggerMessageId;
      return executeMessageSearch(
        deps.messageSearchService,
        toMessageSearchInput(parsed.data),
        {
          userId: authenticated.userId,
          viewer: { type: 'cat', catId: authenticated.catId },
          ...(record && messageId ? { source: { threadId: record.threadId, messageId } } : {}),
          ...(record
            ? {
                authority: {
                  invocationId: record.invocationId,
                  threadId: record.threadId,
                  ownerAuthProvenance: record.ownerAuthProvenance,
                  assertCurrent: () => assertInvocationCurrent(request, reply, record),
                },
              }
            : agentKey
              ? {
                  authority: {
                    invocationId: agentKey.agentKeyId,
                    assertCurrent: async () => assertCallbackResponseOpen(request.raw, reply.raw),
                  },
                }
              : {}),
        },
        reply,
      );
    }

    if (deps.documentSearch && record) {
      const result = await deps.documentSearch.attempt(
        {
          operation: 'search.callback_evidence',
          input: { query: q, limit: limit ?? 5 },
        },
        {
          userId: record.userId,
          catId: record.catId,
          threadId: record.threadId,
          invocationId: record.invocationId,
          ownerAuthProvenance: record.ownerAuthProvenance,
          assertCurrent: () => assertInvocationCurrent(request, reply, record),
        },
      );
      const value = result.status === 'returned' && callbackEvidenceResultSchema.safeParse(result.value);
      return value && value.success ? value.data : degradedEvidence;
    }
    return degradedEvidence;
  });

  app.post('/api/callbacks/reflect', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;

    const parsed = reflectSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }
    const { query } = parsed.data;

    if (deps.reflectMemory) {
      try {
        return await deps.reflectMemory(query, {
          ...record,
          assertCurrent: () => assertInvocationCurrent(request, reply, record),
        });
      } catch {
        // Preserve the endpoint's degraded result when the Worker call fails.
      }
    }
    return {
      reflection: '',
      degraded: true,
      degradeReason: 'reflection_service_error',
      dispositionMode: 'off' as const,
    };
  });
}
