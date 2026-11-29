import { InMemorySettledIndex } from '../../../utils/in-memory-settled-index.js';
import type { SettledHistoryPageOptions, SettledHistorySourcePage } from '../../../utils/settled-history-page.js';
/**
 * F221 Phase B — In-memory TasteProposalStore for tests and single-process dev.
 *
 * State machine:
 *   pending → approving → approved   (claim then finalize)
 *   pending → rejected               (one-shot)
 *   approving → pending              (rollback on writer failure)
 *   approving → approved             (fresh-session resume after durable checkpoint)
 */

import type { ApprovalEnvelope, ApprovalPublication, TasteProposal } from '@cat-cafe/shared';
import { assertApprovalEnvelopeIdentity, commitApprovalEnvelope, generateProposalId } from '@cat-cafe/shared';
import type { ApprovalPublicationStore } from '../../approval-hub/ports/ApprovalPublicationStore.js';
import {
  matchesTasteContentSnapshot,
  matchesTasteDecisionSnapshot,
  type TasteDecisionSnapshot,
} from '../services/taste-decision-snapshot.js';
import type {
  CreateTasteProposalInput,
  ITasteProposalStore,
  TasteWriteCheckpoint,
} from './ports/TasteProposalStore.js';

const DEFAULT_LIST_LIMIT = 100;

export class InMemoryTasteProposalStore implements ITasteProposalStore, ApprovalPublicationStore {
  private readonly historyIndex = new InMemorySettledIndex();

  /** Keep only derived ordering refs; original snapshots and mutation semantics remain unchanged. */
  private indexedSnapshot(record: TasteProposal): TasteProposal {
    this.historyIndex.update(
      record.userId,
      record.id,
      ['approved', 'rejected'].includes(record.status) ? (record.approvedAt ?? record.rejectedAt ?? 0) : null,
    );
    return clone(record);
  }

  async listSettledPage(
    owner: string,
    options: SettledHistoryPageOptions,
  ): Promise<SettledHistorySourcePage<TasteProposal>> {
    return this.historyIndex.page(owner, options, async (id) => {
      const record = this.proposals.get(id);
      return record && record.userId === owner && ['approved', 'rejected'].includes(record.status)
        ? this.indexedSnapshot(record)
        : null;
    });
  }

  private readonly proposals = new Map<string, TasteProposal>();
  private readonly dedupCache = new Map<string, string>();
  /** Monotonic counter for stable sort when timestamps tie (same-ms creation). */
  private insertionOrder = new Map<string, number>();
  private nextOrder = 0;

  create(input: CreateTasteProposalInput): TasteProposal {
    const now = Date.now();
    const proposal: TasteProposal = {
      id: input.proposalId ?? generateProposalId(),
      userId: input.userId,
      catId: input.catId,
      ...(input.sourceRole ? { sourceRole: input.sourceRole } : {}),
      threadId: input.threadId,
      sourceMessageId: input.sourceMessageId,
      scene: input.scene,
      quote: input.quote,
      ...(input.resolvedQuotes ? { resolvedQuotes: [...input.resolvedQuotes] } : {}),
      ...(input.takeaway ? { takeaway: input.takeaway } : {}),
      tags: [...input.tags],
      dimension: input.dimension,
      privacy: input.privacy,
      status: 'pending',
      createdAt: now,
      clientRequestId: input.clientRequestId,
      approvalOriginRef: input.approvalOriginRef,
      ...(input.correctionTarget ? { correctionTarget: structuredClone(input.correctionTarget) } : {}),
      publication: { state: 'staged', stagedAt: now },
    };
    this.proposals.set(proposal.id, proposal);
    this.insertionOrder.set(proposal.id, this.nextOrder++);
    return this.indexedSnapshot(proposal);
  }

  get(id: string): TasteProposal | null {
    const found = this.proposals.get(id);
    return found ? this.indexedSnapshot(found) : null;
  }

