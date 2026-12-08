/**
 * F221 Phase B: taste proposal decision routes (user-auth approve / reject).
 *
 * POST /api/taste-proposals/:id/approve — operator approves: claim → write vignette → finalize
 * POST /api/taste-proposals/:id/reject  — operator rejects: mark rejected with reason
 * GET  /api/taste-proposals/:id         — Read proposal status
 *
 * Approve delegates to the locked checkpoint service (claim → write → checkpoint → finalize).
 * The vignette writer remains injected for testability.
 */

import type { TasteProposal } from '@cat-cafe/shared';
import {
  tasteProposalDecideResultSchema,
  type tasteProposalDispatchSchema,
  tasteProposalGetResultSchema,
  tasteProposalPreviewResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ApprovalPublicationNotAnchoredError,
  requireAnchoredPublication,
} from '../domains/approval-hub/requireAnchoredPublication.js';
import { SessionMutex } from '../domains/cats/services/agents/invocation/SessionMutex.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  approveTasteProposal as defaultApproveTasteProposal,
  type TasteApprovalCoordinator,
  type VignetteWriterFn,
} from '../domains/taste/services/approveTasteProposal.js';
import { tasteDecisionSnapshot } from '../domains/taste/services/taste-decision-snapshot.js';
import type { ITasteProposalStore } from '../domains/taste/stores/ports/TasteProposalStore.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { resolveSessionUserId, resolveStrictUserId } from '../utils/request-identity.js';
import { authorizeOwnerBrowserAction } from './owner-memory-browser-auth.js';

