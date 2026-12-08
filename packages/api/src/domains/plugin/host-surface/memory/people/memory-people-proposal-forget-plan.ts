import { isDeepStrictEqual } from 'node:util';
import { buildHumanDispositionLedgerReceipt, personMemorySuppressionTokenSchema } from '@cat-cafe/shared';
import type { PeopleProposalForgetFinish } from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { HumanDispositionKeys } from '../../../../human-disposition/human-disposition-keys.js';
import { DeferredPersonMemoryReceiptKeys } from '../../../../memory/deferred-person-memory-redis-contract.js';
import {
  loadDeferredReceiptSnapshotsForCandidates,
  planDeferredReceiptSnapshots,
} from '../../../../memory/people/person-memory-deferred-forget.js';
import { personMemoryProposalLineageMarker } from '../../../../memory/people/person-memory-delta-lineage.js';
import type { PersonMemoryCandidateSnapshot } from '../../../../memory/people/person-memory-disposition-forget.js';
import {
  parseProposalDispositionDecisionReceiptLocator,
  parseProposalDispositionLineageBinding,
  parseProposalDispositionLineageHandleLocator,
} from '../../../../memory/people/person-memory-disposition-records.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import {
  loadProposalForgetLineage,
  proposalForgetRevision,
  readProposalForgetCandidate,
} from '../../../../memory/people/person-memory-proposal-forget-scope.js';
import { PersonMemoryRedisPlan } from '../../../../memory/people/person-memory-redis-plan.js';

function planDisposition(
  plan: PersonMemoryRedisPlan,
  owner: string,
  rootId: string,
  closure: Map<string, PersonMemoryCandidateSnapshot>,
  snapshot: PeopleProposalForgetFinish['disposition'],
) {
  const candidates = [...closure.values()].map(({ candidate }) => candidate);
  const terminal = candidates.at(-1);
  const key = PersonMemoryKeys.dispositionLineageBinding(owner, rootId);
  const bound = candidates.filter(
    (candidate) => candidate.dispositionLineageBindingKey || candidate.humanDispositionLedgerEntry,
  );
  if (!snapshot) return bound.length === 0;
  if (
    bound.length !== 1 ||
    bound[0] !== terminal ||
    !terminal?.humanDispositionLedgerEntry ||
    terminal.dispositionLineageBindingKey !== key
  )
    return false;

  const candidateKey = PersonMemoryKeys.candidate(owner, terminal.candidateId);
  const binding = parseProposalDispositionLineageBinding(snapshot.bindingRaw);
  const lineage = parseProposalDispositionLineageHandleLocator(snapshot.lineageRaw);
  const decision = parseProposalDispositionDecisionReceiptLocator(snapshot.decisionRaw);
  const receipt = buildHumanDispositionLedgerReceipt(terminal.humanDispositionLedgerEntry);
  if (
    !binding ||
    binding.ownerUserId !== owner ||
    binding.rootCandidateId !== rootId ||
    binding.currentCandidateId !== terminal.candidateId ||
    binding.opaqueLineageHandle !== snapshot.lineageRef ||
    binding.latestDecisionReceiptHandle !== receipt.sourceRef ||
    lineage?.bindingKey !== key ||
    lineage.rootCandidateId !== rootId ||
    decision?.bindingKey !== key ||
    decision.rootCandidateId !== rootId ||
    decision.candidateKey !== candidateKey ||
    receipt.sourceRef !== snapshot.decisionRef ||
    receipt.subjectRef !== snapshot.subjectRef ||
    JSON.stringify(receipt) !== snapshot.receiptRaw ||
    String(receipt.decidedAt) !== snapshot.score
  )
    return false;

  const lineageKey = PersonMemoryKeys.dispositionLineageHandleLocator(owner, snapshot.lineageRef);
  const decisionKey = PersonMemoryKeys.dispositionDecisionReceiptLocator(owner, receipt.sourceRef);
  const receipts = HumanDispositionKeys.receipts(owner);
  const episodes = HumanDispositionKeys.episodes(owner);
  const subject = HumanDispositionKeys.subject(owner, receipt.subjectRef);
  plan.expect(key, snapshot.bindingRaw);
  plan.expect(lineageKey, snapshot.lineageRaw);
  plan.expect(decisionKey, snapshot.decisionRaw);
  plan.expectHashField(receipts, receipt.sourceRef, snapshot.receiptRaw);
  plan.expectZScore(episodes, receipt.sourceRef, snapshot.score);
  plan.expectZScore(subject, receipt.sourceRef, snapshot.score);
  plan.del(key, 'string');
  plan.del(lineageKey, 'string');
  plan.del(decisionKey, 'string');
  plan.hdel(receipts, receipt.sourceRef);
  plan.zrem(episodes, receipt.sourceRef);
  plan.zrem(subject, receipt.sourceRef);
  return true;
}

