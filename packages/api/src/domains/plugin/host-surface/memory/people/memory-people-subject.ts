import {
  type MemoryPeopleSubjectPort,
  peopleDispositionBindingReadSchema,
  peopleDispositionLocatorReadSchema,
  peopleDispositionMembershipSchema,
  peopleDispositionSuppressionReadSchema,
  peopleSubjectEntityQuerySchema,
  peopleSubjectSuppressionQuerySchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import type { IEntityProposalStore } from '../../../../approval-hub/stores/ports/IEntityProposalStore.js';
import { PersonMemoryKeys } from '../../../../memory/people/person-memory-keys.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createMemoryPeopleSubjectPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  redis: Pick<Redis, 'get' | 'zrevrange' | 'sismember' | 'smembers' | 'options'>;
  entities: Pick<IEntityProposalStore, 'listPending' | 'listSettledByUser'>;
}): MemoryPeopleSubjectPort {
  const { redis, entities, pluginInstanceId } = options;
  async function read<T>(work: (owner: string) => Promise<T>) {
    options.assertActivation();
    const caller = currentPluginCallContext(pluginInstanceId);
    if (caller?.catId !== 'user' || !caller.memoryPeopleSubject) throw new Error('memory_people_subject_access_denied');
    await caller.assertCurrent();
    const result = await work(caller.userId);
    await caller.assertCurrent();
    options.assertActivation();
    return result;
  }
  return {
    listPendingCandidates() {
      return read((owner) => redis.zrevrange(PersonMemoryKeys.pending(owner), 0, -1));
    },
    listSuppressedCandidates(input) {
      const { normalizedSubject } = peopleSubjectSuppressionQuerySchema.parse(input);
      return read((owner) => redis.smembers(PersonMemoryKeys.suppressionSubject(owner, normalizedSubject)));
    },
    listEntityProposals(input) {
      const { state } = peopleSubjectEntityQuerySchema.parse(input);
      return read(async (owner) => {
        const results =
          state === 'pending'
            ? await entities.listPending(owner, Number.MAX_SAFE_INTEGER)
            : await entities.listSettledByUser(owner, Number.MAX_SAFE_INTEGER);
        return results
          .filter(
            (row) =>
              row.ownerUserId === owner &&
              (row.visibilityScope === 'workspace' || row.visibilityScope === 'private:' + owner),
          )
          .map(({ ownerUserId, proposalId, visibilityScope, canonicalName, aliases, status }) => ({
            ownerUserId,
            proposalId,
            visibilityScope,
            canonicalName,
            aliases,
            status,
          }));
      });
    },
    checkDispositionCandidate(input) {
      const { proposalId, personId, membership } = peopleDispositionMembershipSchema.parse(input);
      return read(async (owner) => {
        const key =
          membership === 'materialized'
            ? PersonMemoryKeys.personCandidates(owner, personId)
            : PersonMemoryKeys.targetCandidates(owner, personId);
        const member = (redis.options.keyPrefix ?? '') + PersonMemoryKeys.candidate(owner, proposalId);
        const [lineage, artifact] = await Promise.all([
          redis.sismember(key, proposalId),
          redis.sismember(PersonMemoryKeys.personArtifacts(owner, personId), member),
        ]);
        return lineage === 1 && artifact === 1;
      });
    },
    readDispositionBinding(input) {
      const { rootProposalId } = peopleDispositionBindingReadSchema.parse(input);
      return read((owner) => redis.get(PersonMemoryKeys.dispositionLineageBinding(owner, rootProposalId)));
    },
    readDispositionLocator(input) {
      const { handle } = peopleDispositionLocatorReadSchema.parse(input);
      return read((owner) => redis.get(PersonMemoryKeys.dispositionLineageHandleLocator(owner, handle)));
    },
    readDispositionSuppression(input) {
      const { proposalId } = peopleDispositionSuppressionReadSchema.parse(input);
      return read((owner) => redis.get(PersonMemoryKeys.suppression(owner, proposalId)));
    },
  };
}
