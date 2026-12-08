/**
 * F231 Phase C Task3: profile-update decision routes (user-auth approve / reject).
 *
 * Thin HTTP adapter over approveProfileUpdate — the locked critical section (per-target lock,
 * crash-recovery commit pipeline, optimistic lock) lives in the service. Cat-side propose lives
 * in callback-propose-profile-update-routes.ts.
 *
 * AC-C1: no afterContent override at approve time. The terminal schema reserves
 * ProfileUpdateApproveOverrides, but a correct override needs to be PERSISTED (so crash recovery
 * writes the edited content + matching provenance) — out of AC-C1 scope. operator edits = reject +
 * re-propose for now.
 */

import type { ProfileUpdateProposal } from '@cat-cafe/shared';
import {
  profileProposalDecideResultSchema,
  type profileProposalDispatchSchema,
  profileProposalGetResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAnchoredPublication } from '../domains/approval-hub/requireAnchoredPublication.js';
import type { SessionMutex } from '../domains/cats/services/agents/invocation/SessionMutex.js';
import {
  clearL0Cache as defaultClearL0Cache,
  clearL0CacheOwner as defaultClearL0CacheOwner,
} from '../domains/cats/services/agents/providers/l0-compiler.js';
import {
  type ApproveProfileUpdateDeps,
  type ApproveProfileUpdateResult,
  approveProfileUpdate as defaultApproveProfileUpdate,
} from '../domains/cats/services/profile/approveProfileUpdate.js';
import type { FileProfileRepository } from '../domains/cats/services/profile/ProfileRepository.js';
import type { IProfileUpdateProposalStore } from '../domains/cats/services/stores/ports/ProfileUpdateProposalStore.js';
import { resolveProfileProposalApprovalTarget } from '../domains/plugin/host-surface/memory/approvals/memory-profile-proposals.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { profileUpdateApproved, profileUpdateRejected } from '../infrastructure/telemetry/instruments.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { resolveStrictUserId } from '../utils/request-identity.js';

const paramsSchema = z.object({ proposalId: z.string().min(1).max(200) });
const rejectBodySchema = z.object({ rejectionReason: z.string().trim().min(1).max(500).optional() }).strict();

export interface ProfileUpdateDecisionDeps {
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  store: IProfileUpdateProposalStore;
  lock: SessionMutex;
  repository: FileProfileRepository;
  socketManager: Pick<SocketManager, 'emitToUser'>;
  clearL0Cache?: (catId?: string, userId?: string) => void;
  clearL0CacheOwner?: (userId: string) => void;
  refreshProfileCollectionIndex?: (userId: string) => Promise<{ status: string; error?: string }>;
  approveCapsule?: ApproveProfileUpdateDeps['approveCapsule'];
  approveCorpus?: ApproveProfileUpdateDeps['approveCorpus'];
  approvePrimer?: ApproveProfileUpdateDeps['approvePrimer'];
  hostMemory?: ApproveProfileUpdateDeps['hostMemory'];
  approveProfileUpdate?: typeof defaultApproveProfileUpdate;
}

interface OwnedProfileUpdate {
  proposal: ProfileUpdateProposal;
  userId: string;
}

function resolveProfileUpdateId(request: FastifyRequest, reply: FastifyReply): string | null {
  const params = paramsSchema.safeParse(request.params);
  if (params.success) return params.data.proposalId;
  reply.status(400).send({ error: 'Invalid proposalId' });
  return null;
}

async function resolveOwnedProfileUpdate(
  request: FastifyRequest,
  reply: FastifyReply,
  store: IProfileUpdateProposalStore,
  proposalId: string,
): Promise<OwnedProfileUpdate | null> {
  const userId = resolveStrictUserId(request);
  if (!userId) {
    reply.status(401).send({ error: 'Identity required (X-Cat-Cafe-User header or userId query)' });
    return null;
  }
  const proposal = await store.get(proposalId);
  if (!proposal) {
    reply.status(404).send({ error: 'Proposal not found' });
    return null;
  }
  if (proposal.createdBy !== userId) {
    reply.status(403).send({ error: 'Proposal does not belong to the current user' });
    return null;
  }
  return { proposal, userId };
}

