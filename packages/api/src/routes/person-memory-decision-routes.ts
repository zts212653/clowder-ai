import {
  candidateClaimDraftIdSchema,
  captureCandidateIdSchema,
  validateHumanDispositionFeedbackForProducer,
} from '@cat-cafe/shared';
import {
  peopleOwnerProposalStatusResultSchema,
  peopleProposalDecideInputSchema,
  peopleProposalDecideResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PersonMemoryRejectResult, PersonMemoryStore } from '../domains/memory/people/PersonMemoryStore.js';
import { projectPersonMemoryProposalStatus } from '../domains/memory/people/person-memory-proposal-status.js';
import {
  observePersonMemoryStage,
  type PersonMemoryTelemetryOutcome,
} from '../domains/memory/people/person-memory-telemetry.js';
import type { MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { resolveStrictUserId } from '../utils/request-identity.js';

const paramsSchema = z.object({ proposalId: captureCandidateIdSchema }).strict();
const decisionIdSchema = z.string().trim().min(1).max(200);
const approveSchema = z
  .object({
    selectedDraftIds: z.array(candidateClaimDraftIdSchema).min(1).max(3),
    decisionId: decisionIdSchema,
  })
  .strict();
const simpleDecisionSchema = z.object({ decisionId: decisionIdSchema }).strict();
const rejectSchema = z
  .object({
    decisionId: decisionIdSchema,
    feedback: z.unknown().optional(),
  })
  .strict();
const undoSchema = z
  .object({
    decisionId: decisionIdSchema,
    requestId: z.string().trim().min(1).max(200),
  })
  .strict();

export interface PersonMemoryDecisionDeps {
  store: PersonMemoryStore;
  peopleProvider?: MemoryPluginHost;
  socketManager: Pick<SocketManager, 'emitToUser'>;
}

function decisionOutcome(outcome: string): PersonMemoryTelemetryOutcome {
  if (outcome === 'applied') return 'success';
  if (outcome === 'replayed') return 'replayed';
  if (outcome === 'not_available') return 'not_available';
  if (outcome === 'conflict') return 'conflict';
  return 'error';
}

function assertProposalRequestCurrent(request: FastifyRequest, reply: FastifyReply, ownerUserId: string): void {
  request.assertSessionCurrent?.();
  if (request.raw.aborted || reply.raw.destroyed || resolveStrictUserId(request) !== ownerUserId)
    throw new Error('Person proposal request closed');
}

async function readOwnedProposal(request: FastifyRequest, reply: FastifyReply, deps: PersonMemoryDecisionDeps) {
  const params = paramsSchema.safeParse(request.params);
  if (!params.success) {
    reply.status(400).send({ error: 'invalid_proposal_id' });
    return null;
  }
  const ownerUserId = resolveStrictUserId(request);
  if (!ownerUserId) {
    reply.status(401).send({ error: 'identity_required' });
    return null;
  }
  const { proposalId } = params.data;
  const provider = deps.peopleProvider;
  if (provider) {
    const result = await provider.attempt(
      { operation: 'people.proposal.status', input: { proposalId, audience: 'browser_owner' } },
      {
        userId: ownerUserId,
        catId: 'user',
        threadId: 'person-memory',
        invocationId: request.id,
        memoryPeopleProposalStatus: { proposalId },
        assertCurrent: async () => assertProposalRequestCurrent(request, reply, ownerUserId),
      },
    );
    const output = peopleOwnerProposalStatusResultSchema.safeParse(
      result.status === 'failed' ? undefined : result.value,
    );
    if (output.success && !('error' in output.data) && output.data.view.proposalId === proposalId) {
      return { ownerUserId, ...output.data };
    }
    if (output.success && 'error' in output.data && output.data.error === 'not_available')
      reply.status(404).send({ error: 'not_available' });
    else reply.status(503).send({ error: 'Person memory unavailable' });
    return null;
  }
  const candidate = await deps.store.getCandidateForOwner(ownerUserId, proposalId);
  if (!candidate) {
    reply.status(404).send({ error: 'not_available' });
    return null;
  }
  return {
    ownerUserId,
    view: projectPersonMemoryProposalStatus(candidate),
    sourceThreadId: candidate.sourceMessageRef?.threadId ?? null,
  };
}

type OwnedProposal = NonNullable<Awaited<ReturnType<typeof readOwnedProposal>>>;

function emitStatus(
  deps: PersonMemoryDecisionDeps,
  ownerUserId: string,
  view: Pick<OwnedProposal['view'], 'proposalId' | 'publicationState' | 'approvalCardMessageId'>,
  status: string,
  receipts?: {
    decisionReceipt?: Record<string, unknown>;
    undoReceipt?: Record<string, unknown>;
  },
): void {
  const { approvalCardMessageId, proposalId, publicationState } = view;
  deps.socketManager.emitToUser(ownerUserId, 'proposal_updated', {
    proposalId,
    sourceFeatureId: 'F276',
    status,
    publicationState,
    ...(approvalCardMessageId ? { approvalCardMessageId } : {}),
    ...(receipts?.decisionReceipt ? { decisionReceipt: receipts.decisionReceipt } : {}),
    ...(receipts?.undoReceipt ? { undoReceipt: receipts.undoReceipt } : {}),
  });
}

function rejectErrorResponse(result: PersonMemoryRejectResult, reply: FastifyReply): { error: string } | null {
  const errors: Partial<Record<PersonMemoryRejectResult['outcome'], { status: number; error: string }>> = {
    not_available: { status: 404, error: 'not_available' },
    conflict: { status: 409, error: 'decision_conflict' },
    legacy_disposition_unmigrated: { status: 409, error: 'legacy_disposition_unmigrated' },
    invariant_failure: { status: 500, error: 'disposition_invariant_failure' },
  };
  const error = errors[result.outcome];
  if (!error) return null;
  reply.status(error.status);
  return { error: error.error };
}

export function registerPersonMemoryDecisionRoutes(app: FastifyInstance, deps: PersonMemoryDecisionDeps): void {
  const provider = deps.peopleProvider;
  const dispatch =
    provider &&
    (async (
      input: z.infer<typeof peopleProposalDecideInputSchema>,
      request: FastifyRequest,
      reply: FastifyReply,
      owned: OwnedProposal,
    ) => {
      const { ownerUserId, sourceThreadId, view } = owned;
      if (!sourceThreadId) return reply.status(503).send({ error: 'Person memory unavailable' });
      const result = await provider.attempt(
        { operation: 'people.proposal.decide', input },
        {
          userId: ownerUserId,
          catId: 'user',
          threadId: sourceThreadId,
          invocationId: input.decisionId,
          memoryPeopleDecision: { proposalId: view.proposalId },
          assertCurrent: async () => assertProposalRequestCurrent(request, reply, ownerUserId),
        },
      );
      const output = peopleProposalDecideResultSchema.safeParse(result.status === 'failed' ? undefined : result.value);
      if (!output.success) return reply.status(503).send({ error: 'Person memory unavailable' });
      if ('error' in output.data) {
        const { error } = output.data;
        if (error === 'not_available') return reply.status(404).send({ error });
        if (error === 'decision_conflict')
          return reply.status(409).send({ error: input.action === 'undo' ? 'undo_conflict' : error });
        if (error === 'legacy_disposition_unmigrated') return reply.status(409).send({ error });
        if (error === 'disposition_invariant_failure') return reply.status(500).send({ error });
        if (error === 'invalid_feedback' && 'reason' in output.data) return reply.status(400).send(output.data);
        return reply.status(503).send({ error: 'Person memory unavailable' });
      }
      const { status, proposalId: _proposalId, deduped, ...receipt } = output.data;
      if (!deduped || (input.action !== 'withdraw' && input.action !== 'reject')) {
        emitStatus(
          deps,
          ownerUserId,
          view,
          status,
          input.action === 'approve'
            ? { decisionReceipt: receipt }
            : input.action === 'undo'
              ? { undoReceipt: receipt }
              : undefined,
        );
      }
      return output.data;
    });
  app.get('/api/person-memory-proposals/:proposalId', async (request, reply) => {
    const owned = await readOwnedProposal(request, reply, deps);
    if (!owned) return;
    return owned.view;
  });

  app.post('/api/person-memory-proposals/:proposalId/approve', async (request, reply) => {
    const body = approveSchema.safeParse(request.body);
    if (!body.success) {
      reply.status(400);
      return { error: 'invalid_request', details: body.error.issues };
    }
    const owned = await readOwnedProposal(request, reply, deps);
    if (!owned) return;
    if (owned.view.publicationState !== 'anchored') {
      reply.status(409);
      return { error: 'proposal_not_anchored' };
    }
    if (dispatch)
      return dispatch({ ...body.data, action: 'approve', proposalId: owned.view.proposalId }, request, reply, owned);
    const result = await observePersonMemoryStage(
      'materialize',
      () =>
        deps.store.approveDrafts({
          ownerUserId: owned.ownerUserId,
          candidateId: owned.view.proposalId,
          selectedDraftIds: body.data.selectedDraftIds,
          decisionId: body.data.decisionId,
          authorizedAt: Date.now(),
        }),
      (value) => decisionOutcome(value.outcome),
    );
    if (result.outcome === 'not_available') {
      reply.status(404);
      return { error: 'not_available' };
    }
    if (result.outcome === 'conflict') {
      reply.status(409);
      return { error: 'decision_conflict' };
    }
    emitStatus(deps, owned.ownerUserId, owned.view, result.receipt.state, {
      decisionReceipt: result.receipt as unknown as Record<string, unknown>,
    });
    return {
      proposalId: owned.view.proposalId,
      status: result.receipt.state,
      ...result.receipt,
      ...(result.outcome === 'replayed' ? { deduped: true } : {}),
    };
  });

  app.post('/api/person-memory-proposals/:proposalId/undo', async (request, reply) => {
    const body = undoSchema.safeParse(request.body);
    if (!body.success) {
      reply.status(400);
      return { error: 'invalid_request', details: body.error.issues };
    }
    const owned = await readOwnedProposal(request, reply, deps);
    if (!owned) return;
    if (dispatch)
      return dispatch({ ...body.data, action: 'undo', proposalId: owned.view.proposalId }, request, reply, owned);
    const result = await observePersonMemoryStage(
      'undo',
      () =>
        deps.store.undoDecision({
          ownerUserId: owned.ownerUserId,
          candidateId: owned.view.proposalId,
          decisionId: body.data.decisionId,
          requestId: body.data.requestId,
          undoneAt: Date.now(),
        }),
      (value) => decisionOutcome(value.outcome),
    );
    if (result.outcome === 'not_available') {
      reply.status(404);
      return { error: 'not_available' };
    }
    if (result.outcome === 'conflict') {
      reply.status(409);
      return { error: 'undo_conflict' };
    }
    if (!('receipt' in result)) throw new Error('F276 undo result missing receipt');
    emitStatus(deps, owned.ownerUserId, owned.view, result.receipt.candidateState, {
      undoReceipt: result.receipt as unknown as Record<string, unknown>,
    });
    return {
      proposalId: owned.view.proposalId,
      status: result.receipt.candidateState,
      ...result.receipt,
      ...(result.outcome === 'replayed' ? { deduped: true } : {}),
    };
  });

  app.post('/api/person-memory-proposals/:proposalId/not-now', async (request, reply) => {
    const body = simpleDecisionSchema.safeParse(request.body);
    if (!body.success) {
      reply.status(400);
      return { error: 'invalid_request', details: body.error.issues };
    }
    const owned = await readOwnedProposal(request, reply, deps);
    if (!owned) return;
    if (dispatch)
      return dispatch({ ...body.data, action: 'not_now', proposalId: owned.view.proposalId }, request, reply, owned);
    const updated = await observePersonMemoryStage('decision', () =>
      deps.store.markNotNow(owned.ownerUserId, owned.view.proposalId, Date.now()),
    );
    emitStatus(deps, owned.ownerUserId, owned.view, updated.state);
    return { proposalId: updated.candidateId, status: updated.state };
  });

  app.post('/api/person-memory-proposals/:proposalId/reject', async (request, reply) => {
    const body = rejectSchema.safeParse(request.body);
    if (!body.success) {
      reply.status(400);
      return { error: 'invalid_request', details: body.error.issues };
    }
    const validatedFeedback = validateHumanDispositionFeedbackForProducer('F276', body.data.feedback);
    if (!validatedFeedback.success) {
      reply.status(400);
      return { error: 'invalid_feedback', reason: validatedFeedback.reason };
    }
    const owned = await readOwnedProposal(request, reply, deps);
    if (!owned) return;
    if (dispatch)
      return dispatch(
        {
          action: 'reject',
          proposalId: owned.view.proposalId,
          decisionId: body.data.decisionId,
          feedback: validatedFeedback.data,
        },
        request,
        reply,
        owned,
      );
    const result = await observePersonMemoryStage(
      'decision',
      () =>
        deps.store.rejectCandidate({
          ownerUserId: owned.ownerUserId,
          candidateId: owned.view.proposalId,
          decisionId: body.data.decisionId,
          feedback: validatedFeedback.data,
          decidedAt: Date.now(),
        }),
      (value) => decisionOutcome(value.outcome),
    );
    const errorResponse = rejectErrorResponse(result, reply);
    if (errorResponse) return errorResponse;
    if (!('candidate' in result)) {
      reply.status(500);
      return { error: 'unexpected_decision_outcome' };
    }
    if (result.outcome === 'applied')
      emitStatus(deps, owned.ownerUserId, projectPersonMemoryProposalStatus(result.candidate), result.candidate.state);
    return {
      proposalId: result.candidate.candidateId,
      status: result.candidate.state,
      ...(result.outcome === 'replayed' ? { deduped: true } : {}),
    };
  });

  app.post('/api/person-memory-proposals/:proposalId/withdraw', async (request, reply) => {
    const body = simpleDecisionSchema.safeParse(request.body);
    if (!body.success) {
      reply.status(400);
      return { error: 'invalid_request', details: body.error.issues };
    }
    const owned = await readOwnedProposal(request, reply, deps);
    if (!owned) return;
    if (owned.view.status === 'withdrawn') {
      return { proposalId: owned.view.proposalId, status: 'withdrawn', deduped: true };
    }
    if (owned.view.status !== 'pending_approval' && owned.view.status !== 'not_now') {
      reply.status(409);
      return { error: 'decision_conflict' };
    }
    if (dispatch)
      return dispatch({ ...body.data, action: 'withdraw', proposalId: owned.view.proposalId }, request, reply, owned);
    const updated = await observePersonMemoryStage('decision', () =>
      deps.store.withdrawCandidate(owned.ownerUserId, owned.view.proposalId, Date.now()),
    );
    emitStatus(deps, owned.ownerUserId, projectPersonMemoryProposalStatus(updated), updated.state);
    return { proposalId: updated.candidateId, status: updated.state };
  });
}
