/**
 * F231 Phase C Task3: approveProfileUpdate service.
 *
 * The decision route's approve critical section, extracted as a DI-testable service so the hard
 * parts — per-target lock serialization, the P1-1 crash-recovery commit pipeline, and the P1-2
 * optimistic-lock state machine — can be unit-tested by injecting the store, lock, and file
 * plugin writer (no Fastify needed).
 *
 * Critical section (ALL under a per-target lock keyed on targetPath, released in `finally` — INV-9):
 *   acquire lock(targetPath)
 *     → re-read proposal (state may have drifted while we waited for the lock)
 *     → if pending: claimForApproval (CAS pending→approving — INV-3)
 *     → commit pipeline (idempotent; skips already-checkpointed steps — P1-1):
 *         !writtenPath    → plugin approval content (checks revision — INV-8) → checkpoint
 *         !provenancePath → plugin approval provenance (deterministic path — INV-7) → checkpoint
 *         → finalizeApproval (CAS approving→approved)
 *   release()  (finally)
 *
 * Error split:
 *   - primer write fails (nothing committed yet) → rollbackClaim → pending  (ADV-3 / INV-8 stale)
 *   - provenance write fails (primer already written + checkpointed) → STAY `approving` so a later
 *     approve resumes via recovery; do NOT roll back (would orphan the already-changed primer).
 *
 * Lock scope: process-level (same as SessionMutex / F118). AC-C1 runs a single API process; a
 * multi-process deployment would need a distributed lock (out of AC-C1 scope).
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProfileUpdateProposal } from '@cat-cafe/shared';
import { renderUserCapsuleSection } from '@cat-cafe/shared/profile-contract';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import {
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../../../plugin/host-surface/memory/memory-plugin-host.js';
import type { SessionMutex } from '../agents/invocation/SessionMutex.js';
import type { IProfileUpdateProposalStore } from '../stores/ports/ProfileUpdateProposalStore.js';
import type { FileProfileRepository } from './ProfileRepository.js';
import {
  ProfileApprovalRefused,
  type ProfileApprovalWriter,
  writeProfileApprovalStep,
} from './write-profile-approval-step.js';
import {
  atomicWriteUtf8,
  hashContent,
  provenancePathFor,
  StaleProfileUpdateError,
  writeProfileProvenance,
  writeProfileTarget,
} from './writeProfileUpdate.js';

export type ApproveFailureReason =
  | 'not_found'
  | 'rejected'
  | 'claim_lost'
  | 'stale_hash'
  | 'write_failed'
  | 'provider_unavailable';

export type ApproveProfileUpdateResult =
  | { ok: true; proposal: ProfileUpdateProposal; recovered: boolean; revision: string; targetLayer: string }
  | {
      ok: false;
      reason: ApproveFailureReason;
      error?: string;
      proposal?: ProfileUpdateProposal;
      profileWriteUncertain?: boolean;
    };

export interface ApproveProfileUpdateDeps {
  store: IProfileUpdateProposalStore;
  lock: SessionMutex;
  repository: FileProfileRepository;
  hostMemory?: Pick<MemoryPluginHost, 'canUseHostMemory' | 'runHostMemory'>;
  approveCapsule?: ProfileApprovalWriter;
  approveCorpus?: ProfileApprovalWriter;
  approvePrimer?: (
    owner: string,
    relationshipKey: string,
    input: Parameters<ProfileApprovalWriter>[1],
  ) => ReturnType<ProfileApprovalWriter>;
}

export async function approveProfileUpdate(
  proposalId: string,
  approvedBy: string,
  deps: ApproveProfileUpdateDeps,
  signal?: AbortSignal,
): Promise<ApproveProfileUpdateResult> {
  const { store, lock, repository } = deps;

  // Peek to resolve the lock key (targetPath) and fast-fail terminal states before contending.
  const peek = await store.get(proposalId);
  if (!peek) return { ok: false, reason: 'not_found' };
  if (peek.status === 'approved') {
    return {
      ok: true,
      proposal: peek,
      recovered: false,
      revision: profileRevisionOf(peek.afterContent),
      targetLayer: peek.targetLayer,
    };
  }
  if (peek.status === 'rejected') return { ok: false, reason: 'rejected', proposal: peek };

  // Every writer shares its canonical target lock; only primers need a relationship identity.
  let providerWriter: ProfileApprovalWriter | undefined;
  let lockKey: string;
  try {
    if (peek.targetLayer === 'primer') {
      const scope = repository.scopeForPinnedPrimerTarget(peek.createdBy, peek.sourceCatId, peek.targetPath);
      const { approvePrimer } = deps;
      if (approvePrimer) providerWriter = (owner, input) => approvePrimer(owner, scope.relationshipKey, input);
      lockKey = repository.resolvePrimerTarget(scope, peek.targetPath);
    } else {
      providerWriter = peek.targetLayer === 'capsule' ? deps.approveCapsule : deps.approveCorpus;
      lockKey =
        peek.targetLayer === 'capsule'
          ? repository.resolveCapsuleTarget(peek.createdBy, peek.targetPath)
          : repository.resolveCorpusTarget(peek.createdBy, peek.targetPath);
    }
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: errMessage(err), proposal: peek };
  }
  const profileDir = repository.profileDir(peek.createdBy);
  const release = await lock.acquire(lockKey, signal);
  try {
    // Re-read inside the lock — another holder may have settled it while we waited.
    let proposal = await store.get(proposalId);
    if (!proposal) return { ok: false, reason: 'not_found' };
    if (proposal.status === 'approved') {
      return {
        ok: true,
        proposal,
        recovered: false,
        revision: profileRevisionOf(proposal.afterContent),
        targetLayer: proposal.targetLayer,
      };
    }
    if (proposal.status === 'rejected') return { ok: false, reason: 'rejected', proposal };

    // Normal path: pending → approving (CAS). If already `approving`, it's crash recovery —
    // resume from checkpoints without re-claiming.
    let recovered = false;
    if (proposal.status === 'pending') {
      const claimed = await store.claimForApproval(proposalId, approvedBy);
      if (!claimed) return { ok: false, reason: 'claim_lost' };
      proposal = claimed;
    } else {
      recovered = true; // status === 'approving' → resuming a prior partial commit
    }

    const writeStep = (current: ProfileUpdateProposal, step: 'content' | 'provenance') => {
      const host = deps.hostMemory;
      if (!host?.canUseHostMemory()) return writeProfileApprovalStep(providerWriter, current, step, recovered);
      return host.runHostMemory(() => {
        if (step === 'provenance') {
          writeProfileProvenance(current, profileDir);
          return;
        }
        if (current.targetLayer !== 'capsule') {
          writeProfileTarget(current, lockKey, { allowAlreadyApplied: recovered });
          return;
        }
        if (!renderUserCapsuleSection(current.afterContent)) throw new ProfileApprovalRefused('invalid_content');
        const body = repository.readCapsule(current.createdBy)?.content ?? '';
        if (hashContent(body) !== current.baseContentHash) {
          if (recovered && body === current.afterContent) return;
          throw new ProfileApprovalRefused('stale_revision');
        }
        const target = repository.capsuleWritePath(current.createdBy);
        mkdirSync(dirname(target), { recursive: true });
        atomicWriteUtf8(target, current.afterContent);
      });
    };

    // ── Commit pipeline (idempotent; skips already-checkpointed steps — P1-1) ──
    if (!proposal.writtenPath) {
      let writtenPath = lockKey;
      try {
        await writeStep(proposal, 'content');
        if (proposal.targetLayer === 'capsule') writtenPath = repository.capsuleWritePath(proposal.createdBy);
      } catch (err) {
        // Primer not committed → safe to roll back to pending (ADV-3 / INV-8 stale).
        if (err instanceof MemoryProviderCallError) {
          if (!recovered && err.effect === 'not_started') await store.rollbackClaim(proposalId);
          return {
            ok: false,
            reason: 'provider_unavailable',
            proposal,
            profileWriteUncertain: err.effect === 'unknown',
          };
        }
        await store.rollbackClaim(proposalId);
        if (
          err instanceof StaleProfileUpdateError ||
          (err instanceof ProfileApprovalRefused && err.outcome === 'stale_revision')
        ) {
          return { ok: false, reason: 'stale_hash', error: err.message };
        }
        return { ok: false, reason: 'write_failed', error: errMessage(err) };
      }
      try {
        proposal = (await store.recordCheckpoint(proposalId, { writtenPath })) ?? { ...proposal, writtenPath };
      } catch (err) {
        // Primer is already committed on disk. Return the committed path so the route can clear
        // L0 cache, and leave the store in `approving` for exact-content recovery on retry.
        return { ok: false, reason: 'write_failed', error: errMessage(err), proposal: { ...proposal, writtenPath } };
      }
    }

    if (!proposal.provenancePath) {
      const provenancePath = provenancePathFor(profileDir, proposal);
      try {
        await writeStep(proposal, 'provenance');
      } catch (err) {
        if (err instanceof MemoryProviderCallError) return { ok: false, reason: 'provider_unavailable', proposal };
        // Primer already written + checkpointed. Do NOT roll back (would orphan the changed
        // primer); stay `approving` so a later approve resumes provenance via recovery.
        return { ok: false, reason: 'write_failed', error: errMessage(err), proposal };
      }
      try {
        proposal = (await store.recordCheckpoint(proposalId, { provenancePath })) ?? { ...proposal, provenancePath };
      } catch (err) {
        return { ok: false, reason: 'write_failed', error: errMessage(err), proposal: { ...proposal, provenancePath } };
      }
    }

    let finalized: ProfileUpdateProposal | null;
    try {
      finalized = await store.finalizeApproval(proposalId);
    } catch (err) {
      return { ok: false, reason: 'write_failed', error: errMessage(err), proposal };
    }
    if (!finalized) return { ok: false, reason: 'claim_lost', proposal };
    return {
      ok: true,
      proposal: finalized,
      recovered,
      revision: profileRevisionOf(finalized.afterContent),
      targetLayer: finalized.targetLayer,
    };
  } finally {
    release();
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
