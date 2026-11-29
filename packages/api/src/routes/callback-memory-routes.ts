import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { InvocationRecord } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { readInvocationTriggerSource } from '../domains/cats/services/agents/invocation/invocation-trigger-source.js';
import type { PrivateAdmissionReader } from '../domains/cats/services/agents/invocation/private-control-source.js';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { rankToMatchRank } from '../domains/memory/f163-types.js';
import { logMemberSearchOutcome, observeMemberHttp, withMemberSearch } from '../domains/memory/index-yield-workload.js';
import type { IEvidenceStore, IReflectionService } from '../domains/memory/interfaces.js';
import { MessageSearchService } from '../domains/memory/MessageSearchService.js';
import type { MatterMemoryService } from '../domains/memory/matters/MatterMemoryService.js';
import { relevanceEvidence } from '../domains/memory/relevance-evidence.js';
import {
  reconcileThreadEvidenceForRead,
  type ThreadEvidenceMessageReader,
} from '../domains/memory/watcher-evidence-reconcile.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import { registerCallbackMessageSearchAnswerRoutes } from './callback-message-search-answer-routes.js';
import { registerCallbackRecallMetrics } from './callback-recall-metrics.js';
import { mapKindToSourceType } from './evidence-helpers.js';
import { registerCallbackMatterMemoryRoutes } from './memory-matter-routes.js';
import {
  executeMessageSearch,
  type MessageSearchCaller,
  messageSearchQuerySchema,
  toMessageSearchInput,
} from './message-search-handler.js';
import { isWatcherMemoryInvocation } from './watcher-memory-source.js';

interface CallbackMemoryRoutesDeps {
  privateAdmissions?: PrivateAdmissionReader;
  matterMemoryService?: MatterMemoryService;
  cloudReturnGrantStore?: Pick<
    import('../domains/cats/services/cloud-bridge/cloud-return-grant.js').CloudReturnGrantStore,
    'claim' | 'release'
  >;
  messageSearchAnswerService?: import('../domains/memory/MessageSearchAnswerPublicationService.js').MessageSearchAnswerPublicationService;
  registry?: Pick<
    import('../domains/cats/services/agents/invocation/InvocationRegistry.js').InvocationRegistry,
    'isLatest'
  >;
  messageSearchService?: MessageSearchService;
  messageStore?: ThreadEvidenceMessageReader;
  threadStore?: Pick<IThreadStore, 'get' | 'list'>;
  /** F102: DI — SQLite-backed services (required) */
  evidenceStore: IEvidenceStore;
  reflectionService: IReflectionService;
}

const searchEvidenceQuerySchema = messageSearchQuerySchema;

function callbackSearchCaller(record: InvocationRecord | null | undefined): MessageSearchCaller {
  if (!record) return { role: 'agent_key' };
  if (isWatcherMemoryInvocation(record)) return { role: 'watcher' };
  if (record.toolExecutionPolicy) return { role: 'scoped_callback' };
  return record.invocationId ? { role: 'member', invocationId: record.invocationId } : { role: 'unknown' };
}

const reflectSchema = z.object({
  query: z.string().trim().min(1),
});

export async function registerCallbackMemoryRoutes(
  app: FastifyInstance,
  deps: CallbackMemoryRoutesDeps,
): Promise<void> {
  registerCallbackMatterMemoryRoutes(app, deps.matterMemoryService);
  await registerCallbackRecallMetrics(app);
  registerCallbackMessageSearchAnswerRoutes(app, {
    service: deps.messageSearchAnswerService,
    threadStore: deps.threadStore,
    registry: deps.registry,
    cloudReturnGrantStore: deps.cloudReturnGrantStore,
  });
  const messageSearchService =
    deps.messageSearchService ??
    (deps.messageStore && deps.threadStore
      ? new MessageSearchService({
          evidenceStore: deps.evidenceStore,
          privateAdmissions: deps.privateAdmissions,
          messageStore: deps.messageStore,
          threadStore: deps.threadStore,
        })
      : undefined);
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
      const source = record ? readInvocationTriggerSource(record) : undefined;
      return executeMessageSearch(
        messageSearchService,
        toMessageSearchInput(parsed.data),
        {
          userId: authenticated.userId,
          viewer: { type: 'cat', catId: authenticated.catId },
          ...(source ? { source } : {}),
        },
        reply,
        callbackSearchCaller(record),
      );
    }

    const caller = callbackSearchCaller(record);
    const runDocumentSearch = async () => {
      try {
        const items = await deps.evidenceStore.search(q, { limit: limit ?? 5, includePullOnly: true });
        const callerUserId = (record ?? agentKey)?.userId;
        const reconciled = await Promise.all(
          items.map((rawItem) =>
            reconcileThreadEvidenceForRead(rawItem, {
              evidenceStore: deps.evidenceStore,
              messageStore: deps.messageStore,
              userId: callerUserId,
            }),
          ),
        );
        const results = reconciled.map((item, index) => ({
          title: item.title,
          anchor: item.anchor,
          snippet: item.summary ?? '',
          matchRank: rankToMatchRank(index),
          rank: index + 1,
          relevance: relevanceEvidence(item, q),
          ...(item.retrievalScore != null ? { retrievalScore: item.retrievalScore } : {}),
          sourceType: mapKindToSourceType(item.kind),
          ...(item.authority ? { authority: item.authority } : {}),
          ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
        }));
        return { results, degraded: false };
      } catch {
        return { results: [], degraded: true, degradeReason: 'evidence_store_error' };
      }
    };
    return withMemberSearch(caller.role === 'member', async (trialId) => {
      const searchStartedAt = trialId ? Date.now() : undefined;
      const response = await observeMemberHttp(request.id, runDocumentSearch, (value) => ({ failed: value.degraded }));
      if (trialId)
        logMemberSearchOutcome(trialId, () =>
          request.log.info(
            { evidenceSearchOutcome: { caller: { role: caller.role }, searchStartedAt, degraded: response.degraded } },
            'Document search outcome',
          ),
        );
      return response;
    });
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

    try {
      const reflection = await deps.reflectionService.reflect(query);
      return { reflection, degraded: false, dispositionMode: 'off' as const };
    } catch {
      return {
        reflection: '',
        degraded: true,
        degradeReason: 'reflection_service_error',
        dispositionMode: 'off' as const,
      };
    }
  });
}
