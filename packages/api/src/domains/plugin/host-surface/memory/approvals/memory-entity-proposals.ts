import type { EntityProposal } from '@cat-cafe/shared';
import {
  entityProposalJournalSchema,
  entityProposalReadRequestSchema,
  entityProposalRecordSchema,
  type MemoryEntityProposalPort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { requireAnchoredPublication } from '../../../../approval-hub/requireAnchoredPublication.js';
import type {
  EntityProposalApprovalAttempt,
  IEntityProposalStore,
} from '../../../../approval-hub/stores/ports/IEntityProposalStore.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function projectEntityProposalRecord(proposal: EntityProposal, approvalAttempt?: EntityProposalApprovalAttempt) {
  const {
    proposalId,
    status,
    entityId,
    entityType,
    canonicalName,
    aliases,
    stance,
    visibilityScope,
    provenance,
    rationale,
    ownerUserId,
    sourceThreadId,
  } = proposal;
  return entityProposalRecordSchema.parse({
    proposalId,
    status,
    entityId,
    entityType,
    canonicalName,
    aliases,
    stance,
    visibilityScope,
    provenance,
    rationale,
    ownerUserId,
    sourceThreadId,
    publicationState: proposal.publication?.state,
    approvalAttempt,
  });
}

export function createMemoryEntityProposalPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: IEntityProposalStore;
  readEffect(entityId: string, proposalId: string, ownerUserId: string): Promise<string | null>;
  notify(ownerUserId: string, proposal: EntityProposal): void;
}): MemoryEntityProposalPort {
  const { store } = options;
  async function authorize(proposalId: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memoryEntityProposal;
    if (caller?.catId !== 'user' || scope?.proposalId !== proposalId)
      throw new Error('memory_entity_proposal_access_denied');
    await caller.assertCurrent();
    options.assertActivation();
    return { caller, scope };
  }
  return {
    async readEntityProposal(input) {
      const { proposalId } = entityProposalReadRequestSchema.parse(input);
      const { caller } = await authorize(proposalId);
      const proposal = await store.get(proposalId);
      if (!proposal) return { status: 'missing' };
      if (proposal.ownerUserId !== caller.userId) return { status: 'foreign' };
      const attempt = proposal.status === 'approved' ? await store.getApprovalAttempt(proposalId) : null;
      await caller.assertCurrent();
      options.assertActivation();
      return { status: 'owned', proposal: projectEntityProposalRecord(proposal, attempt ?? undefined) };
    },
    async changeEntityProposal(input) {
      const request = entityProposalJournalSchema.parse(input);
      const { proposalId } = request;
      const { caller, scope } = await authorize(proposalId);
      const proposal = await store.get(proposalId);
      if (!proposal || proposal.ownerUserId !== caller.userId) return null;
      await requireAnchoredPublication(store, proposalId);
      if (request.action === 'reject') {
        if (
          scope.action !== 'reject' ||
          scope.rejectionReason !== request.rejectionReason ||
          scope.decidedAt !== request.decidedAt
        )
          return null;
        await caller.assertCurrent();
        caller.assertWriteCurrent?.();
        options.assertActivation();
        const result = await store.markRejected(proposalId, caller.userId, request.rejectionReason);
        if (!result) return null;
        options.notify(caller.userId, result);
        return projectEntityProposalRecord(result);
      }

      if (scope.action === 'reject' || scope.decisionFingerprint !== request.decisionFingerprint) return null;
      const attempt = { decidedAt: request.decidedAt, fingerprint: request.decisionFingerprint };
      if (request.action === 'claim') {
        if (request.decidedAt !== scope.decidedAt) return null;
        await caller.assertCurrent();
        caller.assertWriteCurrent?.();
        options.assertActivation();
        const claimed = await store.markApproved(proposalId, caller.userId, attempt);
        return claimed ? projectEntityProposalRecord(claimed, attempt) : null;
      }

      if (proposal.status !== 'approved' || proposal.approvedBy !== caller.userId) return null;
      const active = await store.getApprovalAttempt(proposalId);
      if (active?.decidedAt !== attempt.decidedAt || active?.fingerprint !== attempt.fingerprint) return null;
      const effect = await options.readEffect(proposal.entityId, proposalId, caller.userId);
      await caller.assertCurrent();
      caller.assertWriteCurrent?.();
      options.assertActivation();
      if (request.action === 'rollback') {
        if (effect || !(await store.revertToPending(proposalId, attempt))) return null;
        const restored = await store.get(proposalId);
        return restored ? projectEntityProposalRecord(restored) : null;
      }
      if (effect !== request.effectProof || !(await store.finishApprovalAttempt(proposalId, attempt))) return null;
      options.notify(caller.userId, proposal);
      return projectEntityProposalRecord(proposal);
    },
  };
}