const paramsSchema = z.object({ id: z.string().min(1).max(200) });
const rejectBodySchema = z.object({ rejectionReason: z.string().trim().min(1).max(500).optional() }).strict();
const approveBodySchema = z
  .object({
    decisionDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

export interface TasteDecisionDeps {
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  getIndexProjection?: () => import('../domains/memory/PublishedDocumentIndex.js').PublishedIndexStatus | undefined;
  tasteProposalStore: ITasteProposalStore;
  messageStore?: Pick<IMessageStore, 'getById'>;
  socketManager: Pick<SocketManager, 'emitToUser'>;
  writeVignette: VignetteWriterFn;
  approvalCoordinator?: TasteApprovalCoordinator;
  approveTasteProposal?: typeof defaultApproveTasteProposal;
}

export function registerTasteProposalDecisionRoutes(app: FastifyInstance, deps: TasteDecisionDeps): void {
  const {
    tasteProposalStore,
    socketManager,
    writeVignette,
    approvalCoordinator = { lock: new SessionMutex(), lockKey: () => 'taste-vignette-writer' },
    approveTasteProposal = defaultApproveTasteProposal,
  } = deps;

  const provider = deps.provider;
  const forward =
    provider &&
    (async (
      request: FastifyRequest,
      reply: FastifyReply,
      owned: NonNullable<Awaited<ReturnType<typeof resolveOwnedTasteProposal>>>,
      operation: z.infer<typeof tasteProposalDispatchSchema>,
    ) => {
      const { proposal, userId } = owned;
      const assertOpen = () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Taste decision request closed');
      };
      const decision = operation.operation === 'taste.proposal.decide' ? operation.input : undefined;
      const lock =
        decision?.action === 'approve'
          ? await approvalCoordinator.lock.acquire(approvalCoordinator.lockKey())
          : undefined;
      try {
        assertOpen();
        const outcome = await provider.attempt(operation, {
          catId: 'user',
          userId,
          threadId: proposal.threadId,
          invocationId: request.id,
          memoryTasteProposal: {
            proposalId: proposal.id,
            ...(decision ? { action: decision.action, decidedAt: decision.decidedAt } : {}),
            ...(decision?.action === 'reject' ? { rejectionReason: decision.rejectionReason } : {}),
            ...(decision?.action === 'approve' ? { decisionDigest: decision.decisionDigest } : {}),
          },
          assertCurrent: async () => assertOpen(),
          assertWriteCurrent: assertOpen,
        });
        const schema =
          operation.operation === 'taste.proposal.get'
            ? tasteProposalGetResultSchema
            : operation.operation === 'taste.proposal.preview'
              ? tasteProposalPreviewResultSchema
              : tasteProposalDecideResultSchema;
        const result = schema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
        if (!result.success)
          return reply.code(503).send({ error: 'Taste writer unavailable', code: 'taste_writer_unavailable' });
        if ('error' in result.data) {
          const { status, proposalStatus, detail, ...body } = result.data;
          if (detail) request.log.warn({ proposalId: proposal.id, detail }, '[F221] Taste approval did not complete');
          return reply.code(status).send({ ...body, ...(proposalStatus ? { status: proposalStatus } : {}) });
        }
        if (decision) {
          const stored = await tasteProposalStore.get(proposal.id);
          if (stored?.userId === userId) socketManager.emitToUser(userId, 'proposal_updated', stored);
        }
        if ('publicIndexProjection' in result.data) {
          const { publicIndexProjection, ...response } = result.data;
          return {
            ...response,
            ...(publicIndexProjection && deps.getIndexProjection ? { indexProjection: deps.getIndexProjection() } : {}),
          };
        }
        return result.data;
      } finally {
        lock?.();
      }
    });

  // GET /api/taste-proposals/:id
  app.get('/api/taste-proposals/:id', async (request, reply) => {
    const resolved = await resolveOwnedTasteProposal(request, reply, tasteProposalStore, false);
    if (!resolved) return;
    if (forward)
      return forward(request, reply, resolved, {
        operation: 'taste.proposal.get',
        input: { proposalId: resolved.proposal.id },
      });
    return { proposalId: resolved.proposal.id, status: resolved.proposal.status };
  });

  // Read-only input to the F317 Host confirmation candidate. Never decides a proposal.
  app.get('/api/taste-proposals/:id/decision-preview', async (request, reply) => {
    const resolved = await resolveOwnedTasteProposal(request, reply, tasteProposalStore, false);
    if (!resolved) return;
    if (forward)
      return forward(request, reply, resolved, {
        operation: 'taste.proposal.preview',
        input: { proposalId: resolved.proposal.id },
      });
    let preview: ReturnType<typeof tasteDecisionSnapshot>;
    try {
      preview = tasteDecisionSnapshot(resolved.proposal);
    } catch {
      preview = null;
    }
    if (!preview) {
      reply.status(409);
      return { error: 'Proposal is not an anchored pending decision', code: 'candidate_unavailable' };
    }
    return preview;
  });

  // POST /api/taste-proposals/:id/approve
  app.post('/api/taste-proposals/:id/approve', async (request, reply) => {
    const body = approveBodySchema.safeParse(request.body ?? {});
    if (!body.success) return reply.status(400).send({ error: 'Invalid request body', details: body.error.issues });
    const resolved = await resolveOwnedTasteProposal(request, reply, tasteProposalStore, true);
    if (!resolved) return;
    if (!(await requireAnchored(tasteProposalStore, resolved.proposal.id, reply))) return;
    if (forward)
      return forward(request, reply, resolved, {
        operation: 'taste.proposal.decide',
        input: { action: 'approve', proposalId: resolved.proposal.id, decidedAt: Date.now(), ...body.data },
      });
    const result = await approveTasteProposal(resolved.proposal.id, resolved.userId, {
      store: tasteProposalStore,
      lock: approvalCoordinator.lock,
      lockKey: approvalCoordinator.lockKey,
      writeVignette,
      ...(body.data.decisionDigest ? { expectedDecisionDigest: body.data.decisionDigest } : {}),
      ...(deps.messageStore ? { messageStore: deps.messageStore } : {}),
    });
    if (result.ok) {
      socketManager.emitToUser(resolved.userId, 'proposal_updated', result.proposal);
      return {
        proposalId: result.proposal.id,
        status: result.proposal.status,
        vignettePath: result.proposal.vignettePath,
        recovered: result.recovered,
        ...(result.proposal.privacy === 'public' && deps.getIndexProjection
          ? { indexProjection: deps.getIndexProjection() }
          : {}),
      };
    }
    // The response body reaches only the browser; keep the writer's reason where it can be diagnosed.
    request.log[result.reason === 'write_failed' ? 'error' : 'warn'](
      { proposalId: resolved.proposal.id, reason: result.reason, detail: result.error },
      '[F221] Taste approval did not complete',
    );
    return projectFailedApproval(result, reply);
  });

  // POST /api/taste-proposals/:id/reject
  app.post('/api/taste-proposals/:id/reject', async (request, reply) => {
    const body = rejectBodySchema.safeParse(request.body ?? {});
    if (!body.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: body.error.issues };
    }
    const resolved = await resolveOwnedTasteProposal(request, reply, tasteProposalStore, true);
    if (!resolved) return;
    if (!(await requireAnchored(tasteProposalStore, resolved.proposal.id, reply))) return;
    if (forward)
      return forward(request, reply, resolved, {
        operation: 'taste.proposal.decide',
        input: {
          action: 'reject',
          proposalId: resolved.proposal.id,
          decidedAt: Date.now(),
          rejectionReason: body.data.rejectionReason ?? 'No reason provided',
        },
      });
    const rejected = await tasteProposalStore.markRejected(
      resolved.proposal.id,
      body.data.rejectionReason ?? 'No reason provided',
      resolved.userId,
    );
    if (!rejected) {
      reply.status(409);
      return { error: 'Proposal is not in pending state', status: resolved.proposal.status };
    }

    socketManager.emitToUser(resolved.userId, 'proposal_updated', rejected);
    return {
      proposalId: rejected.id,
      status: rejected.status,
    };
  });
}

