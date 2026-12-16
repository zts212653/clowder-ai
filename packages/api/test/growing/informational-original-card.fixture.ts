import {
  APPROVAL_PRODUCER_IDS,
  type ApprovalPublication,
  type CatId,
  type EntityProposal,
  type IgnoredItemEntry,
  type RichCardBlock,
  type TasteProposal,
} from '@cat-cafe/shared';
import Fastify from 'fastify';
import { ApprovalIngress } from '../../src/domains/approval-hub/ApprovalIngress.js';
import {
  ApprovalProducerRegistry,
  type ApprovalProducerRuntimeBindings,
  bindLegacyApprovalProducer,
} from '../../src/domains/approval-hub/ApprovalProducerRegistry.js';
import { F193ApprovalAdapter } from '../../src/domains/approval-hub/adapters/F193ApprovalAdapter.js';
import { createMemoryApprovalAdapter } from '../../../../../integrations/test/api/domains/approval-hub/adapters/memory-approval-adapter.mjs';
import { InMemoryDispatchProposalStore } from '../../src/domains/approval-hub/stores/ports/IDispatchProposalStore.js';
import { MessageStore, type StoredMessage } from '../../src/domains/cats/services/stores/ports/MessageStore.js';
import { readCompanionDecisionProjection } from '../../src/routes/companion-decision-read-service.js';
import { buildDispatchProposalCardBlock } from '../../src/routes/dispatch-proposal-card-block.js';
import { buildEntityProposalCardBlock } from '../../src/routes/entity-proposal-card-block.js';
import { buildTasteProposalCardBlock } from '../../src/routes/taste-proposal-card-block.js';

export type InformationProducer = 'F193' | 'F221' | 'F260';
export const infoOwner = 'owner';
const catId = 'codex-sol' as CatId;
const threadId = 'info-thread';

