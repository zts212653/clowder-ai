import { type ProfileUpdateProposal, validateApprovalEnvelope } from '@cat-cafe/shared';
import { assertProfilePathSegment } from '@cat-cafe/shared/profile-contract';
import {
  type MemoryProfileProposalPort,
  type ProfileProposalJournalRequest,
  profileProposalJournalSchema,
  profileProposalRecordSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FileProfileRepository } from '../../../../cats/services/profile/ProfileRepository.js';
import { provenancePathFor } from '../../../../cats/services/profile/writeProfileUpdate.js';
import type { IProfileUpdateProposalStore } from '../../../../cats/services/stores/ports/ProfileUpdateProposalStore.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

type Decision = 'approve' | 'reject';
type ApprovalChange = Exclude<ProfileProposalJournalRequest, { action: 'reject' }>;

export function resolveProfileProposalApprovalTarget(
  repository: FileProfileRepository,
  proposal: ProfileUpdateProposal,
) {
  const { createdBy: owner, sourceCatId, targetLayer, targetPath } = proposal;
  const primer =
    targetLayer === 'primer' ? repository.scopeForPinnedPrimerTarget(owner, sourceCatId, targetPath) : null;
  const lockKey = primer
    ? repository.resolvePrimerTarget(primer, targetPath)
    : targetLayer === 'capsule'
      ? repository.resolveCapsuleTarget(owner, targetPath)
      : repository.resolveCorpusTarget(owner, targetPath);
  assertProfilePathSegment('proposalId', proposal.proposalId);
  assertProfilePathSegment('sourceCatId', sourceCatId);
  return {
    lockKey,
    relationshipKey: primer?.relationshipKey,
    writtenPath: targetLayer === 'capsule' ? repository.capsuleWritePath(owner) : lockKey,
    provenancePath: provenancePathFor(repository.profileDir(owner), proposal),
  };
}

function publicRecord(proposal: ProfileUpdateProposal) {
  const {
    proposalId,
    createdBy,
    status,
    sourceCatId,
    sourceThreadId,
    targetLayer,
    targetPath,
    beforeContent,
    baseContentHash,
    afterContent,
    rationale,
    signalProvenance,
    publication,
    writtenPath,
    provenancePath,
  } = proposal;
  return profileProposalRecordSchema.parse({
    proposalId,
    createdBy,
    status,
    sourceCatId,
    sourceThreadId,
    targetLayer,
    targetPath,
    beforeContent,
    baseContentHash,
    afterContent,
    rationale,
    signalProvenance,
    publicationState: publication?.state,
    writtenPath,
    provenancePath,
  });
}

function canDecide(proposal: ProfileUpdateProposal) {
  const publication = proposal.publication;
  if (publication?.state === 'staged' || publication?.state === 'tombstoned') return false;
  if (publication?.state === 'anchored') validateApprovalEnvelope(publication.envelope);
  return true;
}

