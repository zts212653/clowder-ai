import { isDeepStrictEqual } from 'node:util';
import {
  type MemoryApprovalReadInput,
  type MemoryApprovalRecord,
  type MemoryApprovalRecordPage,
  type MemoryApprovalSourceFailure,
  type MemoryApprovalSourcePort,
  memoryApprovalReadInputSchema,
  memoryApprovalRecordSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { SettledHistorySourcePage } from '../../../../../utils/settled-history-page.js';
import { ALL_PENDING_APPROVALS_LIMIT } from '../../../../approval-hub/ports/IApprovalAdapter.js';
import type { IEntityProposalStore } from '../../../../approval-hub/stores/ports/IEntityProposalStore.js';
import type { IProfileUpdateProposalStore } from '../../../../cats/services/stores/ports/ProfileUpdateProposalStore.js';
import type { EventMemoryCorrectionProposalStore } from '../../../../memory/event/EventMemoryCorrectionProposalStore.js';
import type { PersonMemoryStore, StoredPersonMemoryCandidate } from '../../../../memory/people/PersonMemoryStore.js';
import { tasteContentSnapshot } from '../../../../taste/services/taste-decision-snapshot.js';
import type { ITasteProposalStore } from '../../../../taste/stores/ports/TasteProposalStore.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

function recordsPage(records: MemoryApprovalRecord[]): MemoryApprovalRecordPage {
  return { records, frontier: null, hasMore: false };
}

function failure(error: string, code: MemoryApprovalSourceFailure['code'] = 'APPROVAL_HISTORY_UNAVAILABLE') {
  return { status: 503 as const, code, error };
}

type NamedRead = (
  request: MemoryApprovalReadInput,
  owner: string,
) => Promise<MemoryApprovalRecordPage | MemoryApprovalSourceFailure>;

export function createMemoryApprovalSource(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  taste: ITasteProposalStore;
  profile: IProfileUpdateProposalStore;
  entities: IEntityProposalStore;
  people: PersonMemoryStore | null;
  events: EventMemoryCorrectionProposalStore;
}): MemoryApprovalSourcePort {
  const { taste, profile, entities, people, events } = options;
  const read: Record<MemoryApprovalReadInput['featureId'], NamedRead> = {
    F221: source({
      pending: (owner) => taste.listActionable(owner, ALL_PENDING_APPROVALS_LIMIT),
      settled: (owner, limit) => taste.listSettledByUser(owner, limit),
      page: taste.listSettledPage?.bind(taste),
      get: (id) => taste.get(id),
      project: (proposal, owner, kind) =>
        proposal.userId === owner
          ? {
              featureId: 'F221',
              proposal,
              ...(kind === 'pending' ? { snapshotFields: tasteContentSnapshot(proposal)?.fields } : {}),
            }
          : null,
    }),
    F231: source({
      pending: (owner) => profile.listPending(owner, ALL_PENDING_APPROVALS_LIMIT),
      settled: (owner, limit) => profile.listSettledByUser(owner, limit),
      page: profile.listSettledPage?.bind(profile),
      get: (id) => profile.get(id),
      project: (proposal, owner) => (proposal.createdBy === owner ? { featureId: 'F231', proposal } : null),
    }),
    F260: source({
      pending: (owner) => entities.listPending(owner, ALL_PENDING_APPROVALS_LIMIT),
      settled: (owner, limit) => entities.listSettledByUser(owner, limit),
      page: entities.listSettledPage?.bind(entities),
      get: (id) => entities.get(id),
      project: (proposal, owner) => (proposal.ownerUserId === owner ? { featureId: 'F260', proposal } : null),
    }),
    F276: async (request, owner) => {
      if (!people)
        return request.kind === 'settled_page' || request.kind === 'decision'
          ? failure('F276 canonical approval source unavailable')
          : recordsPage([]);
      const ownedRecord = async (candidate: StoredPersonMemoryCandidate, decisionTime?: number) => {
        if (candidate.ownerUserId !== owner) return null;
        const person =
          candidate.state === 'materialized' && candidate.materializedPersonId
            ? await people.getPerson(owner, candidate.materializedPersonId)
            : null;
        return {
          featureId: 'F276' as const,
          proposal: JSON.stringify(candidate),
          decisionTime,
          personDisplayName: person?.displayName,
        };
      };
      if (request.kind === 'pending') {
        const records = await people.listPending(owner, ALL_PENDING_APPROVALS_LIMIT);
        return recordsPage(
          (await Promise.all(records.map((candidate) => ownedRecord(candidate)))).filter((record) => record !== null),
        );
      }
      if (request.kind === 'decision') {
        const candidate = await people.getCandidateForOwner(owner, request.proposalId);
        if (!candidate || candidate.ownerUserId !== owner) return recordsPage([]);
        const decisionTime = ['pending_approval', 'partially_materialized'].includes(candidate.state)
          ? undefined
          : ((await people.getSettledDecisionTime(owner, request.proposalId)) ?? 0);
        const record = await ownedRecord(candidate, decisionTime);
        return recordsPage(record ? [record] : []);
      }
      const page =
        request.kind === 'settled_page'
          ? await people.listSettledPage?.(owner, { limit: request.limit, before: request.before })
          : { records: await people.listSettled(owner, request.limit ?? 50), frontier: null, hasMore: false };
      if (!page) return failure('F276 canonical history page reader unavailable');
      const records = await Promise.all(
        page.records.map(({ candidate, decidedAt }) => ownedRecord(candidate, decidedAt)),
      );
      return { ...page, records: records.filter((record) => record !== null) };
    },
    F321: source({
      pending: (owner) => events.listActionable(owner, ALL_PENDING_APPROVALS_LIMIT),
      settled: (owner, limit) => events.listSettled(owner, limit),
      page: events.listSettledPage?.bind(events),
      get: (id) => events.get(id),
      project: (proposal, owner) => (proposal.ownerUserId === owner ? { featureId: 'F321', proposal } : null),
    }),
  };
  return {
    async readApprovalRecords(value) {
      const request = memoryApprovalReadInputSchema.parse(value);
      options.assertActivation();
      const caller = currentPluginCallContext(options.pluginInstanceId);
      if (caller?.catId !== 'user' || !isDeepStrictEqual(caller.memoryApprovalRead, request))
        throw new Error('memory_approval_source_access_denied');
      await caller.assertCurrent();
      options.assertActivation();
      let page: MemoryApprovalRecordPage | MemoryApprovalSourceFailure;
      try {
        page = await read[request.featureId](request, caller.userId);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'APPROVAL_HISTORY_PREPARING')
          return failure(error.message, error.code);
        throw error;
      }
      await caller.assertCurrent();
      options.assertActivation();
      return page;
    },
  };
}

