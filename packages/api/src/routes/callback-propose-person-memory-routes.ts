import type { ApprovalEnvelope } from '@cat-cafe/shared';
import { type PeopleDispatchInput, peopleProposeResultSchema } from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApprovalCardCommittedError, ApprovalIngress } from '../domains/approval-hub/ApprovalIngress.js';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { DeferredPersonMemoryReceiptStore } from '../domains/memory/DeferredPersonMemoryReceiptStore.js';
import type { OwnerPrivateArtifactResolver } from '../domains/memory/people/PersonMemorySourceBundleResolver.js';
import type { PersonMemoryStore, StoredPersonMemoryCandidate } from '../domains/memory/people/PersonMemoryStore.js';
import { DeferredPersonMemoryCommitConflictError } from '../domains/memory/people/person-memory-candidate-publication.js';
import { observePersonMemoryStage } from '../domains/memory/people/person-memory-telemetry.js';
import type { WorkspacePersonResolver } from '../domains/memory/people/WorkspacePersonResolver.js';
import type { WriteOpportunityDeliveryStore } from '../domains/memory/people/WriteOpportunityDeliveryStore.js';
import type { WriteOpportunityTerminalLedger } from '../domains/memory/people/WriteOpportunityTerminalLedger.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import { withMemoryCallbackContext } from './memory/memory-callback-context.js';
import { candidateIdForProposal } from './person-memory-proposal-candidate.js';
import {
  type PreparedPersonMemoryProposal,
  resolveProposalEvidence,
  resolveProposalPerson,
} from './person-memory-proposal-evidence.js';
import { prepareProposalCandidate } from './person-memory-proposal-execution.js';
import { type PersonMemoryProposalFailure, proposalSchemaPreflight } from './person-memory-proposal-preflight.js';
import { publishPersonMemoryCandidate } from './person-memory-proposal-publication.js';
import { proposePersonMemorySchema } from './person-memory-proposal-source-contract.js';
import {
  closeProposalOpportunity,
  prepareProposalOpportunityBinding,
} from './person-memory-proposal-write-opportunity.js';
import { recordWriteOpportunityRouteError } from './write-opportunity-route-telemetry.js';

export interface ProposePersonMemoryDeps {
  registry: InvocationRegistry;
  dispatch?: (
    request: Extract<PeopleDispatchInput, { operation: 'people.propose' }>,
    caller: PluginCallContext,
  ) => Promise<unknown>;
  useOpportunityPort?: boolean;
  store: PersonMemoryStore;
  workspacePersonResolver: WorkspacePersonResolver;
  messageStore: IMessageStore;
  socketManager: SocketManager;
  approvalIngress?: Pick<ApprovalIngress, 'publish'>;
  ownerPrivateArtifactResolver?: OwnerPrivateArtifactResolver;
  deferredReceiptStore?: Pick<DeferredPersonMemoryReceiptStore, 'bindProcessorInvocation'>;
  writeOpportunityDeliveryStore?: WriteOpportunityDeliveryStore;
  writeOpportunityTerminalLedger?: WriteOpportunityTerminalLedger;
}

type PreparedProposal = PreparedPersonMemoryProposal;

function prepareProposal(request: FastifyRequest, reply: FastifyReply): PreparedProposal | null {
  const auth = requireCallbackAuth(request, reply);
  if (!auth) return null;
  const body = proposePersonMemorySchema.safeParse(request.body);
  if (!body.success) {
    const knownPreflight = proposalSchemaPreflight(body.error.issues);
    if (knownPreflight) {
      reply.status(422).send({ error: 'person_memory_preflight_failed', preflight: knownPreflight });
      return null;
    }
    reply.status(400).send({ error: 'Invalid request body', details: body.error.issues });
    return null;
  }
  const originMessageId = auth.originTriggerMessageId ?? auth.a2aTriggerMessageId;
  if (!originMessageId) {
    reply.status(400).send({ error: 'Exact source message is required for an approval proposal' });
    return null;
  }
  return { auth, body: body.data, originMessageId };
}

function rejectProposal(reply: FastifyReply, failure: PersonMemoryProposalFailure): Record<string, unknown> {
  reply.status(failure.statusCode);
  return failure.payload;
}

function emitReplacementUpdate(
  candidate: StoredPersonMemoryCandidate,
  ownerUserId: string,
  socketManager: SocketManager,
): void {
  if (!candidate.replacesProposalId) return;
  socketManager.emitToUser(ownerUserId, 'proposal_updated', {
    proposalId: candidate.replacesProposalId,
    sourceFeatureId: 'F276',
    status: 'withdrawn',
    replacedByProposalId: candidate.candidateId,
  });
}