/** Real publication and owner projection around the Memory approval read boundary. */
export async function informationalOriginalFixture(
  feature: InformationProducer,
  correction = false,
  options: {
    tasteInput?: Partial<Pick<TasteProposal, 'scene' | 'quote' | 'resolvedQuotes'>>;
    tasteCard?: (proposal: TasteProposal) => RichCardBlock;
  } = {},
) {
  const messages = new MessageStore();
  const origin = await messages.append({
    userId: infoOwner,
    from: { kind: 'user', userId: infoOwner },
    threadId,
    content: 'Please consider this',
    mentions: [],
    timestamp: Date.now(),
  });
  const originRef = { kind: 'message' as const, threadId, messageId: origin.id };
  const dispatch = new InMemoryDispatchProposalStore();
  const createdAt = Date.now();
  let memoryStatus: 'pending' | 'approving' | 'rejected' = 'pending';
  let publication: ApprovalPublication = { state: 'staged', stagedAt: createdAt };
  const memoryPublication = {
    getPublication: () => publication,
    commitEnvelope: (_id: string, envelope: import('@cat-cafe/shared').ApprovalEnvelope) => {
      publication = { state: 'anchored', envelope };
    },
    abortStaged: () => {
      throw new Error('Publication fixture lost its card');
    },
  };
  const dispatchProposal = (
    await dispatch.create({
      proposalId: 'dispatch-one',
      sourceInvocationId: 'invocation-one',
      sourceThreadId: threadId,
      targetThreadId: 'target-thread',
      senderCatId: catId,
      ownerUserId: infoOwner,
      content: 'Implement the accepted task and return its result',
      targetCats: ['kimi'],
      createdAt: Date.now(),
      approvalOriginRef: originRef,
      proposedAction: {
        actionFamily: 'implement',
        successorSlot: 'implementer',
        mode: 'single',
        subjectRef: 'subject:task:original',
        terminalPredicate: { kind: 'task_done' },
      },
    })
  ).proposal;
  const tasteProposal: TasteProposal = {
    id: 'taste-one',
    createdAt,
    status: 'pending',
    userId: infoOwner,
    catId,
    threadId,
    sourceMessageId: origin.id,
    approvalOriginRef: originRef,
    scene: 'The source context',
    quote: 'Show me the real result',
    takeaway: 'Prefer verifiable outcomes',
    tags: ['outcome', 'clarity'],
    dimension: 'cognitive-honesty',
    privacy: 'public',
    ...(correction
      ? {
          correctionTarget: {
            sourceAnchor: 'taste-vignette:docs/taste/vignettes/original.md',
            expectedRevision: `sha256:${'a'.repeat(64)}`,
            reason: 'outdated' as const,
            suggestedPatch: {
              scene: 'A corrected scene',
              quotes: options.tasteInput?.resolvedQuotes ?? ['A corrected quotation'],
            },
          },
        }
      : {}),
    ...options.tasteInput,
  };
  const entityProposal: EntityProposal = {
    createdAt,
    status: 'pending',
    proposalId: 'entity-one',
    entityId: 'concept:outcome',
    entityType: 'concept',
    canonicalName: 'Verifiable outcome',
    aliases: ['Observable result'],
    stance: 'endorsed',
    visibilityScope: 'workspace',
    provenance: [{ source: 'thread', anchor: threadId }],
    rationale: 'Use this name for the shared concept',
    sourceThreadId: threadId,
    sourceCatId: catId,
    ownerUserId: infoOwner,
    approvalOriginRef: originRef,
  };
  const selected =
    feature === 'F193'
      ? {
          proposalId: dispatchProposal.proposalId,
          createdAt: dispatchProposal.createdAt,
          block: buildDispatchProposalCardBlock(dispatchProposal),
          store: dispatch,
        }
      : feature === 'F221'
        ? {
            proposalId: tasteProposal.id,
            createdAt: tasteProposal.createdAt,
            block: (options.tasteCard ?? buildTasteProposalCardBlock)(tasteProposal),
            store: memoryPublication,
          }
        : {
            proposalId: entityProposal.proposalId,
            createdAt: entityProposal.createdAt,
            block: buildEntityProposalCardBlock(entityProposal),
            store: memoryPublication,
          };
  const ingress = new ApprovalIngress({
    messageStore: messages,
    socketManager: { broadcastToRoom() {}, emitToUser() {} },
  });
  const envelope = await ingress.publish(
    {
      producerId: feature,
      canonicalProposalId: selected.proposalId,
      ownerUserId: infoOwner,
      requesterCatId: catId,
      originRef,
      cardThreadId: threadId,
      cardContent: 'Original domain proposal',
      cardBlock: selected.block,
      createdAt: selected.createdAt,
    },
    selected.store,
  );
  const adapter =
    feature === 'F193'
      ? new F193ApprovalAdapter(dispatch)
      : createMemoryApprovalAdapter(feature, {
          isReady: () => true,
          async attempt(command, caller) {
            await caller.assertCurrent();
            if (command.operation !== 'approvals.read') throw new Error('Wrong unknown operation');
            const detail =
              feature === 'F221'
                ? {
                    scene: tasteProposal.scene,
                    quote: tasteProposal.quote,
                    ...(tasteProposal.resolvedQuotes ? { quotes: tasteProposal.resolvedQuotes } : {}),
                    decisionDigest: 'd'.repeat(64),
                    takeaway: tasteProposal.takeaway,
                    dimension: tasteProposal.dimension,
                    tags: tasteProposal.tags,
                    privacy: tasteProposal.privacy,
                    ...(tasteProposal.correctionTarget
                      ? {
                          correction: {
                            expectedRevision: tasteProposal.correctionTarget.expectedRevision,
                            reason: tasteProposal.correctionTarget.reason,
                            suggestedPatch: tasteProposal.correctionTarget.suggestedPatch,
                          },
                        }
                      : {}),
                  }
                : entityProposal;
            const records =
              caller.userId === infoOwner && memoryStatus !== 'rejected'
                ? [
                    {
                      proposalId: selected.proposalId,
                      sourceFeatureId: feature,
                      requesterCatId: catId,
                      ownerUserId: infoOwner,
                      status: memoryStatus,
                      summary: 'Original domain proposal',
                      detail,
                      navigation: { state: 'anchored', originRef, approvalCardRef: envelope.approvalCardRef },
                      inlineApprovable: true,
                      decisionMode: memoryStatus === 'approving' ? 'resume-only' : 'approve-reject',
                      createdAt,
                    },
                  ]
                : [];
            return { status: 'returned', value: { records } };
          },
        });
  const bindings = Object.fromEntries(
    APPROVAL_PRODUCER_IDS.map((id) => [
      id,
      bindLegacyApprovalProducer(
        id === feature ? adapter : { featureId: id, listPending: () => [], listSettled: () => [] },
      ),
    ]),
  ) as ApprovalProducerRuntimeBindings;
  const registry = new ApprovalProducerRegistry(bindings);
  const app = Fastify();
  app.get('/api/approval-hub/pending', async (request) => ({
    items: await registry.listPending(String(request.headers['x-cat-cafe-user'])),
    coverage: { state: 'complete' },
  }));
  app.get('/api/entrusted-work/needs-me', async () => ({ ownerReads: [], coverage: { state: 'complete' } }));
  const stored = await messages.getById(envelope.approvalCardRef.messageId);
  if (!stored) throw new Error('Ingress failed to publish its card');
  return {
    block: stored.extra?.rich?.blocks[0] as RichCardBlock,
    stored,
    envelope,
    dispatch,
    memoryStatus: () => memoryStatus,
    setMemoryStatus: (status: 'approving' | 'rejected') => {
      memoryStatus = status;
    },
    registry,
    project: (mutate?: (message: StoredMessage) => StoredMessage | null, entries: IgnoredItemEntry[] = []) =>
      readCompanionDecisionProjection(
        app,
        infoOwner,
        { offset: 0, limit: 20 },
        undefined,
        undefined,
        undefined,
        { mode: 'visible', read: () => ({ ownerUserId: infoOwner, revision: 1, entries }) },
        {
          getById: async (id) => {
            const message = await messages.getById(id);
            return message && mutate ? mutate(structuredClone(message)) : message;
          },
        },
        emptyCollectiveSource,
      ),
    close: () => app.close(),
  };
}

/** This disposable fixture has no installed Collective requests; absence is explicit, not a failed read. */
export async function emptyCollectiveSource() {
  return {
    status: 200,
    body: {
      data: {
        items: [],
        reasons: [],
        state: {
          coverage: 'pending_f290_collective_accountability_requests',
          startedAt: Date.now(),
          observedAt: Date.now(),
          status: 'available',
          exhaustiveness: 'complete',
        },
      },
    },
  };
}
