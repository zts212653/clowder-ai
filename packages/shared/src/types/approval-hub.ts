/**
 * F246 Approval Hub shared projection and provenance contracts.
 *
 * Approval lifecycle remains in each producer's canonical store. These types
 * describe the publication boundary and read-time Hub projection only.
 */

import { APPROVAL_PRODUCER_CATALOG } from '../approval-producer-catalog.js';
import type { ApprovalLifecycleProjection, LegacyApprovalStatus } from './approval-lifecycle.js';
import type { EntrustedWorkTaskRefV1 } from './growing.js';

/** Producers admitted to the runtime registry in Wave 0. Later waves extend this union atomically with a binding. */
export type ApprovalProducerId =
  | 'F128'
  | 'F139'
  | 'F193'
  | 'F221'
  | 'F225'
  | 'F231'
  | 'F260'
  | 'F266'
  | 'F276'
  | 'F306'
  | 'F321';

/** @deprecated Use ApprovalProducerId. Kept as a source-compatible alias during Phase I. */
export type ApprovalFeatureId = ApprovalProducerId;

export type ApprovalOriginRef =
  | { kind: 'message'; threadId: string; messageId: string }
  | { kind: 'event'; anchor: string; summary: string; threadId?: string };

export interface ApprovalCardRef {
  threadId: string;
  messageId: string;
}

export interface ApprovalEnvelope {
  canonicalProposalId: string;
  sourceFeatureId: ApprovalProducerId;
  ownerUserId: string;
  requesterCatId: string;
  originRef: ApprovalOriginRef;
  approvalCardRef: ApprovalCardRef;
  createdAt: number;
}

export type ApprovalEnvelopeIdentity = Pick<
  ApprovalEnvelope,
  'canonicalProposalId' | 'sourceFeatureId' | 'ownerUserId' | 'requesterCatId' | 'createdAt'
>;

export type ApprovalPublication =
  | { state: 'staged'; stagedAt: number }
  | { state: 'anchored'; envelope: ApprovalEnvelope }
  | { state: 'tombstoned'; failedAt: number; reason: string }
  | {
      state: 'legacy_unanchored';
      legacyThreadId?: string;
      legacyMessageId?: string;
      classifiedAt: number;
    };

export type ApprovalNavigation =
  | {
      state: 'anchored';
      originRef: ApprovalOriginRef;
      approvalCardRef: ApprovalCardRef;
    }
  | {
      state: 'legacy_unanchored';
      legacyThreadId?: string;
      legacyMessageId?: string;
    };

/** Historical status-filter vocabulary retained for compatibility. */
export type ApprovalItemStatus = 'pending' | 'stale';

/** Canonical renderer affordance. Legacy recovery modes stop at the API registry boundary. */
export type ApprovalDecisionMode = 'approve-reject' | 'claim-select';
export type LegacyApprovalDecisionMode = ApprovalDecisionMode | 'resume-only';

/** Unified DTO that all producer adapters return. */
export interface ApprovalItem {
  proposalId: string;
  sourceFeatureId: ApprovalProducerId;
  requesterCatId: string;
  ownerUserId: string;
  /** Producer-owned legacy vocabulary. It must stop at ApprovalProducerRegistry. */
  status: LegacyApprovalStatus;
  summary: string;
  detail: Record<string, unknown>;
  navigation: ApprovalNavigation;
  inlineApprovable: boolean;
  decisionMode?: LegacyApprovalDecisionMode;
  /** Advisory reminder threshold: past this time the UI may label an open item as older/stale without expiring it. */
  staleAt?: number;
  /**
   * Hard producer deadline: strictly after this time the decision is expired and no longer actionable
   * (enforced by matchHostedApproval's expiryCheck). No built-in adapter currently sets this field;
   * reserved for future producers with a true hard deadline — do not remove as dead code.
   */
  expiresAt?: number;
  createdAt: number;
  entrustedWorkTaskRef?: EntrustedWorkTaskRefV1;
  /** Read-only exact aliases issued by the canonical F292/F306 projection, never a writer revision. */
  needsMeDecisionRefs?: {
    producerId: 'f292.repair' | 'f306.runtime_interaction';
    subjectRef: string;
    revision: number;
  }[];
}

/** Canonical renderer DTO. Legacy producer status words stop at the API registry boundary. */
export interface ApprovalHubItem
  extends Omit<ApprovalItem, 'status' | 'staleAt' | 'expiresAt' | 'decisionMode'>,
    ApprovalLifecycleProjection {
  decisionMode?: ApprovalDecisionMode;
  /** Advisory reminder threshold; does not expire an open decision. */
  staleAt?: number;
  /**
   * Hard producer deadline: strictly past this timestamp the decision is expired
   * (checked by matchHostedApproval's expiryCheck). No built-in adapter currently populates this field;
   * kept for future hard-expiring producers — do not remove as dead code.
   */
  expiresAt?: number;
}

/** Legacy adapter vocabulary; canonical renderers consume SettledApprovalHubItem. */
export type SettledStatus =
  | 'approved'
  | 'rejected'
  | 'withdrawn'
  | 'superseded'
  | 'expired'
  | 'closed_without_decision';