  listPending(userId: string, limit: number = DEFAULT_LIST_LIMIT): TasteProposal[] {
    return this.collect(
      (p) => p.userId === userId && p.status === 'pending',
      limit,
      (a, b) => b.createdAt - a.createdAt || this.orderOf(b) - this.orderOf(a),
    );
  }

  listActionable(userId: string, limit: number = DEFAULT_LIST_LIMIT): TasteProposal[] {
    return this.collect(
      (p) => p.userId === userId && (p.status === 'pending' || p.status === 'approving'),
      limit,
      (a, b) => b.createdAt - a.createdAt || this.orderOf(b) - this.orderOf(a),
    );
  }

  listSettledByUser(userId: string, limit: number = DEFAULT_LIST_LIMIT): TasteProposal[] {
    return this.collect(
      (p) => p.userId === userId && (p.status === 'approved' || p.status === 'rejected'),
      limit,
      (a, b) =>
        (b.approvedAt ?? b.rejectedAt ?? 0) - (a.approvedAt ?? a.rejectedAt ?? 0) || this.orderOf(b) - this.orderOf(a),
    );
  }

  listCorrectionsBySource(userId: string, sourceAnchor: string, limit: number = DEFAULT_LIST_LIMIT): TasteProposal[] {
    return this.collect(
      (proposal) =>
        proposal.userId === userId &&
        proposal.correctionTarget?.sourceAnchor === sourceAnchor &&
        (proposal.status === 'pending' || proposal.status === 'approving'),
      limit,
      (left, right) => right.createdAt - left.createdAt || this.orderOf(right) - this.orderOf(left),
    );
  }

  private orderOf(p: TasteProposal): number {
    return this.insertionOrder.get(p.id) ?? 0;
  }

  claimForApproval(id: string, approvedBy: string, expected?: TasteDecisionSnapshot): TasteProposal | null {
    const proposal = this.proposals.get(id);
    if (
      !proposal ||
      proposal.status !== 'pending' ||
      (expected && (approvedBy !== expected.ownerUserId || !matchesTasteDecisionSnapshot(proposal, expected)))
    )
      return null;
    proposal.status = 'approving';
    proposal.approvedBy = approvedBy;
    delete proposal.legacyPublicationRecovery;
    if (expected) proposal.decisionDigest = expected.digest;
    return this.indexedSnapshot(proposal);
  }

  recordApprovalProof(id: string, approvedBy: string, expected: TasteDecisionSnapshot): TasteProposal | null {
    const proposal = this.proposals.get(id);
    if (
      !proposal ||
      proposal.status !== 'approving' ||
      expected.ownerUserId !== approvedBy ||
      !matchesTasteContentSnapshot(proposal, expected) ||
      (proposal.decisionDigest !== undefined && proposal.decisionDigest !== expected.digest) ||
      (proposal.approvedBy !== undefined && proposal.approvedBy !== approvedBy)
    )
      return null;
    if (proposal.decisionDigest === undefined) proposal.legacyPublicationRecovery = true;
    proposal.approvedBy = approvedBy;
    proposal.decisionDigest = expected.digest;
    return this.indexedSnapshot(proposal);
  }

