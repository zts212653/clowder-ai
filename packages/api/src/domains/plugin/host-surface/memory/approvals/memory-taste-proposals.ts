import type { TasteProposal } from '@cat-cafe/shared';
import {
  type MemoryTasteProposalPort,
  tasteProposalJournalSchema,
  tasteProposalReadSchema,
  tasteProposalRecordSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import { tasteContentSnapshot } from '../../../../taste/services/taste-decision-snapshot.js';
import { readTasteProposalOrigin } from '../../../../taste/services/taste-proposal-source.js';
import type { ITasteProposalStore } from '../../../../taste/stores/ports/TasteProposalStore.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function projectTasteProposalRecord(proposal: TasteProposal) {
  const {
    id,
    userId,
    catId,
    threadId,
    scene,
    quote,
    resolvedQuotes,
    takeaway,
    tags,
    dimension,
    privacy,
    createdAt,
    status,
    correctionTarget,
    approvedBy,
    decisionDigest,
    legacyPublicationRecovery,
    vignetteSlug,
    vignettePath,
  } = proposal;
  return tasteProposalRecordSchema.parse({
    id,
    userId,
    catId,
    threadId,
    scene,
    quote,
    resolvedQuotes,
    takeaway,
    tags,
    dimension,
    privacy,
    createdAt,
    status,
    publicationState: proposal.publication?.state,
    correctionTarget,
    approvedBy,
    decisionDigest,
    legacyPublicationRecovery: legacyPublicationRecovery === true ? true : undefined,
    vignetteSlug,
    vignettePath,
  });
}

export function createMemoryTasteProposalPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: ITasteProposalStore;
  messageStore?: Pick<IMessageStore, 'getById'>;
}): MemoryTasteProposalPort {
  const { store } = options;
  async function admit(proposalId: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryTasteProposal;
    if (caller?.catId !== 'user' || grant?.proposalId !== proposalId)
      throw new Error('memory_taste_proposal_access_denied');
    await caller.assertCurrent();
    options.assertActivation();
    return { caller, grant };
  }

  return {
    async readTasteProposal(input) {
      const { proposalId } = tasteProposalReadSchema.parse(input);
      const { caller } = await admit(proposalId);
      const proposal = await store.get(proposalId);
      await caller.assertCurrent();
      options.assertActivation();
      if (!proposal) return { status: 'missing' };
      if (proposal.userId !== caller.userId) return { status: 'foreign' };
      return {
        status: 'owned',
        proposal: projectTasteProposalRecord(proposal),
        snapshotFields: tasteContentSnapshot(proposal)?.fields,
      };
    },
    async tasteOriginCurrent(input) {
      const { proposalId } = tasteProposalReadSchema.parse(input);
      const { caller } = await admit(proposalId);
      const proposal = await store.get(proposalId);
      if (!proposal || proposal.userId !== caller.userId) return false;
      const origin = await readTasteProposalOrigin(proposal, options.messageStore);
      await caller.assertCurrent();
      options.assertActivation();
      return origin !== null;
    },
    async changeTasteProposal(input) {
      const request = tasteProposalJournalSchema.parse(input);
      const { proposalId } = request;
      const { caller, grant } = await admit(proposalId);
      if (
        request.decidedAt !== grant.decidedAt ||
        grant.action !== (request.action === 'reject' ? 'reject' : 'approve') ||
        (request.action === 'reject' && request.rejectionReason !== grant.rejectionReason)
      )
        return null;
      if (
        grant.decisionDigest &&
        (request.action === 'claim' || request.action === 'record_proof') &&
        request.expected?.digest !== grant.decisionDigest
      )
        return null;
      const proposal = await store.get(proposalId);
      if (!proposal || proposal.userId !== caller.userId) return null;
      await caller.assertCurrent();
      caller.assertWriteCurrent?.();
      options.assertActivation();

      let updated: TasteProposal | null;
      switch (request.action) {
        case 'claim':
          updated = grant.decisionFence
            ? request.expected && store.claimForApprovalFenced
              ? await store.claimForApprovalFenced(proposalId, caller.userId, request.expected, grant.decisionFence)
              : null
            : await store.claimForApproval(proposalId, caller.userId, request.expected);
          break;
        case 'record_proof':
          updated = await store.recordApprovalProof(proposalId, caller.userId, request.expected);
          break;
        case 'rollback':
          updated =
            proposal.status === 'approving' &&
            proposal.approvedBy === caller.userId &&
            (await store.rollbackClaim(proposalId))
              ? await store.get(proposalId)
              : null;
          break;
        case 'checkpoint':
          updated =
            proposal.status === 'approving' && proposal.approvedBy === caller.userId
              ? await store.recordWriteCheckpoint(proposalId, {
                  vignetteSlug: request.vignetteSlug,
                  vignettePath: request.vignettePath,
                })
              : null;
          break;
        case 'finalize':
          updated =
            proposal.status === 'approving' && proposal.approvedBy === caller.userId
              ? await store.finalizeApproval(proposalId, caller.userId, request.vignetteSlug, request.vignettePath)
              : null;
          break;
        case 'reject': {
          const snapshot = grant.decisionFence ? tasteContentSnapshot(proposal) : null;
          updated = grant.decisionFence
            ? snapshot && store.markRejectedFenced
              ? await store.markRejectedFenced(
                  proposalId,
                  request.rejectionReason,
                  caller.userId,
                  snapshot,
                  grant.decisionFence,
                )
              : null
            : await store.markRejected(proposalId, request.rejectionReason, caller.userId);
          break;
        }
      }
      return updated ? projectTasteProposalRecord(updated) : null;
    },
  };
}
