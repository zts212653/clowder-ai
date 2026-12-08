import { isDeepStrictEqual } from 'node:util';
import {
  type ApprovalEnvelope,
  createCatId,
  type DeferredPersonMemoryReceipt,
  type WriteOpportunityLineageV1,
} from '@cat-cafe/shared';
import {
  type MemoryPeopleLegacyWritePort,
  type MemoryPeoplePublicationPort,
  type PeopleApprovalEnvelope,
  peopleApprovalEnvelopeSchema,
  peopleBindDeferredReceiptSchema,
  peopleFinishApprovalWitnessSchema,
  peoplePrepareApprovalWitnessSchema,
  peoplePublicationMutationResultSchema,
  peoplePublicationMutationSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { getCoCreatorDisplay } from '../../../../../config/co-creator-display.js';
import type { ApprovalIngress } from '../../../../approval-hub/ApprovalIngress.js';
import type { DeferredPersonMemoryReceiptStore } from '../../../../memory/DeferredPersonMemoryReceiptStore.js';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import type { StoredPersonMemoryCandidate } from '../../../../memory/people/PersonMemoryStore.js';
import { personMemoryProposalLineageMarker } from '../../../../memory/people/person-memory-delta-lineage.js';
import { PERSON_MEMORY_DISPOSITION_PREFLIGHT_LUA } from '../../../../memory/people/person-memory-disposition-lua-preflight.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { ABORT_STAGED_CANDIDATE_LUA, STAGE_CANDIDATE_LUA } from '../../../../memory/people/person-memory-lua.js';
import { parseStoredCandidate } from '../../../../memory/people/person-memory-records.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { planMemoryPeopleAnchor } from './memory-people-anchor.js';
import { planDeferredPeoplePublication } from './memory-people-deferred-publication.js';
import { createMemoryPeopleDispositionPort } from './memory-people-disposition.js';

function preflightPublication(script: string, personFlag: 4 | 6) {
  const flag = String(personFlag);
  return (
    PERSON_MEMORY_DISPOSITION_PREFLIGHT_LUA +
    [
      "if not allowed_type(KEYS[1], 'string') or not allowed_type(KEYS[2], 'string') then return 'CONFLICT' end",
      'if ARGV[' + flag + "] == '1' and (not allowed_type(KEYS[5], 'set') or not allowed_type(KEYS[6], 'set')) then",
      "  return 'CONFLICT'",
      'end',
    ].join('\n') +
    '\n' +
    script
  );
}

const stageCandidate = preflightPublication(STAGE_CANDIDATE_LUA, 6);
const abortCandidate = preflightPublication(ABORT_STAGED_CANDIDATE_LUA, 4);

function hostEnvelope(envelope: PeopleApprovalEnvelope): ApprovalEnvelope {
  return { ...envelope, requesterCatId: createCatId(envelope.requesterCatId) };
}

export function createMemoryPeoplePublicationPorts(options: {
  pluginInstanceId: string;
  redis: Pick<Redis, 'get' | 'eval' | 'sismember' | 'options'>;
  ingress: Pick<ApprovalIngress, 'prepareApprovalWitness' | 'verifyPreparedWitness' | 'notifyAnchoredWitness'>;
  deferredReceipts?: Pick<DeferredPersonMemoryReceiptStore, 'bindProcessorInvocation'>;
  allowsLineage?(caller: PluginCallContext, lineage?: WriteOpportunityLineageV1): boolean;
  allowsDeferredProposal?(caller: PluginCallContext, receipt: DeferredPersonMemoryReceipt): boolean;
  assertActivation(): void;
}): {
  publication: MemoryPeoplePublicationPort;
  changePublication: NonNullable<MemoryPeopleLegacyWritePort['changePublication']>;
} {
  const { redis, ingress, deferredReceipts } = options;
  const witnessScope = new WeakMap<PluginCallContext, string>();
  const deferredScope = new WeakMap<PluginCallContext, DeferredPersonMemoryReceipt>();
  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const messageId = caller?.originTriggerMessageId ?? caller?.a2aTriggerMessageId;
    if (!caller?.memoryPeopleProposal || caller.catId === 'user' || !messageId)
      throw new Error('memory_people_proposal_access_denied');
    await caller.assertCurrent();
    options.assertActivation();
    const receipt = deferredScope.get(caller);
    const processingRef = { kind: 'message' as const, threadId: caller.threadId, messageId };
    return { caller, receipt, processingRef, originRef: receipt?.originMessageRef ?? processingRef };
  }
  function matchesCandidate(
    candidate: StoredPersonMemoryCandidate | null,
    proposalId: string,
    scope: Awaited<ReturnType<typeof authorize>>,
  ): candidate is StoredPersonMemoryCandidate {
    return Boolean(
      candidate &&
        candidate.candidateId === proposalId &&
        candidate.ownerUserId === scope.caller.userId &&
        candidate.requesterCatId === scope.caller.catId &&
        (options.allowsLineage?.(scope.caller, candidate.writeOpportunityLineage) ??
          !candidate.writeOpportunityLineage) &&
        candidate.deferredReceiptId === scope.receipt?.receiptId &&
        candidate.sourceMessageRef.threadId === scope.originRef.threadId &&
        candidate.sourceMessageRef.messageId === scope.originRef.messageId,
    );
  }

  const disposition = createMemoryPeopleDispositionPort({
    ...options,
    async authorize() {
      const { caller } = await authorize();
      const proposalId = witnessScope.get(caller);
      if (!proposalId) throw new Error('Approval witness scope unavailable');
      return { caller, proposalId };
    },
  });
  return {
    publication: {
      ...(deferredReceipts
        ? {
            async bindDeferredReceipt(
              input: Parameters<NonNullable<MemoryPeoplePublicationPort['bindDeferredReceipt']>>[0],
            ) {
              const { receiptId, claimId } = peopleBindDeferredReceiptSchema.parse(input);
              const { caller, receipt, processingRef } = await authorize();
              if (receipt) return receipt.receiptId === receiptId && receipt.claimId === claimId ? receipt : null;
              caller.assertWriteCurrent?.();
              const result = await deferredReceipts.bindProcessorInvocation({
                ownerUserId: caller.userId,
                receiptId,
                claimId,
                processorCatId: createCatId(caller.catId),
                processingThreadId: processingRef.threadId,
                processingMessageId: processingRef.messageId,
                processorInvocationId: caller.invocationId,
                now: Date.now(),
              });
              if (!('receipt' in result) || !result.receipt.originMessageRef) return null;
              if (
                !(options.allowsDeferredProposal?.(caller, result.receipt) ?? !result.receipt.writeOpportunityLineage)
              )
                return null;
              await caller.assertCurrent();
              options.assertActivation();
              deferredScope.set(caller, result.receipt);
              return result.receipt;
            },
          }
        : {}),
      checkDispositionCandidate: disposition.checkDispositionCandidate,
      readDispositionBinding: disposition.readDispositionBinding,
      readDispositionLocator: disposition.readDispositionLocator,
      async ownerDisplayName() {
        await authorize();
        return getCoCreatorDisplay().name;
      },
      async prepareApprovalWitness(input) {
        const { proposalId, originRef, cardContent, cardBlock, createdAt } =
          peoplePrepareApprovalWitnessSchema.parse(input);
        const scope = await authorize();
        const { caller } = scope;
        const stored = parseStoredCandidate(await redis.get(PersonMemoryKeys.candidate(caller.userId, proposalId)));
        if (
          !matchesCandidate(stored, proposalId, scope) ||
          !isDeepStrictEqual(originRef, scope.originRef) ||
          stored.createdAt !== createdAt ||
          cardBlock.meta.candidateId !== proposalId
        ) {
          return { status: 'rejected_before_card', error: 'Approval draft identity changed' };
        }
        witnessScope.set(caller, proposalId);
        if (stored.publication.state === 'anchored')
          return { status: 'prepared', envelope: peopleApprovalEnvelopeSchema.parse(stored.publication.envelope) };
        if (stored.state !== 'staged' || stored.publication.state !== 'staged')
          return { status: 'rejected_before_card', error: 'Approval proposal is not staged' };
        await caller.assertCurrent();
        options.assertActivation();
        let rejected: string | undefined;
        try {
          const { envelope } = await ingress.prepareApprovalWitness(
            {
              producerId: 'F276',
              canonicalProposalId: proposalId,
              ownerUserId: caller.userId,
              requesterCatId: createCatId(caller.catId),
              originRef: scope.originRef,
              cardThreadId: caller.threadId,
              cardContent,
              cardBlock,
              createdAt,
            },
            (reason) => {
              rejected = reason;
            },
          );
          return { status: 'prepared', envelope: peopleApprovalEnvelopeSchema.parse(envelope) };
        } catch (error) {
          if (rejected !== undefined) return { status: 'rejected_before_card', error: rejected };
          throw error;
        }
      },
      async finishApprovalWitness(input) {
        const { envelope } = peopleFinishApprovalWitnessSchema.parse(input);
        const scope = await authorize();
        const stored = parseStoredCandidate(
          await redis.get(PersonMemoryKeys.candidate(scope.caller.userId, envelope.canonicalProposalId)),
        );
        if (
          !matchesCandidate(stored, envelope.canonicalProposalId, scope) ||
          stored.publication.state !== 'anchored' ||
          !isDeepStrictEqual(stored.publication.envelope, envelope)
        )
          throw new Error('Approval witness is not anchored');
        await scope.caller.assertCurrent();
        options.assertActivation();
        await ingress.notifyAnchoredWitness(hostEnvelope(envelope));
      },
    },
    async changePublication(input) {
      const request = peoplePublicationMutationSchema.parse(input);
      const scope = await authorize();
      const { caller, originRef } = scope;
      const owner = caller.userId;
      const proposalId = request.proposalId;
      const raw = request.kind === 'stage' ? request.candidateRaw : request.expectedCandidateRaw;
      const candidate = parseStoredCandidate(raw);
      if (!matchesCandidate(candidate, proposalId, scope)) return 'NOT_AVAILABLE';
      if (candidate.state !== 'staged' || candidate.publication.state !== 'staged') return 'CONFLICT';

      const key = PersonMemoryKeys.candidate(owner, proposalId);
      const locator = PersonMemoryKeys.candidateOwner(proposalId);
      const fingerprint = candidate.deferredReceiptId ? undefined : candidate.deltaFingerprint;
      const lineage = fingerprint ? DeferredPersonMemoryReceiptKeys.dedupe(owner, fingerprint) : key;
      const marker = personMemoryProposalLineageMarker(proposalId);
      const hasLineage = fingerprint ? '1' : '0';
      if (request.kind === 'renew_deferred') {
        const plan = scope.receipt && planDeferredPeoplePublication({ request, candidate, receipt: scope.receipt });
        if (!plan) return 'CONFLICT';
        await caller.assertCurrent();
        caller.assertWriteCurrent?.();
        options.assertActivation();
        return peoplePublicationMutationResultSchema.parse(
          await redis.eval(plan.script, plan.keys.length, ...plan.keys, ...plan.args),
        );
      }
      let result: unknown;
      if (request.kind === 'anchor') {
        const { envelope } = request;
        const anchored = parseStoredCandidate(request.anchoredCandidateRaw);
        if (
          !matchesCandidate(anchored, proposalId, scope) ||
          anchored.state !== 'pending_approval' ||
          anchored.publication.state !== 'anchored' ||
          !isDeepStrictEqual(anchored.publication.envelope, envelope) ||
          typeof anchored.presentedAt !== 'number' ||
          !Number.isSafeInteger(anchored.presentedAt) ||
          anchored.presentedAt < 0 ||
          envelope.canonicalProposalId !== proposalId ||
          envelope.ownerUserId !== owner ||
          envelope.requesterCatId !== caller.catId ||
          !isDeepStrictEqual(envelope.originRef, originRef) ||
          envelope.approvalCardRef.threadId !== caller.threadId ||
          envelope.createdAt !== candidate.createdAt
        )
          return 'CONFLICT';
        if (!(await ingress.verifyPreparedWitness(hostEnvelope(envelope)))) return 'CONFLICT';
        const plan = scope.receipt
          ? planDeferredPeoplePublication({
              request,
              candidate,
              receipt: scope.receipt,
              presentedAt: anchored.presentedAt,
            })
          : planMemoryPeopleAnchor({
              candidate,
              anchored,
              presentedAt: anchored.presentedAt,
              raw,
              anchoredRaw: request.anchoredCandidateRaw,
              mutation: request.mutation,
            });
        if (!plan || witnessScope.get(caller) !== proposalId) return 'CONFLICT';
        await caller.assertCurrent();
        caller.assertWriteCurrent?.();
        options.assertActivation();
        result = await redis.eval(plan.script, plan.keys.length, ...plan.keys, ...plan.args);
        if (
          result === 'BINDING_CONFLICT' ||
          result === 'CLOSURE_CONFLICT' ||
          result === 'SNAPSHOT_CONFLICT' ||
          result === 'TYPE_CONFLICT' ||
          result === 'INVALID_ARGUMENTS'
        )
          return 'CONFLICT';
      } else {
        await caller.assertCurrent();
        caller.assertWriteCurrent?.();
        options.assertActivation();
        const personId = candidate.targetPersonId;
        const hasPerson = personId ? '1' : '0';
        const keys = [
          key,
          locator,
          lineage,
          personId ? PersonMemoryKeys.forgetFence(owner, personId) : key,
          personId ? PersonMemoryKeys.targetCandidates(owner, personId) : key,
          personId ? PersonMemoryKeys.personArtifacts(owner, personId) : key,
        ];
        result =
          request.kind === 'stage'
            ? await redis.eval(
                stageCandidate,
                keys.length,
                ...keys,
                raw,
                proposalId,
                owner,
                marker,
                hasLineage,
                hasPerson,
              )
            : await redis.eval(
                abortCandidate,
                keys.length,
                ...keys,
                proposalId,
                marker,
                hasLineage,
                hasPerson,
                raw,
                owner,
              );
        if (request.kind === 'abort')
          return result === 'NOT_AVAILABLE' ? result : result === 1 ? 'ABORTED' : 'CONFLICT';
      }
      return peoplePublicationMutationResultSchema.parse(result);
    },
  };
}
