import type { TaskItem } from '@cat-cafe/shared';
import { parseIntent } from '../cats/services/context/IntentParser.js';
import { isWithdrawnMessageSource } from '../cats/services/stores/admitted-system-source.js';
import type { StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import { isOrdinaryImplementTask } from '../cats/services/stores/ports/TaskStoreContract.js';
import {
  type ApprovedDevelopmentProposalSnapshot,
  type DevelopmentTaskAuthoritySnapshot,
  matchesApprovedTaskCoordinates,
} from './approved-development-proposal.js';

/** Eligibility to consume a persisted continuation minted from the original assignment. */
export function hasLegacyOwnerContract(
  proposal: ApprovedDevelopmentProposalSnapshot,
  task: DevelopmentTaskAuthoritySnapshot,
): boolean {
  return (
    matchesApprovedTaskCoordinates(proposal, task) &&
    proposal.sourceCatId !== task.ownerCatId &&
    proposal.approvedDevelopmentScope === undefined &&
    task.developmentScope === undefined &&
    // Missing legacy revisions cannot prove that this is the original owner.
    task.ownerRevision === 0 &&
    proposal.taskStartOwnerRevision === undefined &&
    proposal.declaredWorkMode === 'subtask' &&
    proposal.reportingMode === 'final-only' &&
    Boolean(proposal.approvedTaskContract && proposal.cardMessageId && proposal.sourceMessageId) &&
    proposal.publication?.state === 'anchored' &&
    parseIntent(proposal.initialMessage ?? '', 1).intent !== 'ideate'
  );
}

export function legacyApprovalMatchesChild(
  proposal: { createdBy: string; createdAt?: number; approvedAt?: number },
  child: { approvedBy?: string; approvedAt?: number },
): boolean {
  return (
    child.approvedBy === proposal.createdBy &&
    proposal.createdAt !== undefined &&
    child.approvedAt !== undefined &&
    proposal.approvedAt !== undefined &&
    proposal.createdAt <= child.approvedAt &&
    child.approvedAt <= proposal.approvedAt
  );
}

export function isLiveLegacyApprovalSource(
  proposal: Pick<ApprovedDevelopmentProposalSnapshot, 'sourceMessageId' | 'sourceThreadId' | 'createdBy'>,
  source: StoredMessage | null | undefined,
): boolean {
  return Boolean(
    source &&
      source.id === proposal.sourceMessageId &&
      source.threadId === proposal.sourceThreadId &&
      source.userId === proposal.createdBy &&
      source.deliveryStatus !== 'canceled' &&
      !isWithdrawnMessageSource(source),
  );
}

/** Explicit r0 is written at creation and every owner/home change increments it. */
export function provesOriginalOwnerAtLegacyApproval(
  proposal: ApprovedDevelopmentProposalSnapshot,
  task: TaskItem,
  child: { approvedBy?: string; approvedAt?: number },
  source: StoredMessage | null | undefined,
): boolean {
  return (
    isOrdinaryImplementTask(task) &&
    task.ownerChangedAt === undefined &&
    Number.isSafeInteger(task.createdAt) &&
    task.createdAt > 0 &&
    proposal.createdAt !== undefined &&
    task.createdAt <= proposal.createdAt &&
    hasLegacyOwnerContract(proposal, task) &&
    legacyApprovalMatchesChild(proposal, child) &&
    isLiveLegacyApprovalSource(proposal, source)
  );
}
