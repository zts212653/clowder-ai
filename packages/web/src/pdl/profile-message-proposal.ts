import type { ProfileUpdateProposalStatus, RichCardBlock } from '@cat-cafe/shared';
import { readOriginalApprovalSourceRead } from '@/components/rich/read-domain-approval-source';
import { verifyPublishedApprovalCard } from '@/components/rich/verify-published-approval-card';
import { approvalResolutionForStatus } from '@/components/shell/mailbox/approval-match';
import { lookupSettled } from '@/components/shell/mailbox/settled-lookup';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import type { ProposalTarget } from './proposal-models';

/** An authenticated card projection, not the private server-side ProfileUpdateProposal. */
export interface ProfileMessageProposal {
  proposalId: string;
  status: ProfileUpdateProposalStatus;
  createdBy: string;
  sourceThreadId: string;
  cardMessageId: string;
  card: RichCardBlock;
  sourceCatId?: string;
  detail?: Record<string, unknown>;
}

export function profileMessageFromBody(target: ProposalTarget, raw: unknown): ProfileMessageProposal {
  const p = raw as ProfileMessageProposal | null;
  if (
    !p ||
    p.proposalId !== target.id ||
    p.createdBy !== apiSessionIdentity.getSnapshot().ownerUserId ||
    p.sourceThreadId !== target.threadId ||
    p.cardMessageId !== target.mid ||
    !target.block ||
    JSON.stringify(p.card) !== JSON.stringify(target.block)
  )
    throw new Error('提议来源不可用');
  return p;
}

export async function readProfileMessageProposal(target: ProposalTarget, raw: unknown, fresh: boolean) {
  const owner = apiSessionIdentity.getSnapshot();
  const body = raw as { proposalId?: unknown; status?: unknown } | null;
  const resolution = approvalResolutionForStatus(body?.status);
  if (
    !owner.ownerUserId ||
    !target.block ||
    body?.proposalId !== target.id ||
    typeof body.status !== 'string' ||
    !resolution
  )
    throw new Error('提议来源不可用');
  const coordinate = { threadId: target.threadId, messageId: target.mid };
  const read = await readOriginalApprovalSourceRead(
    target.block,
    coordinate,
    { feature: 'F231', proposalId: target.id },
    fresh,
  );
  if (owner !== apiSessionIdentity.getSnapshot()) throw new Error('提议来源已变化');
  if (read.kind === 'unavailable') throw new Error('提议来源不可用');
  const source = read.kind === 'matched' ? read.source : null;
  if (source) {
    if (source.ownerUserId !== owner.ownerUserId || source.item.resolution !== resolution)
      throw new Error('提议来源已变化');
  } else {
    // A missing pending row is never a decision. Terminal status needs the owner's canonical anchored history.
    if (body.status !== 'approved' && body.status !== 'rejected') throw new Error('提议来源不可用');
    const result = await lookupSettled({
      ownerUserId: owner.ownerUserId,
      sourceFeatureId: 'F231',
      proposalId: target.id,
      approvalCardRef: coordinate,
    });
    if (
      owner !== apiSessionIdentity.getSnapshot() ||
      result.kind !== 'found' ||
      result.terminal.resolution !== (body.status === 'approved' ? 'accepted' : 'rejected')
    )
      throw new Error('提议结果尚未确认');
    await verifyPublishedApprovalCard(target.block, coordinate, owner);
  }
  return profileMessageFromBody(target, {
    proposalId: target.id,
    status: body.status,
    createdBy: owner.ownerUserId,
    sourceThreadId: coordinate.threadId,
    cardMessageId: coordinate.messageId,
    card: target.block,
    ...(source ? { sourceCatId: source.item.requesterCatId, detail: source.item.detail } : {}),
  });
}
