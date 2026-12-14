/**
 * Memory Publish Route
 * POST /api/memory/publish — transition memory governance state
 *
 * Phase 5.0 Step 2a: 发布门禁
 */

import { catIdSchema } from '@cat-cafe/shared';
import { publishGovernanceResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { AuditEventTypes, getEventAuditLog } from '../domains/cats/services/orchestration/EventAuditLog.js';
import type { IMemoryGovernanceStore } from '../domains/cats/services/stores/ports/MemoryGovernanceStore.js';
import { GovernanceConflictError } from '../domains/cats/services/stores/ports/MemoryGovernanceStore.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  type CallbackAuthRegistry,
  extractCallbackCredentials,
  registerCallbackAuthHook,
} from './callback-auth-prehandler.js';
import { authorizeOwnerBrowserAction } from './owner-memory-browser-auth.js';
import { requestLifetime } from './plugin/plugin-webhook-forwarding-routes.js';

export interface MemoryPublishRoutesOptions {
  governanceStore?: IMemoryGovernanceStore;
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  registry?: CallbackAuthRegistry;
}

const publishSchema = z.object({
  entryId: z.string().min(1),
  action: z.enum(['submit_review', 'approve', 'archive', 'rollback']),
  actor: z.union([z.literal('user'), catIdSchema()]),
});

/** Map publish action → audit event type */
const ACTION_TO_AUDIT: Record<string, string> = {
  submit_review: AuditEventTypes.MEMORY_PUBLISH_SUBMITTED,
  approve: AuditEventTypes.MEMORY_PUBLISH_APPROVED,
  archive: AuditEventTypes.MEMORY_PUBLISH_ARCHIVED,
  rollback: AuditEventTypes.MEMORY_PUBLISH_ROLLBACK,
};

async function recordTransition(
  entryId: string,
  action: string,
  actor: string,
  previousStatus: string,
  currentStatus: string,
) {
  try {
    const event = await getEventAuditLog().append({
      type: ACTION_TO_AUDIT[action],
      data: { entryId, previousStatus, currentStatus, actor },
    });
    return { entryId, previousStatus, currentStatus, auditId: event.id };
  } catch {
    return { entryId, previousStatus, currentStatus };
  }
}

export const memoryPublishRoutes: FastifyPluginAsync<MemoryPublishRoutesOptions> = async (app, opts) => {
  if (opts.registry) registerCallbackAuthHook(app, opts.registry);
  app.post('/api/memory/publish', async (request, reply) => {
    const parseResult = publishSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parseResult.error.issues };
    }

    const { entryId, action, actor } = parseResult.data;
    if (opts.provider) {
      const callback = actor !== 'user' && request.callbackAuth?.catId === actor ? request.callbackAuth : undefined;
      const credentials = callback ? extractCallbackCredentials(request) : null;
      const session = actor === 'user' && authorizeOwnerBrowserAction(request) ? request.sessionUserId : undefined;
      const owner = session ?? callback?.userId;
      if (!owner || (callback && credentials?.invocationId !== callback.invocationId))
        return reply.code(403).send({ error: 'Owner or invocation authorization required' });

      const lifetime = requestLifetime(request, reply);
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
      try {
        const outcome = await opts.provider.attempt(
          { operation: 'memory.publish_transition', input: { entryId, action } },
          {
            userId: owner,
            catId: actor,
            threadId: callback?.threadId ?? 'default',
            invocationId: callback?.invocationId ?? request.id,
            ...(session ? { browserAuthority: 'confirmed' } : { ownerAuthProvenance: 'strict' }),
            signal,
            assertCurrent: async () => {
              signal.throwIfAborted();
              if (credentials) {
                const current = await opts.registry?.verify(credentials.invocationId, credentials.callbackToken);
                if (!current?.ok) throw new Error('Memory publication authority is no longer current');
              } else request.assertSessionCurrent?.();
            },
          },
          signal,
        );
        const parsed = outcome.status === 'returned' && publishGovernanceResultSchema.safeParse(outcome.value);
        if (!parsed || !parsed.success) return reply.code(503).send({ error: 'memory_unavailable' });
        if ('status' in parsed.data) {
          const { status, ...body } = parsed.data;
          return reply.code(status).send(body);
        }
        return recordTransition(entryId, action, actor, parsed.data.previousStatus, parsed.data.currentStatus);
      } finally {
        lifetime.close();
      }
    }

    if (!opts.governanceStore) return reply.code(503).send({ error: 'memory_unavailable' });

    try {
      let before = opts.governanceStore.get(entryId);

      // Only submit_review can auto-create a draft.
      // Other actions on missing entries → 404 (not 409).
      if (!before) {
        if (action !== 'submit_review') {
          reply.status(404);
          return { error: `Entry ${entryId} not found`, action };
        }
        before = opts.governanceStore.create(entryId, actor);
      }

      const previousStatus = before.status;
      const after = opts.governanceStore.transition(entryId, action, actor);

      return recordTransition(entryId, action, actor, previousStatus, after.status);
    } catch (err) {
      if (err instanceof GovernanceConflictError) {
        reply.status(409);
        return {
          error: err.message,
          currentStatus: err.currentStatus,
          action: err.action,
        };
      }
      throw err;
    }
  });
};
