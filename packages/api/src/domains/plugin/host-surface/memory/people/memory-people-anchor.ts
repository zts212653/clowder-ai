import { isDeepStrictEqual } from 'node:util';
import type { PeoplePublicationAnchorMutation } from '@clowder-ai/plugin-memory-contract/people';
import type { StoredPersonMemoryCandidate } from '../../../../memory/people/PersonMemoryStore.js';
import {
  COMMIT_DISPOSITION_REPLACEMENT_ENVELOPE_LUA,
  COMMIT_DISPOSITION_ROOT_ENVELOPE_LUA,
} from '../../../../memory/people/person-memory-disposition-anchor-lua.js';
import { PERSON_MEMORY_DISPOSITION_PREFLIGHT_LUA } from '../../../../memory/people/person-memory-disposition-lua-preflight.js';
import {
  parseDispositionLineageBinding,
  parseDispositionLineageHandleLocator,
} from '../../../../memory/people/person-memory-disposition-records.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import {
  COMMIT_CANDIDATE_ENVELOPE_LUA,
  COMMIT_REPLACEMENT_ENVELOPE_LUA,
} from '../../../../memory/people/person-memory-lua.js';
import { parseStoredCandidate } from '../../../../memory/people/person-memory-records.js';

const commitReplacement =
  PERSON_MEMORY_DISPOSITION_PREFLIGHT_LUA +
  [
    "if not allowed_type(KEYS[1], 'string') or not allowed_type(KEYS[2], 'zset')",
    "  or not allowed_type(KEYS[3], 'string') then return 'TYPE_CONFLICT' end",
    "if redis.call('GET', KEYS[1]) ~= ARGV[6] or redis.call('GET', KEYS[3]) ~= ARGV[7] then return 'CONFLICT' end",
  ].join('\n') +
  '\n' +
  COMMIT_REPLACEMENT_ENVELOPE_LUA;

