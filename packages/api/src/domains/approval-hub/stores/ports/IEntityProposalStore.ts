import { InMemorySettledIndex } from '../../../../utils/in-memory-settled-index.js';
import type { SettledHistoryPageOptions, SettledHistorySourcePage } from '../../../../utils/settled-history-page.js';
/**
 * F260 Phase A: Entity proposal store port.
 *
 * Stores entity proposals (cat_cafe_remember target entity) pending operator approval.
 * Lifecycle:
 *   pending → approved   (CAS claim → upsert entity → done)
 *   pending → rejected   (one-shot: audit trail only)
 *   approved → pending   (rollback: revertToPending if post-approve upsert fails)
 *
 * Iron law #5 (LL-048): proposal hashes + settled history = persistent (TTL=0).
 */

import type {
  ApprovalEnvelope,
  ApprovalOriginRef,
  ApprovalPublication,
  EntityProposal,
  EntityProposalProvenance,
  EntityStance,
  EntityVisibilityScope,
} from '@cat-cafe/shared';
import { assertApprovalEnvelopeIdentity, commitApprovalEnvelope } from '@cat-cafe/shared';
import type { EntityType } from '../../../memory/interfaces.js';
import type { ApprovalPublicationStore } from '../../ports/ApprovalPublicationStore.js';

/** Fields provided at creation time (status/decided* set by store). */
export interface CreateEntityProposalInput {
  entityId: string;
  entityType: EntityType;
  canonicalName: string;
  aliases: string[];
  stance: EntityStance;
  visibilityScope: EntityVisibilityScope;
  provenance: EntityProposalProvenance[];
  rationale: string;
  sourceThreadId: string;
  sourceCatId: string;
  ownerUserId: string;
  /** Optional explicit proposalId (for dedup). */
  proposalId?: string;
  /** Transport retry identity reserved before create; persisted atomically with the proposal. */
  clientRequestId?: string;
  /** Canonical approval origin for staged recovery retries. */
  approvalOriginRef?: ApprovalOriginRef;
}

export interface EntityProposalApprovalAttempt {
  readonly decidedAt: number;
  readonly fingerprint: string;
}

export interface IEntityProposalStore extends ApprovalPublicationStore {
  /** Create a pending entity proposal. Returns the stored proposal. */
  create(input: CreateEntityProposalInput): EntityProposal | Promise<EntityProposal>;

  /** Get a proposal by ID. Returns null if not found. */
  get(proposalId: string): EntityProposal | null | Promise<EntityProposal | null>;

  /** List pending proposals for a user (for Hub aggregation). */
  listPending(userId: string, limit?: number): EntityProposal[] | Promise<EntityProposal[]>;

  /** Owner-scoped exact entity binding used by the original-memory detail surface. */
  listByTarget(userId: string, entityId: string, limit?: number): EntityProposal[] | Promise<EntityProposal[]>;

  /** Idempotency: cached proposalId for (userId, clientRequestId). */
  getDedupProposalId(userId: string, clientRequestId: string): string | null | Promise<string | null>;
  /** Idempotency: atomically reserve (userId, clientRequestId) → proposalId. */
  reserveDedup(userId: string, clientRequestId: string, proposalId: string): string | Promise<string>;
  /** Release a dedup reservation (used on create/publish failure). */
  releaseDedup(userId: string, clientRequestId: string, expectedProposalId: string): void | Promise<void>;

  /** List settled (approved/rejected) proposals for history view. Newest first. */
  listSettledPage?(
    owner: string,
    options: SettledHistoryPageOptions,
  ): SettledHistorySourcePage<EntityProposal> | Promise<SettledHistorySourcePage<EntityProposal>>;
  listSettledByUser(userId: string, limit?: number): EntityProposal[] | Promise<EntityProposal[]>;

  /** CAS pending → approved. Returns updated proposal, or null if not pending. */
  markApproved(
    proposalId: string,
    approvedBy: string,
    attempt?: EntityProposalApprovalAttempt,
  ): EntityProposal | null | Promise<EntityProposal | null>;
  getApprovalAttempt(
    proposalId: string,
  ): EntityProposalApprovalAttempt | null | Promise<EntityProposalApprovalAttempt | null>;
  finishApprovalAttempt(proposalId: string, expected: EntityProposalApprovalAttempt): boolean | Promise<boolean>;

