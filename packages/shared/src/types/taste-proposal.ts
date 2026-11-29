/**
 * F221 Phase B: Taste Capture Loop — proposal types.
 *
 * Cats propose taste signal captures; operator approves/rejects in the F246 Approval Hub.
 * Approved proposals are written to `docs/taste/vignettes/` as permanent vignettes.
 *
 * State machine (same family as F231 ProfileUpdateProposal):
 *   pending → approving → approved   (claim then finalize)
 *   pending → rejected               (one-shot)
 *   approving → pending              (rollback on writer failure)
 */

import type { ApprovalOriginRef, ApprovalPublication } from './approval-hub.js';
import type { TasteMemoryCorrectionTarget } from './memory-owner-lifecycle.js';

export type TasteProposalStatus = 'pending' | 'approving' | 'approved' | 'rejected';

/**
 * Taste signal dimensions — which axis of operator preference this vignette captures.
 * Each maps to a section in `docs/taste/index.md`.
 */
export type TasteDimension =
  | 'relationship-stance'
  | 'cognitive-honesty'
  | 'architecture-aesthetics'
  | 'visual-quality'
  | 'authentic-expression'
  | 'system-philosophy'
  | 'creative-craft';

export interface TasteProposal {
  /** Unique proposal ID (generated server-side). */
  id: string;
  /** operator userId — server-derived from invocation context, not client-trusted. */
  userId: string;
  /** Cat that proposed this taste signal — server-derived. */
  catId: string;
  /** Server-attested presentation role, retained through staged recovery. */
  sourceRole?: 'watcher';
  /** Thread where the taste signal was observed. */
  threadId: string;
  /** Message that triggered the observation (audit trail). */
  sourceMessageId?: string;

  /** What happened — the context that triggered the observation. */
  scene: string;
  /** operator verbatim words. */
  quote: string;
  /** Complete resulting quote list for an existing-vignette correction; create uses [quote]. */
  resolvedQuotes?: string[];
  /** A cat's one-sentence hypothesis about the owner's reusable preference. */
  takeaway?: string;
  /** Search keywords for later retrieval. */
  tags: string[];
  /** Which taste axis this captures. */
  dimension: TasteDimension;
  /** Whether this vignette contains sensitive/private content. */
  privacy: 'public' | 'sensitive';

  /** Current lifecycle status. */
  status: TasteProposalStatus;
  /** Creation timestamp (epoch ms). */
  createdAt: number;
  /** Client-provided idempotency key. */
  clientRequestId?: string;
  /** Canonical approval origin persisted for staged recovery retries. */
  approvalOriginRef?: ApprovalOriginRef;

  /** Existing-vignette correction target. Absent means this proposal creates a new vignette. */
  correctionTarget?: TasteMemoryCorrectionTarget;

  // ── Settled fields (populated on approve/reject) ──

  /** Epoch ms when operator approved. */
  approvedAt?: number;
  /** userId of the approver. */
  approvedBy?: string;
  /** Exact candidate digest accepted by the owner, retained through approving recovery. */
  decisionDigest?: string;
  /** A pre-digest approving claim may recognize its exact historical publication, but never create new legacy bytes. */
  legacyPublicationRecovery?: true;
  /** Epoch ms when operator rejected. */
  rejectedAt?: number;
  /** userId of the rejecter. */
  rejectedBy?: string;
  /** operator's reason for rejection. */
  rejectionReason?: string;

  // ── Writer checkpoint (populated after durable write, before final approval) ──

  /** Slug for the written vignette file. */
  vignetteSlug?: string;
  /** Full relative path to the vignette file. */
  vignettePath?: string;
  /** Phase-I publication state; absent only on pre-Phase-I records. */
  publication?: ApprovalPublication;
}