async function resolveOwnedTasteProposal(
  request: FastifyRequest,
  reply: FastifyReply,
  store: ITasteProposalStore,
  requireBrowserAction: boolean,
): Promise<{ proposal: TasteProposal; userId: string } | null> {
  const params = paramsSchema.safeParse(request.params);
  if (!params.success) {
    reply.status(400).send({ error: 'Invalid proposal id' });
    return null;
  }
  const proposal = await store.get(params.data.id);
  if (!proposal) {
    reply.status(404).send({ error: 'Proposal not found' });
    return null;
  }
  const browserRequired = Boolean(proposal.correctionTarget) || (requireBrowserAction && proposal.privacy === 'public');
  const userId = browserRequired ? resolveSessionUserId(request) : resolveStrictUserId(request);
  if (!userId) {
    reply.status(401).send({ error: proposal.correctionTarget ? 'Session required' : 'Identity required' });
    return null;
  }
  if (browserRequired && requireBrowserAction && !authorizeOwnerBrowserAction(request)) {
    reply.status(403).send({ error: 'Browser owner action required' });
    return null;
  }
  if (proposal.userId !== userId) {
    reply.status(403).send({ error: 'Proposal does not belong to the current user' });
    return null;
  }
  return { proposal, userId };
}

async function requireAnchored(store: ITasteProposalStore, proposalId: string, reply: FastifyReply): Promise<boolean> {
  try {
    await requireAnchoredPublication(store, proposalId);
    return true;
  } catch (error) {
    if (!(error instanceof ApprovalPublicationNotAnchoredError)) throw error;
    reply.status(error.statusCode).send({ error: error.message, code: error.code });
    return false;
  }
}

function projectFailedApproval(
  result: Exclude<Awaited<ReturnType<typeof defaultApproveTasteProposal>>, { ok: true }>,
  reply: FastifyReply,
) {
  if (result.reason === 'decision_changed')
    return reply.status(409).send({
      error: '品味提议内容已变化或尚未确认，请重读完整提议后再批准。',
      code: result.reason,
    });
  if (result.reason === 'origin_not_eligible')
    return reply.status(409).send({
      error: '原来源已不可用或不属于审批人，不能发布这条品味。',
      code: result.reason,
    });
  if (result.reason === 'not_found') return reply.status(404).send({ error: 'Proposal not found' });
  if (result.reason === 'rejected') {
    return reply.status(409).send({ error: 'Proposal already rejected', status: 'rejected' });
  }
  if (result.reason === 'claim_lost') {
    return reply.status(409).send({ error: result.error ?? 'Proposal status changed concurrently — retry approve' });
  }
  if (result.reason === 'provider_unavailable') {
    return reply.status(503).send({ error: 'Taste writer unavailable', code: 'taste_writer_unavailable' });
  }
  if (result.reason === 'write_conflict') {
    return reply.status(409).send({ error: result.error ?? 'Taste source changed before correction approval' });
  }
  return reply.status(500).send({ error: 'Vignette write failed', detail: result.error ?? 'Unknown writer error' });
}