export interface SettledApprovalItem
  extends Omit<ApprovalItem, 'status' | 'staleAt' | 'expiresAt' | 'inlineApprovable'> {
  status: SettledStatus;
  decidedAt: number;
  decidedBy: string;
}

/** Canonical settled DTO; accepted is not evidence of successful materialization. */
export interface SettledApprovalHubItem
  extends Omit<SettledApprovalItem, 'status' | 'decisionMode'>,
    ApprovalLifecycleProjection {
  decisionMode?: ApprovalDecisionMode;
}

function requireNonBlank(value: string, field: string): void {
  if (value.trim().length === 0) throw new Error(`${field} must be non-empty`);
}

export function validateApprovalOriginRef(ref: ApprovalOriginRef): void {
  if (ref.kind === 'message') {
    requireNonBlank(ref.threadId, 'originRef.threadId');
    requireNonBlank(ref.messageId, 'originRef.messageId');
    return;
  }
  if ((ref as { kind: string }).kind !== 'event') {
    throw new Error('originRef.kind must be message or event');
  }
  requireNonBlank(ref.anchor, 'originRef.anchor');
  requireNonBlank(ref.summary, 'originRef.summary');
  if (ref.threadId !== undefined) requireNonBlank(ref.threadId, 'originRef.threadId');
}

export function validateApprovalCardRef(ref: ApprovalCardRef): void {
  requireNonBlank(ref.threadId, 'approvalCardRef.threadId');
  requireNonBlank(ref.messageId, 'approvalCardRef.messageId');
}

export function validateApprovalEnvelope(envelope: ApprovalEnvelope): void {
  requireNonBlank(envelope.canonicalProposalId, 'canonicalProposalId');
  if (!Object.hasOwn(APPROVAL_PRODUCER_CATALOG, envelope.sourceFeatureId)) {
    throw new Error('sourceFeatureId must be a registered approval producer');
  }
  requireNonBlank(envelope.ownerUserId, 'ownerUserId');
  requireNonBlank(envelope.requesterCatId, 'requesterCatId');
  if (!Number.isFinite(envelope.createdAt)) throw new Error('createdAt must be finite');
  validateApprovalOriginRef(envelope.originRef);
  validateApprovalCardRef(envelope.approvalCardRef);
}

export function assertApprovalEnvelopeIdentity(envelope: ApprovalEnvelope, expected: ApprovalEnvelopeIdentity): void {
  validateApprovalEnvelope(envelope);
  for (const field of [
    'canonicalProposalId',
    'sourceFeatureId',
    'ownerUserId',
    'requesterCatId',
    'createdAt',
  ] as const) {
    if (envelope[field] !== expected[field]) {
      throw new Error(`approval envelope ${field} does not match canonical proposal`);
    }
  }
}

export function validateApprovalPublication(publication: ApprovalPublication): void {
  switch (publication.state) {
    case 'staged':
      if (!Number.isFinite(publication.stagedAt)) throw new Error('publication.stagedAt must be finite');
      return;
    case 'anchored':
      validateApprovalEnvelope(publication.envelope);
      return;
    case 'tombstoned':
      if (!Number.isFinite(publication.failedAt)) throw new Error('publication.failedAt must be finite');
      requireNonBlank(publication.reason, 'publication.reason');
      return;
    case 'legacy_unanchored':
      if (!Number.isFinite(publication.classifiedAt)) throw new Error('publication.classifiedAt must be finite');
      if (publication.legacyThreadId !== undefined) {
        requireNonBlank(publication.legacyThreadId, 'publication.legacyThreadId');
      }
      if (publication.legacyMessageId !== undefined) {
        requireNonBlank(publication.legacyMessageId, 'publication.legacyMessageId');
      }
      return;
    default:
      throw new Error('publication.state must be staged, anchored, tombstoned, or legacy_unanchored');
  }
}

/** Pure immutable transition shared by in-memory feature stores. */
export function commitApprovalEnvelope(
  publication: ApprovalPublication | undefined,
  envelope: ApprovalEnvelope,
): ApprovalPublication {
  validateApprovalEnvelope(envelope);
  if (!publication) throw new Error('approval publication is not staged');
  if (publication.state === 'anchored') {
    if (JSON.stringify(publication.envelope) !== JSON.stringify(envelope)) {
      throw new Error('conflicting approval envelope');
    }
    return publication;
  }
  if (publication.state !== 'staged') {
    throw new Error(`approval publication is ${publication.state}, not staged`);
  }
  return { state: 'anchored', envelope };
}

export function validateApprovalNavigation(navigation: ApprovalNavigation): void {
  if (navigation.state === 'anchored') {
    validateApprovalOriginRef(navigation.originRef);
    validateApprovalCardRef(navigation.approvalCardRef);
    return;
  }
  if ((navigation as { state: string }).state !== 'legacy_unanchored') {
    throw new Error('navigation.state must be anchored or legacy_unanchored');
  }
  if (navigation.legacyThreadId !== undefined) {
    requireNonBlank(navigation.legacyThreadId, 'navigation.legacyThreadId');
  }
  if (navigation.legacyMessageId !== undefined) {
    requireNonBlank(navigation.legacyMessageId, 'navigation.legacyMessageId');
  }
}
