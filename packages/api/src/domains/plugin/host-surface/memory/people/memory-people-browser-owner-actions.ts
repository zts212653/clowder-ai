import { isDeepStrictEqual } from 'node:util';
import type { RedisClient } from '@cat-cafe/shared/utils';
import {
  type MemoryPeopleBrowserOwnerActionStore,
  type PeopleBrowserOwnerActionScope,
  peopleBrowserOwnerActionCommitSchema,
  peopleBrowserOwnerActionEvidenceRequestSchema,
  peopleBrowserOwnerActionReplayRequestSchema,
  peopleBrowserOwnerActionScopeSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import {
  OwnerMemoryActionEvidenceIssuer,
  ownerActionRequestDigest,
  verifyOwnerMemoryActionEvidence,
} from '../../../../memory/people/OwnerMemoryActionEvidenceIssuer.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { EXECUTE_OWNER_MEMORY_ACTION_LUA } from '../../../../memory/people/person-memory-owner-action-lua.js';
import { planCommonOwnerAction } from '../../../../memory/people/person-memory-owner-action-plan-support.js';
import { parseOwnerActionReceipt } from '../../../../memory/people/person-memory-owner-action-receipt.js';
import {
  planCorrectOwnerClaim,
  planRetireOwnerClaim,
} from '../../../../memory/people/person-memory-owner-claim-plan.js';
import { planAmendOwnerEvent } from '../../../../memory/people/person-memory-owner-event-plan.js';
import {
  personClaimOwnerRevision,
  personInteractionOwnerRevision,
} from '../../../../memory/people/person-memory-owner-revision.js';
import {
  parseClaim,
  parseEvent,
  parsePerson,
  parseRelationship,
} from '../../../../memory/people/person-memory-records.js';
import { PersonMemoryRedisPlan, type SerializedRedisPlan } from '../../../../memory/people/person-memory-redis-plan.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createMemoryPeopleBrowserOwnerActions(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  redis: RedisClient;
}): MemoryPeopleBrowserOwnerActionStore {
  const { redis } = options;
  const issuer = new OwnerMemoryActionEvidenceIssuer();
  const issued = new WeakMap<PluginCallContext, { raw: string; evidence: ReturnType<typeof issuer.issue> }>();

  async function authorize(scope: PeopleBrowserOwnerActionScope, requestDigest?: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryPeopleBrowserOwnerAction;
    if (
      !caller ||
      caller.catId !== 'user' ||
      !caller.memoryPrivateOwnerAccess ||
      !grant ||
      !isDeepStrictEqual(scope, grant.scope) ||
      (requestDigest !== undefined && requestDigest !== ownerActionRequestDigest(caller.userId, scope.input))
    ) {
      throw new Error('memory_people_browser_owner_action_access_denied');
    }
    await caller.assertCurrent();
    options.assertActivation();
    return { caller, grant, ownerUserId: caller.userId };
  }

  async function readReplay(owner: string, command: PeopleBrowserOwnerActionScope['input'], requestDigest: string) {
    const raw = await redis.get(PersonMemoryKeys.ownerActionReceipt(owner, command.requestId));
    if (raw) {
      const receipt = parseOwnerActionReceipt(raw);
      return receipt.ownerUserId === owner &&
        receipt.requestId === command.requestId &&
        receipt.requestDigest === requestDigest &&
        receipt.action === command.action
        ? { outcome: 'replayed' as const, receipt }
        : { outcome: 'idempotency_conflict' as const };
    }
    const forgotten = await redis.get(PersonMemoryKeys.forgetReceipt(owner, command.requestId));
    return forgotten ? { outcome: 'idempotency_conflict' as const } : { outcome: 'none' as const };
  }

  async function readTarget(owner: string, command: PeopleBrowserOwnerActionScope['input']) {
    const { personId } = command;
    const personRaw = await redis.get(PersonMemoryKeys.person(owner, personId));
    const person = parsePerson(personRaw);
    if (!person || person.ownerUserId !== owner || person.personId !== personId) return null;
    if (command.action !== 'amend_event') {
      const [raw, score] = await Promise.all([
        redis.get(PersonMemoryKeys.claim(owner, command.claimId)),
        redis.zscore(PersonMemoryKeys.personClaims(owner, personId), command.claimId),
      ]);
      const claim = parseClaim(raw);
      if (
        !raw ||
        !claim ||
        score === null ||
        claim.claimId !== command.claimId ||
        claim.ownerUserId !== owner ||
        claim.personId !== personId
      )
        return null;
      return { kind: 'claim' as const, raw, revision: personClaimOwnerRevision(claim) };
    }
    const [raw, score] = await Promise.all([
      redis.get(PersonMemoryKeys.event(owner, command.eventId)),
      redis.zscore(PersonMemoryKeys.personEvents(owner, personId), command.eventId),
    ]);
    const event = parseEvent(raw);
    if (!raw || !event || score === null || event.ownerUserId !== owner || event.eventId !== command.eventId)
      return null;
    const [relationshipRaw, relationshipScore] = await Promise.all([
      redis.get(PersonMemoryKeys.relationship(owner, event.relationshipId)),
      redis.zscore(PersonMemoryKeys.personRelationships(owner, personId), event.relationshipId),
    ]);
    const relationship = parseRelationship(relationshipRaw);
    if (
      !relationshipRaw ||
      !relationship ||
      relationshipScore === null ||
      relationship.relationshipId !== event.relationshipId ||
      relationship.personId !== personId ||
      relationship.ownerUserId !== owner
    )
      return null;
    return { kind: 'event' as const, raw, relationshipRaw, revision: personInteractionOwnerRevision(event) };
  }

  return {
    async readBrowserOwnerActionReplay(value) {
      const { scope, requestDigest } = peopleBrowserOwnerActionReplayRequestSchema.parse(value);
      const { caller, ownerUserId } = await authorize(scope, requestDigest);
      const replay = await readReplay(ownerUserId, scope.input, requestDigest);
      await caller.assertCurrent();
      options.assertActivation();
      return replay;
    },
    async readBrowserOwnerActionTarget(value) {
      const scope = peopleBrowserOwnerActionScopeSchema.parse(value);
      const { caller, ownerUserId } = await authorize(scope);
      const target = await readTarget(ownerUserId, scope.input);
      await caller.assertCurrent();
      options.assertActivation();
      if (!target) return null;
      const { revision: _revision, ...snapshot } = target;
      return snapshot;
    },
    async issueBrowserOwnerActionEvidence(value) {
      const { scope, requestDigest, targetRaw, sourceState } =
        peopleBrowserOwnerActionEvidenceRequestSchema.parse(value);
      const { caller, grant, ownerUserId } = await authorize(scope, requestDigest);
      const command = scope.input;
      const target = await readTarget(ownerUserId, command);
      if (!target) return { error: 'not_available' };
      if (target.raw !== targetRaw || target.revision !== command.expectedRevision) return { error: 'stale_revision' };
      if (sourceState !== 'live' && command.action !== 'retire_claim') return { error: 'mutation_unavailable' };
      await caller.assertCurrent();
      options.assertActivation();
      const evidence = issuer.issue({
        ownerUserId,
        ...grant.browser,
        command,
        requestDigest,
        sourceState,
        issuedAt: grant.requestedAt,
      });
      issued.set(caller, { raw: target.raw, evidence });
      return evidence;
    },
    async commitBrowserOwnerAction(value) {
      const { scope, requestDigest, evidenceDigest, target, receipt } =
        peopleBrowserOwnerActionCommitSchema.parse(value);
      const { caller, ownerUserId } = await authorize(scope, requestDigest);
      const command = scope.input;
      const replay = await readReplay(ownerUserId, command, requestDigest);
      if (replay.outcome !== 'none') return replay;
      const proof = issued.get(caller);
      if (
        !proof ||
        proof.raw !== target.expectedRaw ||
        proof.evidence.evidenceDigest !== evidenceDigest ||
        !verifyOwnerMemoryActionEvidence({
          evidence: proof.evidence,
          ownerUserId,
          command,
          requireLiveIssuerCapability: true,
        })
      ) {
        return { outcome: 'mutation_unavailable' };
      }
      if ((command.action === 'amend_event') !== (target.kind === 'event')) return { outcome: 'mutation_unavailable' };

      const personId = command.personId;
      const personKey = PersonMemoryKeys.person(ownerUserId, personId);
      const personRaw = await redis.get(personKey);
      const person = parsePerson(personRaw);
      if (!personRaw || !person || person.ownerUserId !== ownerUserId || person.personId !== personId) {
        return { outcome: 'not_available' };
      }
      const receiptKey = PersonMemoryKeys.ownerActionReceipt(ownerUserId, command.requestId);
      const artifactSet = PersonMemoryKeys.personArtifacts(ownerUserId, personId);
      const plan = new PersonMemoryRedisPlan([receiptKey, PersonMemoryKeys.forgetFence(ownerUserId, personId)]);
      const bound = { evidence: proof.evidence, ownerUserId, requestDigest };
      const plannedReceipt =
        command.action === 'correct_claim'
          ? await planCorrectOwnerClaim(redis, { ...bound, command }, plan, artifactSet)
          : command.action === 'retire_claim'
            ? await planRetireOwnerClaim(redis, { ...bound, command }, plan, artifactSet)
            : await planAmendOwnerEvent(redis, { ...bound, command }, plan, artifactSet);
      if (typeof plannedReceipt === 'string') return { outcome: plannedReceipt };
      if (!isDeepStrictEqual(plannedReceipt, receipt)) return { outcome: 'mutation_unavailable' };

      // The adapter owns Redis coordinates and validates the Worker-selected record against the named CAS.
      const { preconditions, mutations } = JSON.parse(plan.serialize()) as SerializedRedisPlan;
      const oldKey =
        command.action === 'amend_event'
          ? PersonMemoryKeys.event(ownerUserId, command.eventId)
          : PersonMemoryKeys.claim(ownerUserId, command.claimId);
      const newKey =
        target.kind === 'claim'
          ? PersonMemoryKeys.claim(ownerUserId, target.successor.claimId)
          : PersonMemoryKeys.event(ownerUserId, target.successor.eventId);
      const expectsRaw = (key: string, raw: string) =>
        preconditions.some(
          (entry) => entry.kind === 'string' && plan.keys[entry.keyIndex - 1] === key && entry.expected === raw,
        );
      const matchesWrite = (key: string, expected: unknown) => {
        const mutation = mutations.find((entry) => entry.op === 'set' && plan.keys[entry.keyIndex - 1] === key);
        return mutation?.op === 'set' ? isDeepStrictEqual(JSON.parse(mutation.value), expected) : expected === null;
      };
      if (
        !expectsRaw(oldKey, target.expectedRaw) ||
        (target.kind === 'event' &&
          !expectsRaw(
            PersonMemoryKeys.relationship(ownerUserId, target.successor.relationshipId),
            target.expectedRelationshipRaw,
          ))
      ) {
        return { outcome: 'stale_revision' };
      }
      if (!matchesWrite(oldKey, target.superseded) || !matchesWrite(newKey, target.successor)) {
        return { outcome: 'mutation_unavailable' };
      }
      await planCommonOwnerAction({
        redis,
        plan,
        ownerUserId,
        personId,
        personRaw,
        receiptKey,
        artifactSet,
        recordedAt: proof.evidence.issuedAt,
        invalidationReason: command.action === 'retire_claim' ? 'source_forgotten' : 'source_corrected',
      });
      await caller.assertCurrent();
      options.assertActivation();
      caller.assertWriteCurrent?.();
      const result = String(
        await redis.eval(
          EXECUTE_OWNER_MEMORY_ACTION_LUA,
          plan.keys.length,
          ...plan.keys,
          requestDigest,
          JSON.stringify(receipt),
          plan.serialize(),
        ),
      );
      if (result.startsWith('APPLIED:'))
        return { outcome: 'applied', receipt: parseOwnerActionReceipt(result.slice(8)) };
      if (result.startsWith('REPLAYED:'))
        return { outcome: 'replayed', receipt: parseOwnerActionReceipt(result.slice(9)) };
      if (result === 'IDEMPOTENCY_CONFLICT') return { outcome: 'idempotency_conflict' };
      if (result === 'NOT_AVAILABLE') return { outcome: 'not_available' };
      if (result === 'CONFLICT') {
        const current = await readTarget(ownerUserId, command);
        if (current?.revision !== command.expectedRevision) return { outcome: 'stale_revision' };
      }
      return { outcome: 'mutation_unavailable' };
    },
  };
}