  recordWriteCheckpoint(id: string, checkpoint: TasteWriteCheckpoint): TasteProposal | null {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.status !== 'approving') return null;
    proposal.vignetteSlug = checkpoint.vignetteSlug;
    proposal.vignettePath = checkpoint.vignettePath;
    return this.indexedSnapshot(proposal);
  }

  finalizeApproval(id: string, approvedBy: string, slug: string, path: string): TasteProposal | null {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.status !== 'approving') return null;
    proposal.status = 'approved';
    proposal.approvedAt = Date.now();
    proposal.approvedBy = approvedBy;
    proposal.vignetteSlug = slug;
    proposal.vignettePath = path;
    return this.indexedSnapshot(proposal);
  }

  rollbackClaim(id: string): boolean {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.status !== 'approving') return false;
    proposal.status = 'pending';
    delete proposal.approvedBy;
    delete proposal.decisionDigest;
    delete proposal.legacyPublicationRecovery;
    delete proposal.vignetteSlug;
    delete proposal.vignettePath;
    return true;
  }

  markRejected(id: string, reason: string, rejectedBy: string, expected?: TasteDecisionSnapshot): TasteProposal | null {
    const proposal = this.proposals.get(id);
    if (
      !proposal ||
      proposal.status !== 'pending' ||
      (expected && (rejectedBy !== expected.ownerUserId || !matchesTasteDecisionSnapshot(proposal, expected)))
    )
      return null;
    proposal.status = 'rejected';
    proposal.rejectedBy = rejectedBy;
    proposal.rejectedAt = Date.now();
    proposal.rejectionReason = reason;
    return this.indexedSnapshot(proposal);
  }

  getDedupProposalId(userId: string, clientRequestId: string): string | null {
    return this.dedupCache.get(dedupKey(userId, clientRequestId)) ?? null;
  }

  reserveDedup(userId: string, clientRequestId: string, proposalId: string): string {
    const key = dedupKey(userId, clientRequestId);
    const existing = this.dedupCache.get(key);
    if (existing !== undefined) return existing;
    this.dedupCache.set(key, proposalId);
    return proposalId;
  }

  releaseDedup(userId: string, clientRequestId: string, expectedProposalId: string): void {
    const key = dedupKey(userId, clientRequestId);
    if (this.dedupCache.get(key) === expectedProposalId && !this.proposals.has(expectedProposalId)) {
      this.dedupCache.delete(key);
    }
  }

  // ---------------------------------------------------------------------------
  // ApprovalPublicationStore (Phase-I publication envelope)
  // ---------------------------------------------------------------------------

  async getPublication(proposalId: string): Promise<ApprovalPublication | null> {
    return this.proposals.get(proposalId)?.publication ?? null;
  }

  async commitEnvelope(proposalId: string, envelope: ApprovalEnvelope): Promise<void> {
    const p = this.proposals.get(proposalId);
    if (!p) throw new Error(`proposal not found: ${proposalId}`);
    assertApprovalEnvelopeIdentity(envelope, {
      canonicalProposalId: p.id,
      sourceFeatureId: 'F221',
      ownerUserId: p.userId,
      requesterCatId: p.catId,
      createdAt: p.createdAt,
    });
    p.publication = commitApprovalEnvelope(p.publication, envelope);
  }

  async abortStaged(proposalId: string, _reason: string): Promise<void> {
    const p = this.proposals.get(proposalId);
    if (!p || p.publication?.state !== 'staged') return;
    this.historyIndex.update('', proposalId, null);
    this.proposals.delete(proposalId);
    if (p.clientRequestId) {
      this.releaseDedup(p.userId, p.clientRequestId, p.id);
    }
  }

  private collect(
    predicate: (p: TasteProposal) => boolean,
    limit: number,
    sort: (a: TasteProposal, b: TasteProposal) => number,
  ): TasteProposal[] {
    const result: TasteProposal[] = [];
    for (const proposal of this.proposals.values()) {
      if (predicate(proposal)) result.push(this.indexedSnapshot(proposal));
    }
    result.sort(sort);
    return result.slice(0, Math.max(0, limit));
  }
}

function dedupKey(userId: string, clientRequestId: string): string {
  return `${userId}::${clientRequestId}`;
}

function clone(proposal: TasteProposal): TasteProposal {
  return {
    ...proposal,
    tags: [...proposal.tags],
    ...(proposal.resolvedQuotes ? { resolvedQuotes: [...proposal.resolvedQuotes] } : {}),
    ...(proposal.approvalOriginRef ? { approvalOriginRef: { ...proposal.approvalOriginRef } } : {}),
    ...(proposal.correctionTarget ? { correctionTarget: structuredClone(proposal.correctionTarget) } : {}),
  };
}