export function planMemoryPeopleAnchor(input: {
  candidate: StoredPersonMemoryCandidate;
  anchored: StoredPersonMemoryCandidate;
  presentedAt: number;
  raw: string;
  anchoredRaw: string;
  mutation?: PeoplePublicationAnchorMutation;
}) {
  const { candidate, anchored, presentedAt, raw, anchoredRaw, mutation } = input;
  const { ownerUserId: owner, candidateId: proposalId, targetPersonId: personId, replacesProposalId } = candidate;
  if (anchored.targetPersonId !== personId || anchored.replacesProposalId !== replacesProposalId) return null;

  const candidateKey = PersonMemoryKeys.candidate(owner, proposalId);
  const pending = PersonMemoryKeys.pending(owner);
  const fence = personId ? PersonMemoryKeys.forgetFence(owner, personId) : candidateKey;
  const at = String(presentedAt);
  if (!mutation) {
    if (replacesProposalId || anchored.dispositionLineageBindingKey !== candidate.dispositionLineageBindingKey)
      return null;
    return {
      script: COMMIT_CANDIDATE_ENVELOPE_LUA,
      keys: personId ? [candidateKey, pending, fence] : [candidateKey, pending],
      args: [anchoredRaw, at, proposalId, raw],
    };
  }

  if (mutation.kind === 'deferred') return null;
  if (mutation.kind === 'person_lineage_root' && replacesProposalId) return null;
  const originalKey = replacesProposalId ? PersonMemoryKeys.candidate(owner, replacesProposalId) : candidateKey;
  const original = 'expectedOriginalRaw' in mutation ? parseStoredCandidate(mutation.expectedOriginalRaw) : null;
  if ('expectedOriginalRaw' in mutation) {
    const withdrawn = parseStoredCandidate(mutation.withdrawnOriginalRaw);
    if (
      !original ||
      original.ownerUserId !== owner ||
      original.candidateId !== replacesProposalId ||
      original.candidateId !== mutation.originalProposalId ||
      original.publication.state !== 'anchored' ||
      !withdrawn ||
      withdrawn.ownerUserId !== owner ||
      withdrawn.candidateId !== original.candidateId ||
      withdrawn.state !== 'withdrawn' ||
      withdrawn.closedAt !== presentedAt ||
      withdrawn.replacedByProposalId !== proposalId ||
      !isDeepStrictEqual(withdrawn.publication, original.publication)
    )
      return null;
  }

  if (mutation.kind === 'replacement') {
    if (anchored.dispositionLineageBindingKey !== candidate.dispositionLineageBindingKey) return null;
    const originalPersonId = original?.materializedPersonId ?? original?.targetPersonId;
    return {
      script: commitReplacement,
      keys: [
        candidateKey,
        pending,
        originalKey,
        personId ? fence : '',
        originalPersonId ? PersonMemoryKeys.forgetFence(owner, originalPersonId) : '',
        PersonMemoryKeys.settled(owner),
      ],
      args: [
        anchoredRaw,
        at,
        proposalId,
        mutation.withdrawnOriginalRaw,
        mutation.originalProposalId,
        raw,
        mutation.expectedOriginalRaw,
      ],
    };
  }

  if (!personId || personId !== mutation.personId) return null;
  const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, mutation.rootProposalId);
  const locatorKey = PersonMemoryKeys.dispositionLineageHandleLocator(owner, mutation.opaqueLineageHandle);
  const binding = parseDispositionLineageBinding(mutation.bindingRaw);
  const locator = parseDispositionLineageHandleLocator(mutation.locatorRaw);
  if (
    !binding ||
    binding.ownerUserId !== owner ||
    binding.closurePersonId !== personId ||
    binding.rootCandidateId !== mutation.rootProposalId ||
    binding.currentCandidateId !== proposalId ||
    binding.opaqueLineageHandle !== mutation.opaqueLineageHandle ||
    binding.latestDecisionReceiptHandle ||
    !locator ||
    locator.bindingKey !== bindingKey ||
    locator.closurePersonId !== personId ||
    anchored.dispositionLineageBindingKey !== bindingKey
  )
    return null;
  const artifacts = PersonMemoryKeys.personArtifacts(owner, personId);
  const targets = PersonMemoryKeys.targetCandidates(owner, personId);
  if (mutation.kind === 'person_lineage_root') {
    if (mutation.rootProposalId !== proposalId) return null;
    return {
      script: COMMIT_DISPOSITION_ROOT_ENVELOPE_LUA,
      keys: [candidateKey, pending, fence, bindingKey, locatorKey, artifacts, targets],
      args: [raw, anchoredRaw, at, proposalId, mutation.bindingRaw, mutation.locatorRaw, bindingKey, locatorKey],
    };
  }

  const previous = parseDispositionLineageBinding(mutation.previousBindingRaw);
  if (
    original?.dispositionLineageBindingKey !== bindingKey ||
    !previous ||
    previous.rootCandidateId !== mutation.rootProposalId ||
    previous.ownerUserId !== owner ||
    previous.closurePersonId !== personId ||
    previous.opaqueLineageHandle !== mutation.opaqueLineageHandle ||
    previous.currentCandidateId !== mutation.originalProposalId
  )
    return null;
  return {
    script: COMMIT_DISPOSITION_REPLACEMENT_ENVELOPE_LUA,
    keys: [
      candidateKey,
      pending,
      originalKey,
      fence,
      bindingKey,
      locatorKey,
      artifacts,
      targets,
      PersonMemoryKeys.settled(owner),
    ],
    args: [
      raw,
      mutation.expectedOriginalRaw,
      anchoredRaw,
      mutation.withdrawnOriginalRaw,
      at,
      proposalId,
      mutation.originalProposalId,
      mutation.previousBindingRaw,
      mutation.bindingRaw,
      mutation.locatorRaw,
    ],
  };
}
