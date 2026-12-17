import {
  type EventMemoryCorrectionProposalView,
  eventMemoryOwnerActionSchema,
  memoryOwnerRevisionSchema,
} from '@cat-cafe/shared';

const memoryObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function isEventCorrection(value: unknown): value is EventMemoryCorrectionProposalView {
  if (!memoryObject(value) || !memoryObject(value.source)) return false;
  const strings = ['proposalId', 'sourceCatId', 'sourceThreadId'] as const;
  return (
    strings.every((key) => typeof value[key] === 'string' && !!value[key]) &&
    ['pending', 'approving', 'approved', 'rejected'].includes(String(value.status)) &&
    ['unsupported_by_source', 'outdated', 'not_applicable_here'].includes(String(value.reason)) &&
    memoryOwnerRevisionSchema.safeParse(value.expectedRevision).success &&
    eventMemoryOwnerActionSchema.safeParse({
      action: 'correct',
      expectedRevision: value.expectedRevision,
      requestId: 'browser-read-shape-validation-only',
      patch: value.suggestedPatch,
    }).success &&
    typeof value.source.threadId === 'string' &&
    !!value.source.threadId &&
    typeof value.source.messageId === 'string' &&
    !!value.source.messageId &&
    typeof value.createdAt === 'number' &&
    Number.isFinite(value.createdAt) &&
    (value.rejectionReason === undefined || typeof value.rejectionReason === 'string') &&
    (value.appliedRevision === undefined || memoryOwnerRevisionSchema.safeParse(value.appliedRevision).success)
  );
}

export function correctionEffectConfirmed(value: unknown, proposalId: string): boolean {
  return (
    memoryObject(value) &&
    isEventCorrection(value.proposal) &&
    value.proposal.proposalId === proposalId &&
    value.proposal.status === 'approved' &&
    memoryOwnerRevisionSchema.safeParse(value.proposal.appliedRevision).success
  );
}