/** Verify the exact Worker snapshot before deriving the existing fixed storage plan. */
export async function buildProposalForgetPlan(args: {
  redis: Redis;
  owner: string;
  input: PeopleProposalForgetFinish;
  expectedRevision?: string;
  fenceKey: string;
  receiptKey: string;
}) {
  const { redis, owner, input, expectedRevision, fenceKey, receiptKey } = args;
  const exact = await readProposalForgetCandidate(redis, owner, input.proposalId);
  if (!exact) return null;
  const closure = await loadProposalForgetLineage(redis, owner, exact);
  if (
    typeof closure === 'string' ||
    closure.keys().next().value !== input.rootProposalId ||
    closure.size !== input.lineage.length ||
    (expectedRevision && expectedRevision !== proposalForgetRevision(closure))
  )
    return null;

  const plan = new PersonMemoryRedisPlan([fenceKey, receiptKey]);
  if (!planDisposition(plan, owner, input.rootProposalId, closure, input.disposition)) return null;
  const deferred = await loadDeferredReceiptSnapshotsForCandidates(redis, owner, closure);
  if (
    deferred.size !== input.deferred.length ||
    new Set(input.deferred.map(({ receiptId }) => receiptId)).size !== deferred.size
  )
    return null;
  for (const source of input.deferred) {
    const stored = deferred.get(source.receiptId);
    if (
      !stored ||
      stored.raw !== source.raw ||
      stored.receipt.dedupeHash !== source.dedupeHash ||
      stored.receipt.proposalId !== source.proposalId ||
      !isDeepStrictEqual(stored.receipt.registryBinding, source.binding) ||
      (source.proposalId && !closure.has(source.proposalId))
    )
      return null;
  }
  planDeferredReceiptSnapshots(plan, owner, deferred);

  for (const [[id, { candidate, raw }], member] of [...closure].map(
    (entry, index) => [entry, input.lineage[index]] as const,
  )) {
    if (
      !member ||
      member.proposalId !== id ||
      member.raw !== raw ||
      member.deltaFingerprint !== (candidate.deferredReceiptId ? undefined : candidate.deltaFingerprint)
    )
      return null;
    const candidateKey = PersonMemoryKeys.candidate(owner, id);
    const ownerKey = PersonMemoryKeys.candidateOwner(id);
    const personKey = PersonMemoryKeys.candidatePerson(owner, id);
    const suppressionKey = PersonMemoryKeys.suppression(owner, id);
    plan.expect(candidateKey, raw);
    plan.expect(ownerKey, owner);
    plan.expect(personKey, '');
    plan.expect(suppressionKey, member.suppression?.raw ?? '');
    plan.zrem(PersonMemoryKeys.pending(owner), id);
    plan.zrem(PersonMemoryKeys.settled(owner), id);
    plan.del(candidateKey, 'string');
    plan.del(ownerKey, 'string');
    plan.del(personKey, 'string');

    if (member.suppression) {
      const token = personMemorySuppressionTokenSchema.parse(JSON.parse(member.suppression.raw));
      if (
        token.ownerUserId !== owner ||
        token.candidateId !== id ||
        !isDeepStrictEqual(token.subjectRefs, member.suppression.subjectRefs)
      )
        return null;
      for (const subjectRef of token.subjectRefs) {
        plan.srem(PersonMemoryKeys.suppressionSubject(owner, subjectRef), id);
      }
    }
    plan.del(suppressionKey, 'string');
    plan.del(PersonMemoryKeys.candidateDecisions(owner, id), 'set');
    if (member.deltaFingerprint) {
      const dedupeKey = DeferredPersonMemoryReceiptKeys.dedupe(owner, member.deltaFingerprint);
      plan.expect(dedupeKey, personMemoryProposalLineageMarker(id));
      plan.del(dedupeKey, 'string');
    }
    if (candidate.deferredReceiptId && !deferred.has(candidate.deferredReceiptId))
      plan.expect(DeferredPersonMemoryReceiptKeys.receipt(owner, candidate.deferredReceiptId), '');
  }
  return plan;
}
