import { type ApprovalOriginRef, createCatId, type DispatchProposal } from '@cat-cafe/shared';
import type { ApprovalIngress } from '../domains/approval-hub/ApprovalIngress.js';
import type { IDispatchProposalStore } from '../domains/approval-hub/stores/ports/IDispatchProposalStore.js';
import { buildDispatchProposalCardBlock } from './dispatch-proposal-card-block.js';

export function publishDispatchProposal(
  ingress: ApprovalIngress,
  store: IDispatchProposalStore,
  proposal: DispatchProposal,
  originRef: ApprovalOriginRef,
) {
  return ingress.publish(
    {
      producerId: 'F193',
      canonicalProposalId: proposal.proposalId,
      ownerUserId: proposal.ownerUserId,
      requesterCatId: createCatId(proposal.senderCatId),
      originRef,
      cardThreadId: proposal.sourceThreadId,
      cardContent: `提议跨 thread 派工：${proposal.content.slice(0, 80)}${proposal.content.length > 80 ? '…' : ''}`,
      cardBlock: buildDispatchProposalCardBlock(proposal),
      createdAt: proposal.createdAt,
    },
    store,
  );
}
