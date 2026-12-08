import { isDeepStrictEqual } from 'node:util';
import {
  type EventMemoryCorrectionProposal,
  type EventMemoryCorrectionProposalInput,
  eventMemoryCorrectionProposalInputSchema,
  generateProposalId,
} from '@cat-cafe/shared';
import { eventCorrectionCaptureResultSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ApprovalIngress } from '../domains/approval-hub/ApprovalIngress.js';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { eventMemoryRevision, type StoredEventMemoryLifecycle } from '../domains/memory/EventMemoryStore.js';
import type { EventMemoryCorrectionProposalStore } from '../domains/memory/event/EventMemoryCorrectionProposalStore.js';
import type { EventMemoryPort } from '../domains/memory/event/event-memory-port.js';
import {
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { registerCallbackAuthHook, requireCallbackAuth } from './callback-auth-prehandler.js';
import type { EventMemorySourceReaders } from './event-memory-source.js';
import { readEventMemorySource } from './event-memory-source.js';
import { withMemoryCallbackContext } from './memory/memory-callback-context.js';
import { readMemoryProposalRetryOrigin } from './memory-proposal-retry-origin.js';
import { callbackProposalApprovalOrigin, publishEventMemoryCorrectionProposal } from './wave2-proposal-publication.js';

export interface ProposeEventMemoryCorrectionDeps {
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  registry: InvocationRegistry;
  eventMemoryStore: Pick<EventMemoryPort, 'getEvent'>;
  proposalStore: EventMemoryCorrectionProposalStore;
  approvalIngress: ApprovalIngress;
  sourceReaders: EventMemorySourceReaders;
}

export const callbackProposeEventMemoryCorrectionRoutes: FastifyPluginAsync<ProposeEventMemoryCorrectionDeps> = async (
  app,
  opts,
) => {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MemoryProviderCallError) {
      void reply.code(503).send({ error: 'memory_unavailable', effect: error.effect });
      return;
    }
    throw error;
  });
  registerCallbackAuthHook(app, opts.registry);

  app.post('/api/callbacks/propose-event-memory-correction', async (request, reply) => {
    const actor = requireCallbackAuth(request, reply);
    if (!actor) return;
    const parsed = eventMemoryCorrectionProposalInputSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid request body', details: parsed.error.issues });
    }
    const input = parsed.data;
    if (opts.provider) {
      const provider = opts.provider;
      return withMemoryCallbackContext(
        request,
        reply,
        actor,
        opts.registry,
        async (caller, signal) => {
          const outcome = await provider.attempt(
            { operation: 'event.correction.propose', input },
            {
              ...caller,
              memoryEventCorrectionCapture: { input, isLatest: () => opts.registry.isLatest(actor.invocationId) },
            },
            signal,
          );
          if (outcome.status === 'failed') {
            if (outcome.effect === 'unknown') throw outcome.error;
            return reply.code(503).send({ error: 'memory_unavailable', effect: outcome.effect });
          }
          const result = eventCorrectionCaptureResultSchema.parse(outcome.value);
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
    const deduped = await recoverDeduplicated(actor, input, opts, reply);
    if (deduped) return deduped;
    if (!(await opts.registry.isLatest(actor.invocationId))) return { status: 'stale_ignored' };

    const event = await resolveProposalTarget(actor.userId, input, opts, reply);
    if (!event) return;

    const proposalId = generateProposalId();
    const winner = await opts.proposalStore.reserveDedup(actor.userId, input.clientRequestId, proposalId);
    if (winner !== proposalId) {
      return recoverReservationWinner(winner, actor, input, opts, reply);
    }
    return createAndPublishProposal(proposalId, actor, input, event, opts);
  });
};

type CallbackActor = NonNullable<ReturnType<typeof requireCallbackAuth>>;

async function recoverDeduplicated(
  actor: CallbackActor,
  input: EventMemoryCorrectionProposalInput,
  opts: ProposeEventMemoryCorrectionDeps,
  reply: FastifyReply,
) {
  const existingId = await opts.proposalStore.getDedupProposalId(actor.userId, input.clientRequestId);
  if (!existingId) return null;
  const existing = await opts.proposalStore.get(existingId);
  return existing ? recoverExisting(existing, actor, input, opts, reply) : null;
}

async function resolveProposalTarget(
  ownerUserId: string,
  input: EventMemoryCorrectionProposalInput,
  opts: ProposeEventMemoryCorrectionDeps,
  reply: FastifyReply,
): Promise<StoredEventMemoryLifecycle | null> {
  const event = await opts.eventMemoryStore.getEvent(input.eventId, ownerUserId);
  if (!event || event.ownerUserId !== ownerUserId || event.status !== 'active') {
    reply.status(404).send({ error: 'Event not found' });
    return null;
  }
  if (eventMemoryRevision(event) !== input.expectedRevision) {
    reply.status(409).send({ error: 'Revision changed', code: 'stale_revision' });
    return null;
  }
  if ((await readEventMemorySource(event, ownerUserId, opts.sourceReaders)).status !== 'ready') {
    reply.status(409).send({ error: 'Event source unavailable', code: 'source_unavailable' });
    return null;
  }
  return event;
}

async function recoverReservationWinner(
  proposalId: string,
  actor: CallbackActor,
  input: EventMemoryCorrectionProposalInput,
  opts: ProposeEventMemoryCorrectionDeps,
  reply: FastifyReply,
) {
  const existing = await opts.proposalStore.get(proposalId);
  if (existing) return recoverExisting(existing, actor, input, opts, reply);
  reply.header('retry-after', '1');
  return reply.status(503).send({ error: 'Proposal reservation in-flight', status: 'retryable' });
}

async function createAndPublishProposal(
  proposalId: string,
  actor: CallbackActor,
  input: EventMemoryCorrectionProposalInput,
  event: StoredEventMemoryLifecycle,
  opts: ProposeEventMemoryCorrectionDeps,
) {
  const originRef = callbackProposalApprovalOrigin(actor, `Event memory correction from ${actor.catId}`);
  try {
    const proposal = await opts.proposalStore.create({
      proposalId,
      eventId: event.eventId,
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      suggestedPatch: input.suggestedPatch,
      ownerUserId: actor.userId,
      sourceCatId: actor.catId,
      sourceThreadId: actor.threadId,
      sourceInvocationId: actor.invocationId,
      source: { threadId: event.threadId, messageId: event.messageId },
      clientRequestId: input.clientRequestId,
      approvalOriginRef: originRef,
    });
    await publishEventMemoryCorrectionProposal(opts.approvalIngress, opts.proposalStore, proposal, originRef);
    return { proposalId: proposal.proposalId, status: proposal.status };
  } catch (error) {
    await opts.proposalStore.releaseDedup(actor.userId, input.clientRequestId, proposalId).catch(() => {});
    throw error;
  }
}

async function recoverExisting(
  proposal: EventMemoryCorrectionProposal,
  actor: { userId: string; threadId: string; invocationId: string; catId: string },
  input: EventMemoryCorrectionProposalInput,
  opts: ProposeEventMemoryCorrectionDeps,
  reply: FastifyReply,
) {
  if (proposal.ownerUserId !== actor.userId) return reply.status(404).send({ error: 'Proposal not found' });
  if (proposal.publication?.state === 'staged' && proposal.sourceThreadId !== actor.threadId) {
    return reply.status(409).send({
      error: 'Staged proposal recovery must run in its original thread',
      status: 'origin_thread_required',
      sourceThreadId: proposal.sourceThreadId,
    });
  }
  if (
    proposal.sourceCatId !== actor.catId ||
    proposal.sourceThreadId !== actor.threadId ||
    proposal.eventId !== input.eventId ||
    proposal.expectedRevision !== input.expectedRevision ||
    proposal.reason !== input.reason ||
    !isDeepStrictEqual(proposal.suggestedPatch, input.suggestedPatch)
  ) {
    return reply.status(409).send({ error: 'client_request_conflict' });
  }
  if (!(await readMemoryProposalRetryOrigin(opts.approvalIngress, 'F321', proposal))) {
    return reply.status(409).send({ error: 'origin_not_eligible' });
  }
  if (proposal.publication?.state === 'staged') {
    await publishEventMemoryCorrectionProposal(
      opts.approvalIngress,
      opts.proposalStore,
      proposal,
      proposal.approvalOriginRef,
    );
    return { proposalId: proposal.proposalId, status: proposal.status, recovered: true };
  }
  return { proposalId: proposal.proposalId, status: proposal.status, deduped: true };
}
