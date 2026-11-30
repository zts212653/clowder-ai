import type { ProfileUpdateProposal } from '@cat-cafe/shared';
import type { CorpusApprovalRequest, ProfileApprovalResult } from '@clowder-ai/plugin-memory-contract/profile';
import { MemoryProviderCallError } from '../../../plugin/host-surface/memory/memory-plugin-host.js';

export type ProfileApprovalWriter = (
  owner: string,
  input: CorpusApprovalRequest['input'],
) => Promise<ProfileApprovalResult>;

export class ProfileApprovalRefused extends Error {
  constructor(readonly outcome: Exclude<ProfileApprovalResult['outcome'], 'written'>) {
    super(outcome);
  }
}

export async function writeProfileApprovalStep(
  writer: ProfileApprovalWriter | undefined,
  proposal: ProfileUpdateProposal,
  step: CorpusApprovalRequest['input']['step'],
  recovering: boolean,
) {
  if (!writer) throw new MemoryProviderCallError('not_started');
  const { proposalId, sourceCatId, sourceThreadId, rationale, signalProvenance, beforeContent, afterContent } =
    proposal;
  const result = await writer(proposal.createdBy, {
    step,
    proposalId,
    sourceCatId,
    sourceThreadId,
    rationale,
    signalProvenance,
    beforeContent,
    afterContent,
    expectedRevision: `sha256:${proposal.baseContentHash}`,
    recovering,
  });
  if (result.outcome !== 'written') throw new ProfileApprovalRefused(result.outcome);
}
