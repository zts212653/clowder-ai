import { createHash } from 'node:crypto';
import { type EventMemoryCorrectionProposal, validateApprovalEnvelope } from '@cat-cafe/shared';
import {
  eventCorrectionActionFinishSchema,
  eventCorrectionRecordSchema,
  eventCorrectionTransitionSchema,
  type MemoryEventCorrectionProposalPort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { EventMemorySourceReaders } from '../../../../../routes/event-memory-source.js';
import { readEventMemorySource } from '../../../../../routes/event-memory-source.js';
import type { SessionMutex } from '../../../../cats/services/agents/invocation/SessionMutex.js';
import { eventMemoryRevision } from '../../../../memory/EventMemoryStore.js';
import type { EventMemoryCorrectionProposalStore } from '../../../../memory/event/EventMemoryCorrectionProposalStore.js';
import { toEventMemoryCorrectionProposalView } from '../../../../memory/event/event-memory-correction-proposal-view.js';
import type { EventMemoryPort } from '../../../../memory/event/event-memory-port.js';
import type {
  OwnerMemoryActionReceiptKey,
  OwnerMemoryActionReceiptRecord,
  OwnerMemoryActionReceiptStore,
} from '../../../../memory/owner/OwnerMemoryActionReceiptStore.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

type Decision = 'approve' | 'reject';
type JournalResult = Awaited<ReturnType<MemoryEventCorrectionProposalPort['beginEventCorrectionAction']>>;
type TransitionResult = Awaited<ReturnType<MemoryEventCorrectionProposalPort['transitionEventCorrection']>>;
type AppliedClaim = Extract<ReturnType<typeof eventCorrectionActionFinishSchema.parse>, { status: 'applied' }>;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
}

function correctionJournalKey(proposal: EventMemoryCorrectionProposal) {
  const requestId = `event-correction-proposal:${proposal.proposalId}`;
  const key = { ownerUserId: proposal.ownerUserId, lane: 'event' as const, memoryId: proposal.eventId, requestId };
  // Match OwnerMemoryActionCoordinator so a pre-cutover receipt remains authoritative.
  const command = {
    action: 'correct',
    requestId,
    expectedRevision: proposal.expectedRevision,
    patch: proposal.suggestedPatch,
  };
  const requestDigest = `sha256:${createHash('sha256')
    .update(canonicalJson({ ...key, command }))
    .digest('hex')}`;
  return { key, requestDigest };
}

function matchesJournal(record: OwnerMemoryActionReceiptRecord, key: OwnerMemoryActionReceiptKey, digest: string) {
  return (
    record.ownerUserId === key.ownerUserId &&
    record.lane === key.lane &&
    record.memoryId === key.memoryId &&
    record.requestId === key.requestId &&
    record.requestDigest === digest
  );
}

function appliedResult(record: OwnerMemoryActionReceiptRecord | null) {
  if (record?.status !== 'applied') return null;
  const result = record.result;
  return result?.action === 'correct' &&
    result.memoryId === record.memoryId &&
    result.revision &&
    (result.status === 'active' || result.status === 'retired')
    ? result
    : null;
}

function matchesEffect(evidence: { action: string; revision?: string; status?: string } | null, request: AppliedClaim) {
  return (
    evidence?.action === 'correct' && evidence.revision === request.revision && evidence.status === request.eventStatus
  );
}

export function projectEventCorrectionRecord(proposal: EventMemoryCorrectionProposal) {
  return eventCorrectionRecordSchema.parse({
    ...toEventMemoryCorrectionProposalView(proposal),
    eventId: proposal.eventId,
    ownerUserId: proposal.ownerUserId,
    approvedBy: proposal.approvedBy,
    publicationState: proposal.publication?.state,
  });
}

function canDecide(proposal: EventMemoryCorrectionProposal) {
  const pub = proposal.publication;
  if (pub?.state === 'staged' || pub?.state === 'tombstoned') return false;
  if (pub?.state === 'anchored') validateApprovalEnvelope(pub.envelope);
  return true;
}

export function createMemoryEventCorrectionProposalPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: Pick<
    EventMemoryCorrectionProposalStore,
    'get' | 'claimForApproval' | 'rollbackClaim' | 'finalizeApproval' | 'markRejected'
  >;
  requests: OwnerMemoryActionReceiptStore;
  lock: Pick<SessionMutex, 'acquire'>;
  events: Pick<EventMemoryPort, 'getEvent' | 'getOwnerActionEvidence'>;
  sourceReaders: EventMemorySourceReaders;
  emitProposalUpdated(ownerUserId: string, proposal: EventMemoryCorrectionProposal): void;
}): MemoryEventCorrectionProposalPort {
  const { store, requests, events } = options;

  function scope(proposalId: string, decision?: Decision) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryEventCorrection;
    if (caller?.catId !== 'user' || grant?.proposalId !== proposalId || (decision && grant.action !== decision))
      return null;
    const assertCurrent = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    const assertWriteCurrent = async () => {
      await assertCurrent();
      caller.assertWriteCurrent?.();
    };
    return { owner: caller.userId, grant, assertCurrent, assertWriteCurrent };
  }

  async function requireScope(proposalId: string, action?: Decision) {
    const auth = scope(proposalId, action);
    if (!auth || (action && (!Number.isSafeInteger(auth.grant.decidedAt) || (auth.grant.decidedAt ?? -1) < 0)))
      throw new Error('memory_event_correction_access_denied');
    await auth.assertCurrent();
    return auth;
  }

  async function owned(proposalId: string, owner: string) {
    const proposal = await store.get(proposalId);
    return proposal?.ownerUserId === owner && proposal.proposalId === proposalId ? proposal : null;
  }

  function approving(proposal: EventMemoryCorrectionProposal | null, owner: string) {
    return proposal?.status === 'approving' && proposal.approvedBy === owner && canDecide(proposal) ? proposal : null;
  }

  async function withJournal<T>(
    proposalId: string,
    missing: T,
    work: (record: {
      key: OwnerMemoryActionReceiptKey;
      requestDigest: string;
      receipt: OwnerMemoryActionReceiptRecord | null;
      assertWriteCurrent(): Promise<void>;
    }) => Promise<T>,
  ): Promise<T> {
    const { owner, assertCurrent, assertWriteCurrent } = await requireScope(proposalId, 'approve');
    const initial = approving(await owned(proposalId, owner), owner);
    if (!initial) return missing;
    const release = await options.lock.acquire(`owner-memory:${owner}:event:${initial.eventId}`);
    try {
      await assertCurrent();
      const proposal = approving(await owned(proposalId, owner), owner);
      if (!proposal || proposal.eventId !== initial.eventId) return missing;
      const { key, requestDigest } = correctionJournalKey(proposal);
      const receipt = await requests.read(key);
      await assertCurrent();
      return await work({ key, requestDigest, receipt, assertWriteCurrent });
    } finally {
      release();
    }
  }

  function settled(
    proposal: EventMemoryCorrectionProposal | null,
    proposalId: string,
    owner: string,
    status: 'approved' | 'rejected',
  ) {
    if (proposal?.status !== status || proposal.proposalId !== proposalId || proposal.ownerUserId !== owner)
      return null;
    const record = projectEventCorrectionRecord(proposal);
    options.emitProposalUpdated(owner, proposal);
    return record;
  }

  function rollback(proposalId: string) {
    return withJournal<TransitionResult>(
      proposalId,
      null,
      async ({ key, requestDigest, receipt, assertWriteCurrent }) => {
        if (receipt && matchesJournal(receipt, key, requestDigest)) return null;
        await assertWriteCurrent();
        if (!(await store.rollbackClaim(proposalId))) return null;
        const reverted = await owned(proposalId, key.ownerUserId);
        return reverted ? projectEventCorrectionRecord(reverted) : null;
      },
    );
  }

  function finalize(proposalId: string, appliedRevision: string) {
    return withJournal<TransitionResult>(
      proposalId,
      null,
      async ({ key, requestDigest, receipt, assertWriteCurrent }) => {
        if (
          !receipt ||
          !matchesJournal(receipt, key, requestDigest) ||
          appliedResult(receipt)?.revision !== appliedRevision
        )
          return null;
        await assertWriteCurrent();
        const updated = await store.finalizeApproval(proposalId, key.ownerUserId, appliedRevision);
        return settled(updated, proposalId, key.ownerUserId, 'approved');
      },
    );
  }

  async function transitionPending(
    request: Extract<ReturnType<typeof eventCorrectionTransitionSchema.parse>, { action: 'claim' | 'reject' }>,
  ) {
    const { proposalId } = request;
    const action = request.action === 'reject' ? 'reject' : 'approve';
    const { owner, grant, assertWriteCurrent } = await requireScope(proposalId, action);
    const proposal = await owned(proposalId, owner);
    if (proposal?.status !== 'pending' || !canDecide(proposal)) return null;
    await assertWriteCurrent();
    if (request.action === 'claim') {
      const claimed = await store.claimForApproval(proposalId, owner);
      return claimed?.ownerUserId === owner && claimed.proposalId === proposalId
        ? projectEventCorrectionRecord(claimed)
        : null;
    }
    if (request.rejectionReason !== (grant.rejectionReason ?? 'No reason provided')) return null;
    const updated = await store.markRejected(proposalId, owner, request.rejectionReason);
    return settled(updated, proposalId, owner, 'rejected');
  }

  return {
    async admitEventCorrectionDecision({ proposalId, action }) {
      const auth = scope(proposalId, action);
      const decidedAt = auth?.grant.decidedAt;
      if (!auth || decidedAt === undefined || !Number.isSafeInteger(decidedAt) || decidedAt < 0) return null;
      await auth.assertCurrent();
      return { decidedAt };
    },
    async readEventCorrection({ proposalId }) {
      const { owner, assertCurrent } = await requireScope(proposalId);
      const proposal = await store.get(proposalId);
      await assertCurrent();
      if (!proposal || proposal.proposalId !== proposalId) return { status: 'missing' };
      if (proposal.ownerUserId !== owner) return { status: 'foreign' };
      return { status: 'owned', proposal: projectEventCorrectionRecord(proposal) };
    },
    async transitionEventCorrection(input) {
      const request = eventCorrectionTransitionSchema.parse(input);
      const { proposalId } = request;
      if (request.action === 'rollback') return rollback(proposalId);
      if (request.action === 'finalize') return finalize(proposalId, request.appliedRevision);

      return transitionPending(request);
    },
    async correctionSourceAvailable({ proposalId, eventId, threadId, messageId }) {
      const { owner, assertCurrent } = await requireScope(proposalId, 'approve');
      const proposal = approving(await owned(proposalId, owner), owner);
      if (
        !proposal ||
        proposal.eventId !== eventId ||
        proposal.source.threadId !== threadId ||
        proposal.source.messageId !== messageId
      )
        return false;
      const event = await events.getEvent(eventId, owner);
      if (
        !event ||
        event.eventId !== eventId ||
        event.ownerUserId !== owner ||
        event.threadId !== threadId ||
        event.messageId !== messageId ||
        eventMemoryRevision(event) !== proposal.expectedRevision
      )
        return false;
      const source = await readEventMemorySource(event, owner, options.sourceReaders);
      await assertCurrent();
      return source.status === 'ready';
    },
    async beginEventCorrectionAction({ proposalId }) {
      const conflict = { status: 'idempotency_conflict' as const };
      return withJournal<JournalResult>(
        proposalId,
        conflict,
        async ({ key, requestDigest, receipt, assertWriteCurrent }) => {
          await assertWriteCurrent();
          const record =
            receipt ??
            (await requests.begin({ ...key, version: 1, requestDigest, status: 'pending', startedAt: Date.now() }));
          if (!matchesJournal(record, key, requestDigest)) return conflict;
          if (record.status === 'pending') return { status: 'pending' };
          const applied = appliedResult(record);
          return applied?.revision ? { status: 'applied', revision: applied.revision } : conflict;
        },
      );
    },
    async finishEventCorrectionAction(input) {
      const request = eventCorrectionActionFinishSchema.parse(input);
      return withJournal(request.proposalId, false, async ({ key, requestDigest, receipt, assertWriteCurrent }) => {
        if (!receipt || !matchesJournal(receipt, key, requestDigest)) return false;
        if (receipt.status === 'applied') {
          return request.status === 'applied' && matchesEffect(appliedResult(receipt), request);
        }
        const evidence = await events.getOwnerActionEvidence(key.memoryId, key.ownerUserId, key.requestId);
        await assertWriteCurrent();
        if (request.status === 'clear') return !evidence && requests.clearPending(key, requestDigest);
        if (!matchesEffect(evidence, request)) return false;
        return requests.complete(
          key,
          requestDigest,
          {
            action: 'correct',
            outcome: 'applied',
            memoryId: key.memoryId,
            revision: request.revision,
            status: request.eventStatus,
          },
          Date.now(),
        );
      });
    },
  };
}
