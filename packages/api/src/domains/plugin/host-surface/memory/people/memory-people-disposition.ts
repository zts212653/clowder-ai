import { isDeepStrictEqual } from 'node:util';
import { buildHumanDispositionLedgerReceipt } from '@cat-cafe/shared';
import {
  type MemoryPeopleDispositionPort,
  peopleDispositionBindingReadSchema,
  peopleDispositionLocatorReadSchema,
  peopleDispositionMembershipSchema,
  peopleDispositionSuppressionReadSchema,
  peopleRejectCommitResultSchema,
  peopleRejectCommitSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import { HumanDispositionKeys } from '../../../../human-disposition/human-disposition-keys.js';
import { candidateSubjectRefs } from '../../../../memory/people/person-memory-candidate-registry.js';
import { PERSON_MEMORY_DISPOSITION_PREFLIGHT_LUA } from '../../../../memory/people/person-memory-disposition-lua-preflight.js';
import {
  parseDispositionDecisionReceiptLocator,
  parseDispositionLineageBinding,
  parseDispositionLineageHandleLocator,
  parseProposalDispositionDecisionReceiptLocator,
  parseProposalDispositionLineageBinding,
  parseProposalDispositionLineageHandleLocator,
} from '../../../../memory/people/person-memory-disposition-records.js';
import { REJECT_DISPOSITION_CANDIDATE_LUA } from '../../../../memory/people/person-memory-disposition-reject-lua.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { REJECT_CANDIDATE_LUA } from '../../../../memory/people/person-memory-lua.js';
import { REJECT_PROPOSAL_DISPOSITION_CANDIDATE_LUA } from '../../../../memory/people/person-memory-proposal-disposition-reject-lua.js';
import { parseStoredCandidate } from '../../../../memory/people/person-memory-records.js';
import type { PluginCallContext } from '../../../carrier/plugin-call-context.js';

const rejectLegacy =
  PERSON_MEMORY_DISPOSITION_PREFLIGHT_LUA +
  [
    "if not allowed_type(KEYS[1], 'string') or not allowed_type(KEYS[2], 'zset') then return 'TYPE_CONFLICT' end",
    'local artifact = tonumber(ARGV[8]) or 0',
    "if artifact > 0 and not allowed_type(KEYS[artifact], 'set') then return 'TYPE_CONFLICT' end",
    'local start = tonumber(ARGV[9]) or 0',
    'local count = tonumber(ARGV[10]) or 0',
    'for offset = 0, count - 1 do',
    "  if not allowed_type(KEYS[start + offset], 'set') then return 'TYPE_CONFLICT' end",
    'end',
  ].join('\n') +
  '\n' +
  REJECT_CANDIDATE_LUA;

function membershipKey(owner: string, personId: string, membership: 'materialized' | 'target') {
  return membership === 'materialized'
    ? PersonMemoryKeys.personCandidates(owner, personId)
    : PersonMemoryKeys.targetCandidates(owner, personId);
}

/** Execute the existing Redis disposition mutations with only Host-derived storage coordinates. */
export function createMemoryPeopleDispositionPort(options: {
  redis: Pick<Redis, 'get' | 'eval' | 'sismember' | 'options'>;
  authorize(): Promise<{ caller: PluginCallContext; proposalId: string }>;
  assertActivation(): void;
}): MemoryPeopleDispositionPort {
  const { redis } = options;
  const prefix = redis.options.keyPrefix ?? '';

  async function readLineage(owner: string, proposalId: string) {
    const candidates = new Map<string, NonNullable<ReturnType<typeof parseStoredCandidate>>>();
    let id: string | undefined = proposalId;
    while (id) {
      if (candidates.size >= 32 || candidates.has(id)) return null;
      const candidate = parseStoredCandidate(await redis.get(PersonMemoryKeys.candidate(owner, id)));
      if (!candidate || candidate.candidateId !== id || candidate.ownerUserId !== owner) return null;
      candidates.set(id, candidate);
      id = candidate.replacesProposalId;
    }
    return candidates;
  }

  async function exactCommit(caller: PluginCallContext, script: string, keys: string[], args: string[]) {
    await caller.assertCurrent();
    caller.assertWriteCurrent?.();
    options.assertActivation();
    const result = await redis.eval(script, keys.length, ...keys, ...args);
    if (result === 'CLOSURE_CONFLICT' || result === 'TYPE_CONFLICT' || result === 'INVALID_ARGUMENTS')
      return 'INVARIANT_FAILURE';
    return peopleRejectCommitResultSchema.parse(result);
  }

  return {
    async checkDispositionCandidate(input) {
      const member = peopleDispositionMembershipSchema.parse(input);
      const { caller, proposalId } = await options.authorize();
      const owner = caller.userId;
      const candidate = (await readLineage(owner, proposalId))?.get(member.proposalId);
      if (
        !candidate ||
        (candidate.materializedPersonId ?? candidate.targetPersonId) !== member.personId ||
        (candidate.materializedPersonId ? 'materialized' : 'target') !== member.membership
      )
        return false;
      const [isMember, isArtifact] = await Promise.all([
        redis.sismember(membershipKey(owner, member.personId, member.membership), member.proposalId),
        redis.sismember(
          PersonMemoryKeys.personArtifacts(owner, member.personId),
          prefix + PersonMemoryKeys.candidate(owner, member.proposalId),
        ),
      ]);
      return isMember === 1 && isArtifact === 1;
    },
    async readDispositionBinding(input) {
      const { rootProposalId } = peopleDispositionBindingReadSchema.parse(input);
      const { caller, proposalId } = await options.authorize();
      const chain = await readLineage(caller.userId, proposalId);
      return chain && [...chain.keys()].at(-1) === rootProposalId
        ? redis.get(PersonMemoryKeys.dispositionLineageBinding(caller.userId, rootProposalId))
        : null;
    },
    async readDispositionLocator(input) {
      const { handle } = peopleDispositionLocatorReadSchema.parse(input);
      const { caller, proposalId } = await options.authorize();
      const root = [...((await readLineage(caller.userId, proposalId))?.keys() ?? [])].at(-1);
      if (!root) return null;
      const raw = await redis.get(PersonMemoryKeys.dispositionLineageHandleLocator(caller.userId, handle));
      const locator = parseDispositionLineageHandleLocator(raw) ?? parseProposalDispositionLineageHandleLocator(raw);
      return locator?.bindingKey === PersonMemoryKeys.dispositionLineageBinding(caller.userId, root) ? raw : null;
    },
    async readDispositionSuppression(input) {
      const { proposalId } = peopleDispositionSuppressionReadSchema.parse(input);
      const { caller, proposalId: admitted } = await options.authorize();
      return proposalId === admitted ? redis.get(PersonMemoryKeys.suppression(caller.userId, proposalId)) : null;
    },
    async commitRejection(input) {
      const plan = peopleRejectCommitSchema.parse(input);
      const { caller, proposalId } = await options.authorize();
      const owner = caller.userId;
      if (plan.proposalId !== proposalId || plan.decisionId !== caller.invocationId) return 'NOT_AVAILABLE';
      const current = parseStoredCandidate(plan.expectedCandidateRaw);
      const next = parseStoredCandidate(plan.updatedCandidateRaw);
      if (
        current?.ownerUserId !== owner ||
        current.candidateId !== proposalId ||
        next?.ownerUserId !== owner ||
        next.candidateId !== proposalId ||
        next.state !== 'rejected'
      )
        return 'NOT_AVAILABLE';

      const replay = current.state === 'rejected';
      const personId = current.materializedPersonId ?? current.targetPersonId;
      const subjectRefs = plan.suppression?.subjectRefs ?? [];
      if (
        (plan.suppression && (plan.suppression.ownerUserId !== owner || plan.suppression.candidateId !== proposalId)) ||
        (!replay && !isDeepStrictEqual(subjectRefs, candidateSubjectRefs(current)))
      )
        return 'INVARIANT_FAILURE';

      const candidateKey = PersonMemoryKeys.candidate(owner, proposalId);
      const keys = [candidateKey, PersonMemoryKeys.pending(owner), PersonMemoryKeys.suppression(owner, proposalId)];
      const subjectKeys = subjectRefs.map((ref) => PersonMemoryKeys.suppressionSubject(owner, ref));
      const args = [
        plan.expectedCandidateRaw,
        plan.updatedCandidateRaw,
        proposalId,
        plan.suppression ? JSON.stringify(plan.suppression) : '',
        plan.decisionId,
        plan.feedback ? JSON.stringify(plan.feedback) : '',
      ];

      if (plan.kind === 'legacy') {
        if (plan.personId !== (replay ? undefined : personId)) return 'INVARIANT_FAILURE';
        keys.push(...subjectKeys);
        const artifact = plan.personId ? keys.push(PersonMemoryKeys.personArtifacts(owner, plan.personId)) : 0;
        const fence = plan.personId ? keys.push(PersonMemoryKeys.forgetFence(owner, plan.personId)) : 0;
        const settled = keys.push(PersonMemoryKeys.settled(owner));
        return exactCommit(caller, rejectLegacy, keys, [
          ...args,
          String(fence),
          String(artifact),
          subjectKeys.length ? '4' : '0',
          String(subjectKeys.length),
          String(settled),
          String(plan.decidedAt),
        ]);
      }

      const personLineage = plan.kind === 'person_lineage';
      const chain = await readLineage(owner, proposalId);
      if (!chain || [...chain.keys()].at(-1) !== plan.rootProposalId) return 'SNAPSHOT_CONFLICT';
      const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, plan.rootProposalId);
      const parseBinding = personLineage ? parseDispositionLineageBinding : parseProposalDispositionLineageBinding;
      const priorBinding = parseBinding(plan.previousBindingRaw);
      const nextBinding = parseBinding(plan.updatedBindingRaw);
      const lineageLocator = personLineage
        ? parseDispositionLineageHandleLocator(plan.lineageLocatorRaw)
        : parseProposalDispositionLineageHandleLocator(plan.lineageLocatorRaw);
      const decisionLocator = personLineage
        ? parseDispositionDecisionReceiptLocator(plan.decisionLocatorRaw)
        : parseProposalDispositionDecisionReceiptLocator(plan.decisionLocatorRaw);
      const closure = personLineage ? { closurePersonId: personId } : { rootCandidateId: plan.rootProposalId };
      const expectedBinding = priorBinding && { ...priorBinding, latestDecisionReceiptHandle: plan.receipt.sourceRef };
      if (
        !next.humanDispositionLedgerEntry ||
        !isDeepStrictEqual(buildHumanDispositionLedgerReceipt(next.humanDispositionLedgerEntry), plan.receipt) ||
        (!replay && plan.receipt.decidedAt !== plan.decidedAt) ||
        !priorBinding ||
        priorBinding.ownerUserId !== owner ||
        priorBinding.currentCandidateId !== proposalId ||
        priorBinding.rootCandidateId !== plan.rootProposalId ||
        priorBinding.opaqueLineageHandle !== plan.receipt.subjectRef ||
        next.dispositionLineageBindingKey !== bindingKey ||
        !isDeepStrictEqual(nextBinding, expectedBinding) ||
        !lineageLocator ||
        !decisionLocator ||
        lineageLocator.bindingKey !== bindingKey ||
        decisionLocator.bindingKey !== bindingKey ||
        decisionLocator.candidateKey !== candidateKey ||
        Object.entries(closure).some(
          ([key, value]) =>
            Object.getOwnPropertyDescriptor(lineageLocator, key)?.value !== value ||
            Object.getOwnPropertyDescriptor(decisionLocator, key)?.value !== value,
        )
      )
        return 'INVARIANT_FAILURE';

      const lineageKey = PersonMemoryKeys.dispositionLineageHandleLocator(owner, plan.receipt.subjectRef);
      keys.push(
        bindingKey,
        lineageKey,
        PersonMemoryKeys.dispositionDecisionReceiptLocator(owner, plan.receipt.sourceRef),
      );
      if (personLineage) {
        if (
          plan.personId !== personId ||
          !('closurePersonId' in priorBinding) ||
          priorBinding.closurePersonId !== personId
        )
          return 'INVARIANT_FAILURE';
        keys.push(
          PersonMemoryKeys.personArtifacts(owner, plan.personId),
          PersonMemoryKeys.forgetFence(owner, plan.personId),
        );
      } else {
        if ([...chain.values()].some((candidate) => candidate.materializedPersonId || candidate.targetPersonId))
          return 'INVARIANT_FAILURE';
        keys.push(PersonMemoryKeys.proposalForgetFence(owner, plan.rootProposalId));
      }

      keys.push(
        HumanDispositionKeys.receipts(owner),
        HumanDispositionKeys.episodes(owner),
        HumanDispositionKeys.subject(owner, plan.receipt.subjectRef),
      );
      const subjectStart = keys.length + 1;
      keys.push(...subjectKeys);
      args.push(
        plan.previousBindingRaw,
        plan.updatedBindingRaw,
        plan.lineageLocatorRaw,
        plan.decisionLocatorRaw,
        JSON.stringify(plan.receipt),
        plan.receipt.sourceRef,
        plan.receipt.subjectRef,
        String(plan.receipt.decidedAt),
        String(subjectStart),
        String(subjectKeys.length),
      );
      if (personLineage) {
        const members = [...chain.values()].map((candidate) => ({
          proposalId: candidate.candidateId,
          membership: candidate.materializedPersonId ? 'materialized' : 'target',
        }));
        if (
          !isDeepStrictEqual(plan.members, members) ||
          [...chain.values()].some(
            (candidate) => (candidate.materializedPersonId ?? candidate.targetPersonId) !== personId,
          )
        )
          return 'INVARIANT_FAILURE';
        const membershipChecks = plan.members.map((member) => {
          const key = membershipKey(owner, plan.personId, member.membership);
          const index = keys.indexOf(key);
          return { keyIndex: index === -1 ? keys.push(key) : index + 1, member: member.proposalId };
        });
        const artifactMembers = [
          ...plan.members.map((member) => prefix + PersonMemoryKeys.candidate(owner, member.proposalId)),
          prefix + bindingKey,
          prefix + lineageKey,
        ];
        args.push(JSON.stringify({ membershipChecks, artifactMembers }));
      }
      args.push(bindingKey, candidateKey, String(keys.push(PersonMemoryKeys.settled(owner))));
      return exactCommit(
        caller,
        personLineage ? REJECT_DISPOSITION_CANDIDATE_LUA : REJECT_PROPOSAL_DISPOSITION_CANDIDATE_LUA,
        keys,
        args,
      );
    },
  };
}