export function createMemoryProfileProposalPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: Pick<
    IProfileUpdateProposalStore,
    'get' | 'claimForApproval' | 'rollbackClaim' | 'recordCheckpoint' | 'finalizeApproval' | 'markRejected'
  >;
  repository: FileProfileRepository;
}): MemoryProfileProposalPort {
  const { store, repository } = options;
  async function scope(proposalId: string, action?: Decision) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryProfileProposal;
    if (caller?.catId !== 'user' || grant?.proposalId !== proposalId || (action && grant.action !== action)) {
      throw new Error('memory_profile_proposal_access_denied');
    }
    await caller.assertCurrent();
    options.assertActivation();
    const proposal = await store.get(proposalId);
    const assertCurrent = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    await assertCurrent();
    return {
      grant,
      proposal: proposal?.proposalId === proposalId ? proposal : null,
      owner: caller.userId,
      async assertWriteCurrent() {
        await assertCurrent();
        caller.assertWriteCurrent?.();
      },
    };
  }

  async function checkpoint(
    proposal: ProfileUpdateProposal,
    step: 'content' | 'provenance',
    target: ReturnType<typeof resolveProfileProposalApprovalTarget>,
    assertWriteCurrent: () => Promise<void>,
  ) {
    const content = step === 'content';
    if (content ? proposal.writtenPath : proposal.provenancePath) return proposal;
    if (!content && !proposal.writtenPath) return null;
    await assertWriteCurrent();
    return store.recordCheckpoint(
      proposal.proposalId,
      content ? { writtenPath: target.writtenPath } : { provenancePath: target.provenancePath },
    );
  }

  async function changeApproval(
    command: ApprovalChange,
    proposal: ProfileUpdateProposal,
    auth: Awaited<ReturnType<typeof scope>>,
  ) {
    const { grant, owner, assertWriteCurrent } = auth;
    const target = resolveProfileProposalApprovalTarget(repository, proposal);
    if (grant.lockKey !== target.lockKey) return null;
    if (command.action === 'claim') {
      if (proposal.status !== 'pending') return null;
      await assertWriteCurrent();
      return store.claimForApproval(proposal.proposalId, owner);
    }
    if (proposal.status !== 'approving' || proposal.approvedBy !== owner) return null;
    return finishApprovalStep(command, proposal, target, assertWriteCurrent);
  }

  async function finishApprovalStep(
    command: Exclude<ApprovalChange, { action: 'claim' }>,
    proposal: ProfileUpdateProposal,
    target: ReturnType<typeof resolveProfileProposalApprovalTarget>,
    assertWriteCurrent: () => Promise<void>,
  ) {
    const { proposalId, writtenPath, provenancePath } = proposal;
    switch (command.action) {
      case 'checkpoint':
        return checkpoint(proposal, command.step, target, assertWriteCurrent);
      case 'rollback':
        if (writtenPath || provenancePath) return null;
        await assertWriteCurrent();
        return (await store.rollbackClaim(proposalId)) ? store.get(proposalId) : null;
      case 'finalize':
        if (!writtenPath || !provenancePath) return null;
        await assertWriteCurrent();
        return store.finalizeApproval(proposalId);
    }
  }

  return {
    async readProfileProposal({ proposalId }) {
      const { owner, proposal } = await scope(proposalId);
      if (!proposal) return { status: 'missing' };
      return proposal.createdBy === owner
        ? { status: 'owned', proposal: publicRecord(proposal) }
        : { status: 'foreign' };
    },

    async admitProfileProposalDecision({ proposalId, action }) {
      const { owner, proposal, grant } = await scope(proposalId, action);
      if (!proposal || proposal.createdBy !== owner || !canDecide(proposal)) return { status: 'unavailable' };
      if (action === 'reject') return { status: 'ready' };
      let target: ReturnType<typeof resolveProfileProposalApprovalTarget>;
      try {
        target = resolveProfileProposalApprovalTarget(repository, proposal);
      } catch (error) {
        return { status: 'invalid_target', error: error instanceof Error ? error.message : String(error) };
      }
      const { lockKey, relationshipKey, writtenPath, provenancePath } = target;
      if (grant.lockKey !== lockKey) return { status: 'unavailable' };
      return { status: 'ready', relationshipKey, writtenPath, provenancePath };
    },

    async changeProfileProposal(input) {
      const command = profileProposalJournalSchema.parse(input);
      const { proposalId, action } = command;
      const auth = await scope(proposalId, action === 'reject' ? 'reject' : 'approve');
      const { owner, proposal, grant, assertWriteCurrent } = auth;
      if (!proposal || proposal.createdBy !== owner || !canDecide(proposal)) return null;
      if (command.action !== 'reject') {
        const changed = await changeApproval(command, proposal, auth);
        return changed ? publicRecord(changed) : null;
      }
      if (command.rejectionReason !== grant.rejectionReason || proposal.status !== 'pending') return null;
      await assertWriteCurrent();
      const rejected = await store.markRejected(proposalId, owner, grant.rejectionReason);
      return rejected ? publicRecord(rejected) : null;
    },
  };
}
