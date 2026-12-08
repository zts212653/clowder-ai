import {
  type PeopleDispatchInput,
  type PeopleOwnerMutationScope,
  peopleClaimChangeResultSchema,
  peopleEventAmendResultSchema,
  type peoplePersonForgetDispatchSchema,
  peoplePersonForgetResultSchema,
  type peopleProposalForgetDispatchSchema,
  peopleProposalForgetWriteResultSchema,
  peopleRedactInputSchema,
  peopleRedactResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import {
  type PersonMemoryDrillInput,
  PersonMemoryRecallService,
} from '../domains/memory/people/PersonMemoryRecallService.js';
import type { PersonMemoryStore } from '../domains/memory/people/PersonMemoryStore.js';
import { personMemoryCardRevision } from '../domains/memory/people/person-memory-card-revision.js';
import { projectPersonMemoryProposalStatus } from '../domains/memory/people/person-memory-proposal-status.js';
import { observePersonMemoryStage } from '../domains/memory/people/person-memory-telemetry.js';
import type { WorkspacePersonResolver } from '../domains/memory/people/WorkspacePersonResolver.js';
import {
  createLegacyMemoryDirectReadAcknowledgement,
  memoryReadConsumerScope,
} from '../domains/memory/read-usage/MemoryDirectReadEvidence.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import { requireCallbackAuth, requireCallbackPrincipal } from './callback-auth-prehandler.js';
import { deliverMemoryDirectRead, finishMemoryDirectRead } from './memory-direct-read-response.js';
import {
  amendSchema,
  correctSchema,
  drillSchema,
  exactSource,
  forgetProposalSchema,
  forgetSchema,
  invalid,
  proposalStatusParamsSchema,
  recallSchema,
  redactSchema,
  resultOutcome,
  retireSchema,
} from './person-memory-lifecycle-route-contract.js';
import {
  prepareCandidateWriteOpportunityInvalidation,
  preparePersonWriteOpportunityInvalidation,
} from './person-memory-write-opportunity-route-invalidation.js';

type OwnerMutationDispatch = Extract<PeopleDispatchInput, { operation: PeopleOwnerMutationScope['operation'] }>;

export interface CallbackPersonMemoryDeps {
  forgetProvider?: {
    dispatch(
      request: z.infer<typeof peoplePersonForgetDispatchSchema | typeof peopleProposalForgetDispatchSchema>,
      caller: PluginCallContext,
    ): Promise<unknown>;
    registry: Pick<InvocationRegistry, 'verify'>;
  };
  redaction?: {
    dispatch(
      request: Extract<PeopleDispatchInput, { operation: 'people.redact' }>,
      caller: PluginCallContext,
    ): Promise<unknown>;
    registry: Pick<InvocationRegistry, 'verify'>;
  };
  ownerMutation?: {
    dispatch(request: OwnerMutationDispatch, caller: PluginCallContext): Promise<unknown>;
    registry: Pick<InvocationRegistry, 'verify'>;
  };
  readEvidenceDb?: import('better-sqlite3').Database;
  store: Pick<
    PersonMemoryStore,
    | 'getCandidateForOwner'
    | 'correctClaim'
    | 'retireClaim'
    | 'amendInteractionEvent'
    | 'redactItem'
    | 'hardForget'
    | 'hardForgetProposal'
    | 'listCandidateIdsForPerson'
  >;
  recallService?: PersonMemoryRecallService;
  workspacePersonResolver?: WorkspacePersonResolver;
  writeOpportunityTerminalLedger?: import('../domains/memory/people/WriteOpportunityTerminalLedger.js').WriteOpportunityTerminalLedger;
  writeOpportunityDeliveryStore?: import('../domains/memory/people/WriteOpportunityDeliveryStore.js').WriteOpportunityDeliveryStore;
}

function requireWorkspacePersonResolver(deps: CallbackPersonMemoryDeps): WorkspacePersonResolver {
  if (!deps.workspacePersonResolver) {
    throw new Error('F276 recall requires a workspace person resolver');
  }
  return deps.workspacePersonResolver;
}

export function registerCallbackPersonMemoryRoutes(
  app: FastifyInstance,
  deps: CallbackPersonMemoryDeps,
  registerLegacyReads = true,
): void {
  const ownerMutation = deps.ownerMutation;
  const forwardOwnerMutation =
    ownerMutation &&
    (async (
      request: FastifyRequest,
      reply: FastifyReply,
      mutation: OwnerMutationDispatch,
      bound: NonNullable<ReturnType<typeof exactSource>>,
      invalidate: (applied: boolean) => Promise<boolean>,
    ) => {
      const { auth, ownerUserId, sourceMessageRef } = bound;
      const operation = mutation.operation;
      const { personId, requestId, sourceMessageId } = mutation.input;
      const scope: PeopleOwnerMutationScope =
        mutation.operation === 'people.event.amend'
          ? {
              operation: mutation.operation,
              personId,
              requestId,
              sourceMessageId,
              expectedEventId: mutation.input.expectedEventId,
            }
          : {
              operation: mutation.operation,
              personId,
              requestId,
              sourceMessageId,
              expectedCurrentClaimId: mutation.input.expectedCurrentClaimId,
            };
      const assertOpen = () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Person memory callback closed');
      };
      const value = await ownerMutation.dispatch(mutation, {
        userId: ownerUserId,
        catId: auth.catId,
        threadId: auth.threadId,
        invocationId: auth.invocationId,
        originTriggerMessageId: auth.originTriggerMessageId,
        a2aTriggerMessageId: auth.a2aTriggerMessageId,
        ownerAuthProvenance: auth.ownerAuthProvenance,
        memoryPeopleOwnerMutation: { scope, sourceMessageRef, at: Date.now() },
        assertCurrent: async () => {
          assertOpen();
          const current = await ownerMutation.registry.verify(auth.invocationId, auth.callbackToken);
          if (
            !current.ok ||
            current.record.userId !== ownerUserId ||
            current.record.catId !== auth.catId ||
            current.record.threadId !== auth.threadId ||
            (current.record.originTriggerMessageId ?? current.record.a2aTriggerMessageId) !== sourceMessageRef.messageId
          )
            throw new Error('Person memory callback changed');
          assertOpen();
        },
        assertWriteCurrent: assertOpen,
      });
      const schema = operation === 'people.event.amend' ? peopleEventAmendResultSchema : peopleClaimChangeResultSchema;
      const result = schema.safeParse(value);
      if (!result.success || !('outcome' in result.data))
        return reply.status(503).send({ error: 'Person memory unavailable' });
      if (!(await invalidate(result.data.outcome === 'applied' || result.data.outcome === 'replayed')))
        return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
      return result.data;
    });
  const recallService =
    deps.recallService ??
    new PersonMemoryRecallService(deps.store as PersonMemoryStore, requireWorkspacePersonResolver(deps));
  if (registerLegacyReads) {
    app.get('/api/callbacks/person-memory/proposals/:proposalId/status', async (request, reply) => {
      const principal = requireCallbackPrincipal(request, reply);
      if (!principal) return;
      const params = proposalStatusParamsSchema.safeParse(request.params);
      if (!params.success) return invalid(reply, params.error);
      const candidate = await deps.store.getCandidateForOwner(principal.userId, params.data.proposalId);
      if (!candidate) {
        reply.status(404);
        return { error: 'not_available' };
      }
      return projectPersonMemoryProposalStatus(candidate);
    });

    app.post('/api/callbacks/person-memory/recall', async (request, reply) => {
      const principal = requireCallbackPrincipal(request, reply);
      if (!principal) return;
      const body = recallSchema.safeParse(request.body);
      if (!body.success) return invalid(reply, body.error);
      const result = await observePersonMemoryStage(
        'recall',
        () => recallService.recallByAlias(principal.userId, body.data.alias),
        resultOutcome,
      );
      return finishMemoryDirectRead(
        request,
        reply,
        createLegacyMemoryDirectReadAcknowledgement(deps.readEvidenceDb),
        principal,
        body.data.readRequestId,
        result,
        result.status === 'resolved'
          ? [
              {
                family: 'person_entity',
                anchor: `person-memory:${result.card.personId}`,
                sourceRevision: personMemoryCardRevision(result.card),
                memoryRevision: result.personRevision,
              },
            ]
          : [],
      );
    });

    app.post('/api/callbacks/person-memory/drill', async (request, reply) => {
      const principal = requireCallbackPrincipal(request, reply);
      if (!principal) return;
      const body = drillSchema.safeParse(request.body);
      if (!body.success) return invalid(reply, body.error);
      const input: PersonMemoryDrillInput = {
        ownerUserId: principal.userId,
        turnId: memoryReadConsumerScope(principal),
        personId: body.data.personId,
        ...(body.data.readRequestId ? { readRequestId: body.data.readRequestId } : {}),
        item: body.data.item,
        timeWindow: body.data.timeWindow,
      };
      return deliverMemoryDirectRead(
        request,
        reply,
        createLegacyMemoryDirectReadAcknowledgement(deps.readEvidenceDb),
        principal,
        body.data.readRequestId,
        (record) =>
          observePersonMemoryStage(
            'drill',
            () =>
              recallService.drill(input, (result) =>
                record([
                  {
                    family: 'person_entity',
                    anchor: `person-memory:${input.personId}`,
                    sourceRevision: result.sourceRevision,
                    memoryRevision: result.personRevision,
                  },
                ]),
              ),
            resultOutcome,
          ),
      );
    });
  }

  app.post('/api/callbacks/person-memory/correct-claim', async (request, reply) => {
    const body = correctSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error);
    const source = exactSource(request, reply, body.data.sourceMessageId);
    if (!source) return;
    const invalidate = await preparePersonWriteOpportunityInvalidation({
      deps,
      ownerUserId: source.ownerUserId,
      personId: body.data.personId,
      reason: 'source_corrected',
      log: request.log,
    });
    if (forwardOwnerMutation)
      return forwardOwnerMutation(
        request,
        reply,
        { operation: 'people.claim.correct', input: body.data },
        source,
        invalidate,
      );
    const result = await observePersonMemoryStage(
      'correct',
      () =>
        deps.store.correctClaim({
          ownerUserId: source.ownerUserId,
          personId: body.data.personId,
          expectedCurrentClaimId: body.data.expectedCurrentClaimId,
          payload: body.data.payload,
          sourceMessageRef: source.sourceMessageRef,
          requestId: body.data.requestId,
          correctedAt: Date.now(),
        }),
      resultOutcome,
    );
    if (!(await invalidate(result.outcome === 'applied' || result.outcome === 'replayed'))) {
      return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
    }
    return result;
  });

  app.post('/api/callbacks/person-memory/retire-claim', async (request, reply) => {
    const body = retireSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error);
    const source = exactSource(request, reply, body.data.sourceMessageId);
    if (!source) return;
    const invalidate = await preparePersonWriteOpportunityInvalidation({
      deps,
      ownerUserId: source.ownerUserId,
      personId: body.data.personId,
      reason: 'source_forgotten',
      log: request.log,
    });
    if (forwardOwnerMutation)
      return forwardOwnerMutation(
        request,
        reply,
        { operation: 'people.claim.retire', input: body.data },
        source,
        invalidate,
      );
    const result = await observePersonMemoryStage(
      'retire',
      () =>
        deps.store.retireClaim({
          ownerUserId: source.ownerUserId,
          personId: body.data.personId,
          expectedCurrentClaimId: body.data.expectedCurrentClaimId,
          sourceMessageRef: source.sourceMessageRef,
          requestId: body.data.requestId,
          retiredAt: Date.now(),
        }),
      resultOutcome,
    );
    if (!(await invalidate(result.outcome === 'applied' || result.outcome === 'replayed'))) {
      return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
    }
    return result;
  });

  app.post('/api/callbacks/person-memory/amend-event', async (request, reply) => {
    const body = amendSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error);
    const source = exactSource(request, reply, body.data.sourceMessageId);
    if (!source) return;
    const invalidate = await preparePersonWriteOpportunityInvalidation({
      deps,
      ownerUserId: source.ownerUserId,
      personId: body.data.personId,
      reason: 'source_corrected',
      log: request.log,
    });
    if (forwardOwnerMutation)
      return forwardOwnerMutation(
        request,
        reply,
        { operation: 'people.event.amend', input: body.data },
        source,
        invalidate,
      );
    const result = await observePersonMemoryStage(
      'amend',
      () =>
        deps.store.amendInteractionEvent({
          ownerUserId: source.ownerUserId,
          personId: body.data.personId,
          expectedEventId: body.data.expectedEventId,
          payload: body.data.payload,
          sourceMessageRef: source.sourceMessageRef,
          requestId: body.data.requestId,
          amendedAt: Date.now(),
        }),
      resultOutcome,
    );
    if (!(await invalidate(result.outcome === 'applied' || result.outcome === 'replayed'))) {
      return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
    }
    return result;
  });

  app.post('/api/callbacks/person-memory/forget', async (request, reply) => {
    const auth = requireCallbackAuth(request, reply);
    if (!auth) return;
    const body = forgetSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error);
    const invalidate = await preparePersonWriteOpportunityInvalidation({
      deps,
      ownerUserId: auth.userId,
      personId: body.data.personId,
      reason: 'source_forgotten',
      log: request.log,
    });
    if (!(await invalidate(true))) {
      return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
    }
    const provider = deps.forgetProvider;
    if (provider) {
      const input = { kind: 'callback_person', ...body.data } as const;
      const assertOpen = () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Person forget callback closed');
      };
      const value = await provider.dispatch(
        { operation: 'people.forget', input },
        {
          catId: auth.catId,
          userId: auth.userId,
          threadId: auth.threadId,
          invocationId: auth.invocationId,
          ownerAuthProvenance: auth.ownerAuthProvenance,
          memoryPeoplePersonForget: { input, requestedAt: Date.now() },
          async assertCurrent() {
            assertOpen();
            const current = await provider.registry.verify(auth.invocationId, auth.callbackToken);
            if (
              !current.ok ||
              current.record.catId !== auth.catId ||
              current.record.userId !== auth.userId ||
              current.record.threadId !== auth.threadId
            )
              throw new Error('Person forget callback authorization changed');
            assertOpen();
          },
          assertWriteCurrent: assertOpen,
        },
      );
      const result = peoplePersonForgetResultSchema.safeParse(value);
      if (!result.success || !('receipt' in result.data))
        return reply.code(503).send({ error: 'person_forget_unavailable' });
      recallService.clearPerson(auth.userId, body.data.personId);
      return result.data.receipt;
    }
    const receipt = await observePersonMemoryStage('forget', () =>
      deps.store.hardForget({
        ownerUserId: auth.userId,
        personId: body.data.personId,
        requestId: body.data.requestId,
        requestedAt: Date.now(),
      }),
    );
    recallService.clearPerson(auth.userId, body.data.personId);
    return receipt;
  });

  app.post('/api/callbacks/person-memory/forget-proposal', async (request, reply) => {
    const auth = requireCallbackAuth(request, reply);
    if (!auth) return;
    const body = forgetProposalSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error);
    const invalidate = await prepareCandidateWriteOpportunityInvalidation({
      deps,
      ownerUserId: auth.userId,
      candidateId: body.data.proposalId,
      reason: 'source_forgotten',
      log: request.log,
    });
    if (!(await invalidate(true))) {
      return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
    }
    const provider = deps.forgetProvider;
    if (provider) {
      const input = { kind: 'callback_proposal', ...body.data } as const;
      const assertOpen = () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Proposal forget callback closed');
      };
      const value = await provider.dispatch(
        { operation: 'people.forget', input },
        {
          catId: auth.catId,
          userId: auth.userId,
          threadId: auth.threadId,
          invocationId: auth.invocationId,
          ownerAuthProvenance: auth.ownerAuthProvenance,
          memoryPeopleProposalForget: { input, requestedAt: Date.now() },
          async assertCurrent() {
            assertOpen();
            const current = await provider.registry.verify(auth.invocationId, auth.callbackToken);
            if (
              !current.ok ||
              current.record.catId !== auth.catId ||
              current.record.userId !== auth.userId ||
              current.record.threadId !== auth.threadId
            )
              throw new Error('Proposal forget callback authorization changed');
            assertOpen();
          },
          assertWriteCurrent: assertOpen,
        },
      );
      const result = peopleProposalForgetWriteResultSchema.safeParse(value);
      if (!result.success) return reply.code(503).send({ error: 'proposal_forget_unavailable' });
      if (result.data.outcome === 'person_bound')
        return reply.code(409).send({ error: 'person_bound_use_forget_person' });
      if ('receipt' in result.data) return { result: result.data.receipt };
      return reply.code(409).send({ error: 'proposal_forget_conflict' });
    }
    const result = await observePersonMemoryStage(
      'forget',
      () =>
        deps.store.hardForgetProposal({
          ownerUserId: auth.userId,
          proposalId: body.data.proposalId,
          requestId: body.data.requestId,
          requestedAt: Date.now(),
        }),
      resultOutcome,
    );
    if (result.outcome === 'person_bound') {
      return reply.status(409).send({ error: 'person_bound_use_forget_person' });
    }
    if (result.outcome === 'conflict') {
      return reply.status(409).send({ error: 'proposal_forget_conflict' });
    }
    if ('receipt' in result) return { result: result.receipt };
    return reply.status(409).send({ error: 'proposal_forget_conflict' });
  });

  app.post('/api/callbacks/person-memory/redact', async (request, reply) => {
    const auth = requireCallbackAuth(request, reply);
    if (!auth) return;
    const body = redactSchema.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error);
    const invalidate = await preparePersonWriteOpportunityInvalidation({
      deps,
      ownerUserId: auth.userId,
      personId: body.data.personId,
      reason: 'source_forgotten',
      log: request.log,
    });
    if (deps.redaction) {
      const input = peopleRedactInputSchema.safeParse(body.data);
      if (!input.success) return invalid(reply, input.error);
      const scope = { operation: 'people.redact', input: input.data } as const;
      const now = Date.now();
      const assertOpen = () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Person redaction callback closed');
      };
      const current = deps.redaction;
      const value = await current.dispatch(scope, {
        catId: auth.catId,
        userId: auth.userId,
        threadId: auth.threadId,
        invocationId: auth.invocationId,
        memoryPeopleRedaction: { scope, at: now },
        assertCurrent: async () => {
          assertOpen();
          const found = await current.registry.verify(auth.invocationId, auth.callbackToken);
          if (
            !found.ok ||
            found.record.userId !== auth.userId ||
            found.record.catId !== auth.catId ||
            found.record.threadId !== auth.threadId
          )
            throw new Error('Person redaction callback changed');
          assertOpen();
        },
        assertWriteCurrent: assertOpen,
      });
      const parsed = peopleRedactResultSchema.safeParse(value);
      if (!parsed.success || !('outcome' in parsed.data))
        return reply.status(503).send({ error: 'Person memory unavailable' });
      if (!(await invalidate(parsed.data.outcome === 'applied' || parsed.data.outcome === 'replayed')))
        return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
      return parsed.data;
    }
    const result = await observePersonMemoryStage(
      'redact',
      () =>
        deps.store.redactItem({
          ownerUserId: auth.userId,
          personId: body.data.personId,
          item: body.data.item,
          requestId: body.data.requestId,
          redactedAt: Date.now(),
        }),
      resultOutcome,
    );
    if (!(await invalidate(result.outcome === 'applied' || result.outcome === 'replayed'))) {
      return reply.status(503).send({ error: 'write_opportunity_invalidation_pending' });
    }
    return result;
  });
}