  /** CAS pending → rejected. Returns updated proposal, or null if not pending. */
  markRejected(
    proposalId: string,
    rejectedBy: string,
    rejectionReason?: string,
  ): EntityProposal | null | Promise<EntityProposal | null>;

  /**
   * Rollback: revert approved → pending (used when post-approve entity upsert fails).
   * Returns true if reverted, false if proposal not found or not in approved state.
   */
  revertToPending(proposalId: string, expected?: EntityProposalApprovalAttempt): boolean | Promise<boolean>;
}

const DEFAULT_LIST_LIMIT = 100;

/** In-memory implementation for tests and single-process dev. */
export class InMemoryEntityProposalStore implements IEntityProposalStore, ApprovalPublicationStore {
  private readonly historyIndex = new InMemorySettledIndex();
  private readonly approvalAttempts = new Map<string, EntityProposalApprovalAttempt>();

  /** Keep only derived ordering refs; original snapshots and mutation semantics remain unchanged. */
  private indexedSnapshot(record: EntityProposal): EntityProposal {
    this.historyIndex.update(
      record.ownerUserId,
      record.proposalId,
      ['approved', 'rejected'].includes(record.status) ? (record.approvedAt ?? record.rejectedAt ?? 0) : null,
    );
    return clone(record);
  }

  async listSettledPage(
    owner: string,
    options: SettledHistoryPageOptions,
  ): Promise<SettledHistorySourcePage<EntityProposal>> {
    return this.historyIndex.page(owner, options, async (id) => {
      const record = this.proposals.get(id);
      return record && record.ownerUserId === owner && ['approved', 'rejected'].includes(record.status)
        ? this.indexedSnapshot(record)
        : null;
    });
  }

  private readonly proposals = new Map<string, EntityProposal>();
  private readonly dedupIndex = new Map<string, string>(); // "userId:clientRequestId" → proposalId
  private nextId = 1;

  create(input: CreateEntityProposalInput): EntityProposal {
    const now = Date.now();
    const proposalId = input.proposalId ?? `ep-${this.nextId++}`;
    const proposal: EntityProposal = {
      proposalId,
      status: 'pending',
      entityId: input.entityId,
      entityType: input.entityType as EntityProposal['entityType'],
      canonicalName: input.canonicalName,
      aliases: [...input.aliases],
      stance: input.stance,
      visibilityScope: input.visibilityScope,
      provenance: input.provenance.map((p) => ({ ...p })),
      rationale: input.rationale,
      sourceThreadId: input.sourceThreadId,
      sourceCatId: input.sourceCatId,
      ownerUserId: input.ownerUserId,
      clientRequestId: input.clientRequestId,
      approvalOriginRef: input.approvalOriginRef,
      createdAt: now,
      publication: { state: 'staged', stagedAt: now },
    };
    this.proposals.set(proposalId, proposal);
    return this.indexedSnapshot(proposal);
  }

  get(proposalId: string): EntityProposal | null {
    const found = this.proposals.get(proposalId);
    return found ? this.indexedSnapshot(found) : null;
  }

  listPending(userId: string, limit: number = DEFAULT_LIST_LIMIT): EntityProposal[] {
    return this.collect((p) => p.ownerUserId === userId && p.status === 'pending', limit);
  }

  listByTarget(userId: string, entityId: string, limit: number = DEFAULT_LIST_LIMIT): EntityProposal[] {
    return this.collect((p) => p.ownerUserId === userId && p.entityId === entityId, limit);
  }

  listSettledByUser(userId: string, limit: number = DEFAULT_LIST_LIMIT): EntityProposal[] {
    return this.collect(
      (p) => p.ownerUserId === userId && (p.status === 'approved' || p.status === 'rejected'),
      limit,
      (a, b) => (b.approvedAt ?? b.rejectedAt ?? 0) - (a.approvedAt ?? a.rejectedAt ?? 0),
    );
  }

