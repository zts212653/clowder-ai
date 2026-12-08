/**
 * F260 Phase A T1: cat-side propose-entity callback route.
 *
 * POST /api/callbacks/propose-entity
 *   Cat-auth. Creates an EntityProposal (status=pending) for operator approval
 *   via the Approval Hub. Much simpler than F231 profile-update:
 *   - No primer read/hash (no optimistic lock needed)
 *   - No confirmation card (approval happens in Hub directly)
 *   - Required clientRequestId for transport retry recovery. The canonical MCP
 *     producer auto-generates one when the caller omits it.
 *
 * Tool description (per plan): main entry = responding to PR-3 registration
 * nudge one-click call, not spontaneous cat usage.
 *
 * The companion approve/reject endpoints are user-authenticated and live in
 * entity-proposal-decision-routes.ts.
 */

import {
  ENTITY_STANCES,
  type EntityProposal,
  type EntityVisibilityScope,
  entityProvenanceSchema,
} from '@cat-cafe/shared';
import { entityProposalCaptureResultSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { ApprovalIngress } from '../domains/approval-hub/ApprovalIngress.js';
import type { IEntityProposalStore } from '../domains/approval-hub/stores/ports/IEntityProposalStore.js';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { registerCallbackAuthHook, requireCallbackAuth } from './callback-auth-prehandler.js';
import { recoverEntityProposal } from './entity-proposal-retry.js';
import { withMemoryCallbackContext } from './memory/memory-callback-context.js';
import { callbackProposalApprovalOrigin, publishEntityProposal } from './wave2-proposal-publication.js';

const ENTITY_TYPES = ['person', 'cat', 'feature', 'concept', 'external'] as const;

const proposeEntitySchema = z.object({
  entityId: z.string().min(1).max(200).describe('Entity ID in type:name format (e.g. "concept:未婚喵")'),
  entityType: z.enum(ENTITY_TYPES).describe('Entity type from registry taxonomy'),
  canonicalName: z.string().min(1).max(200).describe('Human-readable canonical name'),
  aliases: z.array(z.string().min(1).max(200)).min(1).max(20).describe('Aliases to register (at least one required)'),
  stance: z
    .enum(ENTITY_STANCES)
    .describe(
      'Stance on this entity: endorsed (positive), rejected (negative), ' +
        'critique_target (under critique), deliverable_only, or unknown',
    ),
  visibilityScope: z
    .literal('workspace')
    .describe(
      'Visibility scope: only "workspace" is accepted until the resolver supports ' +
        'visibility-aware filtering (KD-7 gate — private entities would leak into ' +
        'global alias/mention output without a read-path visibility check)',
    ),
  provenance: z
    .array(entityProvenanceSchema)
    .min(1)
    .max(10)
    .describe('Provenance chain — at least one entry with source + thread anchor'),
  rationale: z
    .string()
    .min(1)
    .max(1000)
    .describe('Why this entity should be registered — shown to operator in Approval Hub'),
  clientRequestId: z
    .string()
    .min(1)
    .max(200)
    .describe('Required transport retry key — same clientRequestId = idempotent publication recovery'),
});

export type ProposeEntityInput = z.infer<typeof proposeEntitySchema>;

export interface ProposeEntityDeps {
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  registry: InvocationRegistry;
  entityProposalStore: IEntityProposalStore;
  socketManager: SocketManager;
  messageStore?: IMessageStore;
  approvalIngress: ApprovalIngress;
}

/**
 * Fastify plugin — must be registered via `app.register()` so the callback auth
 * preHandler hook is scoped to this route.  Plain function registration on the
 * top-level app skips the hook (Fastify encapsulation) → 401 unknown_invocation.
 */
export const callbackProposeEntityRoutes: FastifyPluginAsync<ProposeEntityDeps> = async (app, opts) => {
  const { registry, entityProposalStore } = opts;

  registerCallbackAuthHook(app, registry);

  app.post('/api/callbacks/propose-entity', async (request, reply) => {
    const record = requireCallbackAuth(request, reply);
    if (!record) return;

    const parsed = proposeEntitySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    const provider = opts.provider;
    if (provider) {
      const input = parsed.data;
      return withMemoryCallbackContext(
        request,
        reply,
        record,
        registry,
        async (caller, signal) => {
          const outcome = await provider.attempt(
            { operation: 'entity.propose', input },
            { ...caller, memoryEntityCapture: input },
            signal,
          );
          if (outcome.status === 'failed') {
            if (outcome.effect === 'unknown') throw outcome.error;
            return reply.code(503).send({ error: 'Entity proposal unavailable' });
          }
          const result = entityProposalCaptureResultSchema.parse(outcome.value);
          if ('statusCode' in result) {
            const { statusCode, retryAfter, ...body } = result;
            if (retryAfter) reply.header('retry-after', retryAfter);
            return reply.code(statusCode).send(body);
          }
          return result;
        },
        { allowSuperseded: true },
      );
    }
    const { clientRequestId } = parsed.data;

    // Explicit retry identity avoids both false dedup by business fields and
    // unreachable staged records after a lost commit acknowledgement.
    const cached = await entityProposalStore.getDedupProposalId(record.userId, clientRequestId);
    if (cached) {
      const existing = await entityProposalStore.get(cached);
      if (existing) {
        return recoverEntityProposal(existing, parsed.data, record, opts, reply, true);
      }
    }

    // Reserve dedup BEFORE create (like F221 pattern)
    const proposalId = `ep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const winningId = await entityProposalStore.reserveDedup(record.userId, clientRequestId, proposalId);
    if (winningId !== proposalId) {
      const existing = await entityProposalStore.get(winningId);
      if (existing) {
        return recoverEntityProposal(existing, parsed.data, record, opts, reply, false);
      }
      reply.status(503);
      reply.header('retry-after', '1');
      return { error: 'Proposal reservation in-flight by a concurrent request; retry shortly', status: 'retryable' };
    }

    const originRef = callbackProposalApprovalOrigin(record, `Entity proposal from ${record.catId}`);
    let proposal: EntityProposal;
    try {
      proposal = await entityProposalStore.create({
        proposalId,
        entityId: parsed.data.entityId,
        entityType: parsed.data.entityType,
        canonicalName: parsed.data.canonicalName,
        aliases: parsed.data.aliases,
        stance: parsed.data.stance,
        visibilityScope: parsed.data.visibilityScope as EntityVisibilityScope,
        provenance: parsed.data.provenance,
        rationale: parsed.data.rationale,
        sourceThreadId: record.threadId,
        sourceCatId: record.catId,
        ownerUserId: record.userId,
        clientRequestId,
        approvalOriginRef: originRef,
      });
    } catch (err) {
      try {
        await entityProposalStore.releaseDedup(record.userId, clientRequestId, proposalId);
      } catch {
        // best-effort release
      }
      throw err;
    }

    // F246 Phase I (AC-I9): ingress owns the card/anchor boundary; the store's
    // abortStaged owns producer-local dedup cleanup for pre-card failures.
    await publishEntityProposal(opts.approvalIngress, entityProposalStore, proposal, originRef);

    return {
      proposalId: proposal.proposalId,
      status: proposal.status,
      entityId: proposal.entityId,
    };
  });
};