export function registerProfileUpdateDecisionRoutes(app: FastifyInstance, deps: ProfileUpdateDecisionDeps): void {
  const {
    store,
    lock,
    repository,
    socketManager,
    clearL0Cache = defaultClearL0Cache,
    clearL0CacheOwner = defaultClearL0CacheOwner,
    refreshProfileCollectionIndex,
    approveProfileUpdate = defaultApproveProfileUpdate,
  } = deps;

  const clearCommittedProfileCache = (result: ApproveProfileUpdateResult): void => {
    // If anything was written to disk, cache is stale — regardless of result.ok.
    // Partial commits (write OK, checkpoint/provenance failed) must still invalidate.
    if (!result.proposal || (!result.proposal.writtenPath && (result.ok || !result.profileWriteUncertain))) return;
    if (result.proposal.targetLayer !== 'primer') {
      // Corpus is owner-wide: all cats sharing this owner must see the updated pointer.
      clearL0CacheOwner(result.proposal.createdBy);
    } else {
      clearL0Cache(result.proposal.sourceCatId, result.proposal.createdBy);
    }
  };

  const provider = deps.provider;
  const forward =
    provider &&
    (async (
      request: FastifyRequest,
      reply: FastifyReply,
      { proposal, userId }: OwnedProfileUpdate,
      command: z.infer<typeof profileProposalDispatchSchema>,
    ) => {
      const deciding = command.operation === 'profile.proposal.decide';
      const approving = deciding && command.input.action === 'approve';
      let lockKey: string | undefined;
      if (
        approving &&
        (proposal.status === 'pending' || proposal.status === 'approving') &&
        proposal.publication?.state !== 'staged' &&
        proposal.publication?.state !== 'tombstoned'
      ) {
        try {
          lockKey = resolveProfileProposalApprovalTarget(repository, proposal).lockKey;
        } catch (error) {
          return reply.code(500).send({ error: error instanceof Error ? error.message : String(error) });
        }
      }
      const release = lockKey ? await lock.acquire(lockKey) : undefined;
      const assertOpen = () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Profile decision request closed');
      };
      const invalidateLocalCache = () => {
        if (proposal.targetLayer === 'primer') clearL0Cache(proposal.sourceCatId, userId);
        else clearL0CacheOwner(userId);
      };
      const outcome = await (async () => {
        try {
          assertOpen();
          return await provider.attempt(command, {
            catId: 'user',
            userId,
            threadId: proposal.sourceThreadId,
            invocationId: request.id,
            memoryProfileProposal: {
              proposalId: proposal.proposalId,
              ...(deciding ? { action: command.input.action } : {}),
              ...(deciding && command.input.action === 'reject'
                ? { rejectionReason: command.input.rejectionReason }
                : {}),
              ...(lockKey ? { lockKey } : {}),
            },
            assertCurrent: async () => assertOpen(),
            assertWriteCurrent: assertOpen,
          });
        } finally {
          release?.();
        }
      })();
      const value = outcome.status === 'failed' ? undefined : outcome.value;
      if (!deciding) {
        const result = profileProposalGetResultSchema.safeParse(value);
        if (!result.success) return reply.code(503).send({ error: 'profile_proposal_unavailable' });
        if ('error' in result.data) {
          const { statusCode, cacheInvalidation: _cacheInvalidation, ...body } = result.data;
          return reply.code(statusCode).send(body);
        }
        return result.data;
      }
      const result = profileProposalDecideResultSchema.safeParse(value);
      if (!result.success) {
        if (approving && outcome.status === 'failed' && outcome.effect === 'unknown') invalidateLocalCache();
        return reply.code(503).send({
          error: approving ? proposal.targetLayer + '_approval_unavailable' : 'profile_proposal_unavailable',
          ...(approving ? { recovery: 'retry_same_approval' } : {}),
        });
      }
      if ('cacheInvalidation' in result.data && result.data.cacheInvalidation) invalidateLocalCache();
      if ('error' in result.data) {
        const { statusCode, cacheInvalidation: _cacheInvalidation, ...body } = result.data;
        return reply.code(statusCode).send(body);
      }
      if (result.data.status === 'rejected' && result.data.deduped) return result.data;
      const saved = await store.get(proposal.proposalId);
      if (!saved || saved.createdBy !== userId || saved.status !== result.data.status)
        return reply.code(503).send({ error: 'profile_proposal_unavailable' });
      if (result.data.status === 'rejected') {
        profileUpdateRejected.add(1, { 'agent.id': saved.sourceCatId, 'target.layer': saved.targetLayer });
        socketManager.emitToUser(userId, 'proposal_updated', saved);
        return result.data;
      }
      profileUpdateApproved.add(1, { 'agent.id': saved.sourceCatId, 'target.layer': saved.targetLayer });
      const indexRefresh = await refreshProfileCollectionIndex?.(userId)?.catch((err: Error) => ({
        status: 'error' as const,
        error: err.message,
      }));
      socketManager.emitToUser(userId, 'proposal_updated', saved);
      const { cacheInvalidation: _cacheInvalidation, ...body } = result.data;
      return { ...body, ...(indexRefresh ? { indexRefreshStatus: indexRefresh.status } : {}) };
    });

  app.get('/api/profile-updates/:proposalId', async (request, reply) => {
    const proposalId = resolveProfileUpdateId(request, reply);
    if (!proposalId) return;
    const owned = await resolveOwnedProfileUpdate(request, reply, store, proposalId);
    if (!owned) return;
    if (forward) return forward(request, reply, owned, { operation: 'profile.proposal.get', input: { proposalId } });
    const { proposal } = owned;
    return { proposalId: proposal.proposalId, status: proposal.status };
  });

  app.post('/api/profile-updates/:proposalId/approve', async (request, reply) => {
    const proposalId = resolveProfileUpdateId(request, reply);
    if (!proposalId) return;
    const owned = await resolveOwnedProfileUpdate(request, reply, store, proposalId);
    if (!owned) return;
    if (forward)
      return forward(request, reply, owned, {
        operation: 'profile.proposal.decide',
        input: { action: 'approve', proposalId },
      });
    const { proposal, userId } = owned;
    await requireAnchoredPublication(store, proposal.proposalId);

    const result = await approveProfileUpdate(proposal.proposalId, userId, {
      store,
      lock,
      repository,
      approveCapsule: deps.approveCapsule,
      approveCorpus: deps.approveCorpus,
      approvePrimer: deps.approvePrimer,
      hostMemory: deps.hostMemory,
    });
    clearCommittedProfileCache(result);
    if (result.ok) {
      // F231 AC-C3 eval counter (KD-10)
      profileUpdateApproved.add(1, { 'agent.id': result.proposal.sourceCatId, 'target.layer': result.targetLayer });
      // Phase E (INV-9): refresh private collection index so owner-auth search_evidence finds
      // newly written content immediately. Awaited — not fire-and-forget (R3 ≥3-轮 fix).
      const indexRefresh = await refreshProfileCollectionIndex?.(userId)?.catch((err: Error) => ({
        status: 'error' as const,
        error: err.message,
      }));
      socketManager.emitToUser(userId, 'proposal_updated', result.proposal);
      return {
        proposalId: result.proposal.proposalId,
        status: result.proposal.status,
        writtenPath: result.proposal.writtenPath,
        recovered: result.recovered,
        revision: result.revision,
        targetLayer: result.targetLayer,
        ...(indexRefresh ? { indexRefreshStatus: indexRefresh.status } : {}),
      };
    }
    switch (result.reason) {
      case 'not_found':
        reply.status(404);
        return { error: 'Proposal not found' };
      case 'rejected':
        reply.status(409);
        return { error: 'Proposal already rejected', status: 'rejected' };
      case 'stale_hash':
        reply.status(409);
        return { error: 'Primer changed since propose (optimistic lock); re-propose', status: 'stale' };
      case 'provider_unavailable':
        return reply.status(503).send({
          error: `${proposal.targetLayer}_approval_unavailable`,
          recovery: 'retry_same_approval',
        });
      case 'claim_lost':
        reply.status(409);
        return { error: 'Proposal status changed concurrently — retry approve', status: proposal.status };
      default:
        reply.status(500);
        return { error: result.error ?? 'Profile update write failed' };
    }
  });

  app.post('/api/profile-updates/:proposalId/reject', async (request, reply) => {
    const proposalId = resolveProfileUpdateId(request, reply);
    if (!proposalId) return;
    const body = rejectBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: body.error.issues };
    }
    const owned = await resolveOwnedProfileUpdate(request, reply, store, proposalId);
    if (!owned) return;
    if (forward)
      return forward(request, reply, owned, {
        operation: 'profile.proposal.decide',
        input: { action: 'reject', proposalId, ...body.data },
      });
    const { proposal, userId } = owned;
    if (proposal.status === 'approved') {
      reply.status(409);
      return { error: 'Proposal already approved', status: 'approved' };
    }
    if (proposal.status === 'rejected') {
      return { proposalId: proposal.proposalId, status: proposal.status, deduped: true };
    }
    await requireAnchoredPublication(store, proposal.proposalId);

    // markRejected is CAS pending→rejected; an `approving` (crash-recovery in-flight) proposal
    // returns null → 409 (cannot reject a commit-in-progress).
    const marked = await store.markRejected(proposal.proposalId, userId, body.data.rejectionReason);
    if (!marked) {
      reply.status(409);
      return { error: 'Proposal status changed concurrently — retry reject', status: proposal.status };
    }
    // F231 AC-C3 eval counter (KD-10)
    profileUpdateRejected.add(1, { 'agent.id': marked.sourceCatId, 'target.layer': marked.targetLayer });
    socketManager.emitToUser(userId, 'proposal_updated', marked);
    return { proposalId: marked.proposalId, status: marked.status };
  });
}
