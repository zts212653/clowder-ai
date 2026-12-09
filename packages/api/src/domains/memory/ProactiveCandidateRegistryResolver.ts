import type { QueryEntityMatch } from './interfaces.js';
import type { PersonMemoryStore } from './people/PersonMemoryStore.js';
import { normalizeCandidatePhrase } from './proactive-memory-lexical-noise.js';

export type ProactiveCandidateRegistryMatch =
  | { kind: 'registered_entity'; ref: string }
  | { kind: 'registered_non_person_entity'; ref: string }
  | { kind: 'registered_person'; ref: string }
  | { kind: 'pending_candidate'; producerId: 'F260' | 'F276'; proposalId: string }
  | { kind: 'dormant_candidate'; producerId: 'F260' | 'F276'; proposalId: string }
  | { kind: 'unregistered' }
  | { kind: 'unknown' };

interface ExactEntityRegistryReadPort {
  resolveExactAlias(alias: string, viewerUserId: string): QueryEntityMatch[];
}

interface RegistryResolverDeps {
  entityRegistry: ExactEntityRegistryReadPort;
  findEntityProposal(ownerUserId: string, phrase: string, state: 'pending' | 'rejected'): Promise<string | null>;
  personMemoryStore: Pick<
    PersonMemoryStore,
    'resolveActivePersonByAlias' | 'resolvePendingCandidateBySubject' | 'resolveDormantCandidateBySubject'
  >;
}

export interface ResolveProactiveCandidateRegistryInput {
  ownerUserId: string;
  phrase: string;
}

export class ProactiveCandidateRegistryResolver {
  constructor(private readonly deps: RegistryResolverDeps) {}

  async resolve(input: ResolveProactiveCandidateRegistryInput): Promise<ProactiveCandidateRegistryMatch> {
    if (!normalizeCandidatePhrase(input.phrase)) return { kind: 'unknown' };

    try {
      const registeredEntities = this.deps.entityRegistry
        .resolveExactAlias(input.phrase, input.ownerUserId)
        .sort((left, right) => left.entityId.localeCompare(right.entityId));
      const registeredPersonEntities = registeredEntities.filter((entity) => entity.type === 'person');
      if (registeredPersonEntities.length > 1) return { kind: 'unknown' };
      if (registeredPersonEntities[0]) {
        return { kind: 'registered_entity', ref: registeredPersonEntities[0].entityId };
      }
      if (registeredEntities[0]) {
        return { kind: 'registered_non_person_entity', ref: registeredEntities[0].entityId };
      }

      const person = await this.deps.personMemoryStore.resolveActivePersonByAlias(input.ownerUserId, input.phrase);
      if (person.status === 'ambiguous') return { kind: 'unknown' };
      if (person.status === 'resolved') {
        return { kind: 'registered_person', ref: person.person.personId };
      }

      const entityPending = await this.deps.findEntityProposal(input.ownerUserId, input.phrase, 'pending');
      if (entityPending) {
        return { kind: 'pending_candidate', producerId: 'F260', proposalId: entityPending };
      }

      const personPending = await this.deps.personMemoryStore.resolvePendingCandidateBySubject(
        input.ownerUserId,
        input.phrase,
      );
      if (personPending) {
        return { kind: 'pending_candidate', producerId: 'F276', proposalId: personPending.candidateId };
      }

      const entityRejected = await this.deps.findEntityProposal(input.ownerUserId, input.phrase, 'rejected');
      if (entityRejected) {
        return {
          kind: 'dormant_candidate',
          producerId: 'F260',
          proposalId: entityRejected,
        };
      }

      const personDormant = await this.deps.personMemoryStore.resolveDormantCandidateBySubject(
        input.ownerUserId,
        input.phrase,
      );
      if (personDormant) {
        return {
          kind: 'dormant_candidate',
          producerId: 'F276',
          proposalId: personDormant.candidateId,
        };
      }
      return { kind: 'unregistered' };
    } catch {
      return { kind: 'unknown' };
    }
  }
}
