import type { ProfileUpdateProposal } from '@cat-cafe/shared';
import type { CapsuleApprovalRequest, CapsuleApprovalResult } from '@clowder-ai/plugin-memory-contract/profile';
import { MemoryProviderCallError } from '../../../plugin/host-surface/memory/memory-plugin-host.js';

export type CapsuleApprovalWriter = (
  owner: string,
  input: CapsuleApprovalRequest['input'],
) => Promise<CapsuleApprovalResult>;

export class CapsuleApprovalRefused extends Error {
  constructor(readonly outcome: Exclude<CapsuleApprovalResult['outcome'], 'written'>) {
    super(outcome);
  }
}

export async function writeCapsuleApprovalStep(
  writer: CapsuleApprovalWriter | undefined,
  proposal: ProfileUpdateProposal,
  step: CapsuleApprovalRequest['input']['step'],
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
  if (result.outcome !== 'written') throw new CapsuleApprovalRefused(result.outcome);
}