function source<T>(reader: {
  pending(owner: string): T[] | Promise<T[]>;
  settled(owner: string, limit: number): T[] | Promise<T[]>;
  page?(
    owner: string,
    options: Extract<MemoryApprovalReadInput, { kind: 'settled_page' }>,
  ): SettledHistorySourcePage<T> | Promise<SettledHistorySourcePage<T>>;
  get(id: string): T | null | Promise<T | null>;
  project(proposal: T, owner: string, kind: MemoryApprovalReadInput['kind']): unknown;
}): NamedRead {
  return async (request, owner) => {
    const project = (proposals: T[]) =>
      proposals
        .map((proposal) => reader.project(proposal, owner, request.kind))
        .flatMap((record) => (record === null ? [] : [memoryApprovalRecordSchema.parse(record)]));
    switch (request.kind) {
      case 'pending':
        return recordsPage(project(await reader.pending(owner)));
      case 'settled':
        return recordsPage(project(await reader.settled(owner, request.limit ?? 50)));
      case 'decision': {
        const proposal = await reader.get(request.proposalId);
        return recordsPage(proposal ? project([proposal]) : []);
      }
      case 'settled_page': {
        if (!reader.page) return failure('Canonical history page reader unavailable');
        const page = await reader.page(owner, request);
        return { ...page, records: project(page.records) };
      }
    }
  };
}