async function handleProposal(
  prepared: PreparedProposal,
  request: FastifyRequest,
  reply: FastifyReply,
  deps: ProposePersonMemoryDeps,
  ingress: Pick<ApprovalIngress, 'publish'>,
) {
  const { auth } = prepared;
  if (!(await deps.registry.isLatest(auth.invocationId))) return { status: 'stale_ignored' };
  const opportunityBinding = await prepareProposalOpportunityBinding(prepared, deps, reply);
  if (!opportunityBinding) return;
  const evidence = await resolveProposalEvidence(prepared, deps);
  if (evidence.status === 'error') return rejectProposal(reply, evidence.failure);
  const person = await resolveProposalPerson(prepared, deps);
  if (person.status === 'error') return rejectProposal(reply, person.failure);
  const execution = await prepareProposalCandidate(prepared, person.value, evidence.value, opportunityBinding, deps);
  if (execution.status === 'error') return rejectProposal(reply, execution.failure);
  const { candidate, prior, card } = execution.value;
  if (
    await closeProposalOpportunity({
      binding: opportunityBinding,
      candidate,
      prior,
      auth,
      request,
      reply,
      store: deps.store,
    })
  ) {
    return;
  }
  let envelope: ApprovalEnvelope;
  try {
    envelope = await observePersonMemoryStage('publish', () =>
      publishPersonMemoryCandidate(ingress, deps.store, candidate, card),
    );
  } catch (error) {
    if (error instanceof ApprovalCardCommittedError && error.cause instanceof DeferredPersonMemoryCommitConflictError) {
      reply.status(409);
      return { error: 'deferred_receipt_transition_conflict' };
    }
    throw error;
  }
  emitReplacementUpdate(candidate, auth.userId, deps.socketManager);
  return {
    candidateId: candidate.candidateId,
    status: candidate.state === 'staged' ? 'pending_approval' : candidate.state,
    messageId: envelope.approvalCardRef.messageId,
    ...(candidate.replacesProposalId ? { replacesProposalId: candidate.replacesProposalId } : {}),
    ...(prior ? { deduped: true } : {}),
  };
}

const proposalErrors: Readonly<Record<string, number>> = {
  'Invalid request body': 400,
  'Exact source message is required for an approval proposal': 400,
  'Person memory unavailable': 503,
  identity_resolution_unavailable: 503,
  publication_unavailable: 503,
  deferred_receipt_unavailable: 503,
  write_opportunity_disposition_unavailable: 503,
  write_opportunity_terminal_authority_unavailable: 503,
  not_available: 404,
  duplicate_source_coordinate: 422,
  person_memory_preflight_failed: 422,
};

export function registerCallbackProposePersonMemoryRoutes(app: FastifyInstance, deps: ProposePersonMemoryDeps): void {
  const ingress =
    deps.approvalIngress ??
    new ApprovalIngress({
      messageStore: deps.messageStore,
      socketManager: deps.socketManager,
    });
  app.post('/api/callbacks/propose-person-memory', async (request, reply) => {
    const prepared = prepareProposal(request, reply);
    if (!prepared) return;
    const { dispatch } = deps;
    if (!dispatch || (prepared.body.writeOpportunityRef && !deps.useOpportunityPort))
      return handleProposal(prepared, request, reply, deps, ingress);
    const { auth, originMessageId, body } = prepared;
    if (!(await deps.registry.isLatest(auth.invocationId))) return { status: 'stale_ignored' };
    if (!deps.useOpportunityPort && !(await prepareProposalOpportunityBinding(prepared, deps, reply))) return;
    const result = await withMemoryCallbackContext(request, reply, auth, deps.registry, (caller, signal) =>
      dispatch(
        { operation: 'people.propose', input: body },
        {
          ...caller,
          memoryPeopleProposal: true,
          ...(deps.useOpportunityPort
            ? {
                memoryPeopleOpportunity: {
                  kind: 'propose',
                  ref: body.writeOpportunityRef,
                  proposalId: candidateIdForProposal(body, auth),
                  sourceMessageId: originMessageId,
                  deferredReceipt: body.deferredReceipt,
                  signal,
                },
              }
            : {}),
        },
      ),
    );
    const parsed = peopleProposeResultSchema.safeParse(result);
    if (!parsed.success) return reply.status(503).send({ error: 'Person memory unavailable' });
    if ('error' in parsed.data) {
      if (parsed.data.error === 'write_opportunity_generation_conflict')
        recordWriteOpportunityRouteError('already_disposed');
      if (parsed.data.error === 'write_opportunity_terminal_authority_unavailable')
        recordWriteOpportunityRouteError('terminal_ledger_unavailable');
      return reply.status(proposalErrors[parsed.data.error] ?? 409).send(parsed.data);
    }
    if ('replacesProposalId' in parsed.data && parsed.data.replacesProposalId) {
      deps.socketManager.emitToUser(auth.userId, 'proposal_updated', {
        proposalId: parsed.data.replacesProposalId,
        sourceFeatureId: 'F276',
        status: 'withdrawn',
        replacedByProposalId: parsed.data.candidateId,
      });
    }
    return parsed.data;
  });
}