  getApprovalAttempt(proposalId: string): EntityProposalApprovalAttempt | null {
    const attempt = this.approvalAttempts.get(proposalId);
    return attempt ? { ...attempt } : null;
  }

  markApproved(proposalId: string, approvedBy: string, attempt?: EntityProposalApprovalAttempt): EntityProposal | null {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || proposal.status !== 'pending') return null;
    proposal.status = 'approved';
    proposal.approvedBy = approvedBy;
    proposal.approvedAt = attempt?.decidedAt ?? Date.now();
    if (attempt) this.approvalAttempts.set(proposalId, { ...attempt });
    return this.indexedSnapshot(proposal);
  }

  finishApprovalAttempt(proposalId: string, expected: EntityProposalApprovalAttempt): boolean {
    const attempt = this.approvalAttempts.get(proposalId);
    return (
      attempt?.decidedAt === expected.decidedAt &&
      attempt.fingerprint === expected.fingerprint &&
      this.approvalAttempts.delete(proposalId)
    );
  }

  markRejected(proposalId: string, rejectedBy: string, rejectionReason?: string): EntityProposal | null {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || proposal.status !== 'pending') return null;
    proposal.status = 'rejected';
    proposal.rejectedBy = rejectedBy;
    proposal.rejectedAt = Date.now();
    if (rejectionReason) proposal.rejectionReason = rejectionReason;
    return this.indexedSnapshot(proposal);
  }

  revertToPending(proposalId: string, expected?: EntityProposalApprovalAttempt): boolean {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || proposal.status !== 'approved') return false;
    const attempt = this.approvalAttempts.get(proposalId);
    if (expected && (attempt?.decidedAt !== expected.decidedAt || attempt.fingerprint !== expected.fingerprint))
      return false;
    this.approvalAttempts.delete(proposalId);
    proposal.status = 'pending';
    delete proposal.approvedBy;
    delete proposal.approvedAt;
    this.indexedSnapshot(proposal);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Idempotency (R4 P1-1: explicit clientRequestId dedup)
  // ---------------------------------------------------------------------------

  getDedupProposalId(userId: string, clientRequestId: string): string | null {
    return this.dedupIndex.get(`${userId}:${clientRequestId}`) ?? null;
  }

  reserveDedup(userId: string, clientRequestId: string, proposalId: string): string {
    const key = `${userId}:${clientRequestId}`;
    const existing = this.dedupIndex.get(key);
    if (existing) return existing;
    this.dedupIndex.set(key, proposalId);
    return proposalId;
  }

  releaseDedup(userId: string, clientRequestId: string, expectedProposalId: string): void {
    const key = `${userId}:${clientRequestId}`;
    if (this.dedupIndex.get(key) === expectedProposalId && !this.proposals.has(expectedProposalId)) {
      this.dedupIndex.delete(key);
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
      canonicalProposalId: p.proposalId,
      sourceFeatureId: 'F260',
      ownerUserId: p.ownerUserId,
      requesterCatId: p.sourceCatId,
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
      this.releaseDedup(p.ownerUserId, p.clientRequestId, p.proposalId);
    }
  }

  private collect(
    predicate: (p: EntityProposal) => boolean,
    limit: number,
    sort: (a: EntityProposal, b: EntityProposal) => number = (a, b) => b.createdAt - a.createdAt,
  ): EntityProposal[] {
    const result: EntityProposal[] = [];
    for (const proposal of this.proposals.values()) {
      if (predicate(proposal)) result.push(this.indexedSnapshot(proposal));
    }
    result.sort(sort);
    return result.slice(0, Math.max(0, limit));
  }
}

function clone(proposal: EntityProposal): EntityProposal {
  return {
    ...proposal,
    aliases: [...proposal.aliases],
    provenance: proposal.provenance.map((p: EntityProposalProvenance) => ({ ...p })),
    ...(proposal.approvalOriginRef ? { approvalOriginRef: { ...proposal.approvalOriginRef } } : {}),
  };
}
