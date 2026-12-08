import { isDeepStrictEqual } from 'node:util';
import type { DeferredPersonMemoryReceipt } from '@cat-cafe/shared';
import type { PeoplePublicationMutation } from '@clowder-ai/plugin-memory-contract/people';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import type { StoredPersonMemoryCandidate } from '../../../../memory/people/PersonMemoryStore.js';
import {
  deferredReceiptLineageMarker,
  personMemoryProposalLineageMarker,
} from '../../../../memory/people/person-memory-delta-lineage.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import {
  COMMIT_DEFERRED_CANDIDATE_ENVELOPE_LUA,
  RENEW_DEFERRED_CANDIDATE_CLAIM_LUA,
} from '../../../../memory/people/person-memory-lua.js';
import { parseStoredCandidate } from '../../../../memory/people/person-memory-records.js';

const commitDeferred =
  [
    "if redis.call('GET', KEYS[1]) ~= ARGV[12] then return 'CONFLICT' end",
    "local deferredRaw = redis.call('GET', KEYS[4])",
    "if not deferredRaw then return 'NOT_AVAILABLE' end",
    'local deferred = cjson.decode(deferredRaw)',
    "if deferred.ownerUserId ~= ARGV[13] or tonumber(deferred.claimUntil or 0) <= tonumber(ARGV[14]) then return 'CONFLICT' end",
    'if not deferred.registryBinding or deferred.registryBinding.kind ~= ARGV[15]',
    "  or deferred.registryBinding.ref ~= ARGV[16] then return 'CONFLICT' end",
  ].join('\n') +
  '\n' +
  COMMIT_DEFERRED_CANDIDATE_ENVELOPE_LUA;

export function planDeferredPeoplePublication(input: {
  request: Extract<PeoplePublicationMutation, { kind: 'renew_deferred' | 'anchor' }>;
  candidate: StoredPersonMemoryCandidate;
  receipt: DeferredPersonMemoryReceipt;
  presentedAt?: number;
}) {
  const { request, candidate, receipt } = input;
  const { ownerUserId: owner, candidateId: proposalId, targetPersonId: personId } = candidate;
  const { receiptId, claimId, dedupeHash: fingerprint, processorInvocationId, registryBinding } = receipt;
  if (
    candidate.deferredReceiptId !== receiptId ||
    candidate.deltaFingerprint !== fingerprint ||
    receipt.ownerUserId !== owner ||
    !claimId ||
    !processorInvocationId ||
    !registryBinding
  )
    return null;
  const candidateKey = PersonMemoryKeys.candidate(owner, proposalId);
  const receiptKey = DeferredPersonMemoryReceiptKeys.receipt(owner, receiptId);
  const fence = personId ? PersonMemoryKeys.forgetFence(owner, personId) : candidateKey;
  const hasPerson = personId ? '1' : '0';
  const now = Date.now();
  if (request.kind === 'renew_deferred') {
    if (
      request.receiptId !== receiptId ||
      request.nextClaimId !== claimId ||
      request.fingerprint !== fingerprint ||
      request.processorInvocationId !== processorInvocationId ||
      request.previousClaimId !== candidate.deferredReceiptClaimId ||
      !isDeepStrictEqual(parseStoredCandidate(request.renewedCandidateRaw), {
        ...candidate,
        deferredReceiptClaimId: claimId,
        deferredReceiptProcessorInvocationId: processorInvocationId,
      })
    )
      return null;
    return {
      script: RENEW_DEFERRED_CANDIDATE_CLAIM_LUA,
      keys: [candidateKey, receiptKey, fence],
      args: [
        owner,
        proposalId,
        receiptId,
        request.previousClaimId,
        claimId,
        fingerprint,
        String(now),
        request.expectedCandidateRaw,
        request.renewedCandidateRaw,
        hasPerson,
        processorInvocationId,
      ],
    };
  }

  const { mutation } = request;
  if (
    mutation?.kind !== 'deferred' ||
    input.presentedAt === undefined ||
    mutation.receiptId !== receiptId ||
    mutation.claimId !== claimId ||
    mutation.fingerprint !== fingerprint ||
    mutation.processorInvocationId !== processorInvocationId ||
    candidate.deferredReceiptClaimId !== claimId ||
    candidate.deferredReceiptProcessorInvocationId !== processorInvocationId ||
    !isDeepStrictEqual(mutation.registryBinding, registryBinding) ||
    !isDeepStrictEqual(mutation.terminalReceipt, {
      receiptId,
      ownerUserId: owner,
      requesterCatId: receipt.requesterCatId,
      dedupeHash: fingerprint,
      state: 'proposed',
      proposalId,
      retention: receipt.retention,
      createdAt: receipt.createdAt,
      updatedAt: input.presentedAt,
    })
  )
    return null;
  return {
    script: commitDeferred,
    keys: [
      candidateKey,
      PersonMemoryKeys.pending(owner),
      fence,
      receiptKey,
      DeferredPersonMemoryReceiptKeys.ready(owner),
      DeferredPersonMemoryReceiptKeys.proposal(owner, proposalId),
      DeferredPersonMemoryReceiptKeys.binding(owner, registryBinding.kind, registryBinding.ref),
      DeferredPersonMemoryReceiptKeys.dedupe(owner, fingerprint),
    ],
    args: [
      request.anchoredCandidateRaw,
      String(input.presentedAt),
      proposalId,
      JSON.stringify(mutation.terminalReceipt),
      receiptId,
      claimId,
      fingerprint,
      deferredReceiptLineageMarker(receiptId),
      personMemoryProposalLineageMarker(proposalId),
      hasPerson,
      processorInvocationId,
      request.expectedCandidateRaw,
      owner,
      String(now),
      registryBinding.kind,
      registryBinding.ref,
    ],
  };
}
