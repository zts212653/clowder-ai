import { isDeepStrictEqual } from 'node:util';
import { generateProposalId } from '@cat-cafe/shared';
import {
  eventCorrectionCaptureReferenceSchema,
  eventCorrectionCaptureSourceSchema,
  type MemoryEventCorrectionCapturePort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { type EventMemorySourceReaders, readEventMemorySource } from '../../../../../routes/event-memory-source.js';
import { readMemoryProposalRetryOrigin } from '../../../../../routes/memory-proposal-retry-origin.js';
import {
  callbackProposalApprovalOrigin,
  publishEventMemoryCorrectionProposal,
} from '../../../../../routes/wave2-proposal-publication.js';
import type { ApprovalIngress } from '../../../../approval-hub/ApprovalIngress.js';
import { eventMemoryRevision } from '../../../../memory/EventMemoryStore.js';
import type { EventMemoryCorrectionProposalStore } from '../../../../memory/event/EventMemoryCorrectionProposalStore.js';
import type { EventMemoryPort } from '../../../../memory/event/event-memory-port.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { projectEventCorrectionRecord } from './memory-event-correction-proposals.js';

export function createMemoryEventCorrectionCapture(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: EventMemoryCorrectionProposalStore;
  events: Pick<EventMemoryPort, 'getEvent'>;
  sourceReaders: EventMemorySourceReaders;
  approvalIngress: ApprovalIngress;
}): MemoryEventCorrectionCapturePort {
  const { store, events, sourceReaders, approvalIngress } = options;
  const freshReservations = new WeakMap<PluginCallContext, string>();

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memoryEventCorrectionCapture;
    if (!caller || caller.catId === 'user' || !scope) throw new Error('Event correction capture access denied');
    const check = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    const assertWrite = () => caller.assertWriteCurrent?.();
    await check();
    return { caller, ...scope, check, assertWrite };
  }

  async function readReference(value: { proposalId: string }) {
    const { proposalId } = eventCorrectionCaptureReferenceSchema.parse(value);
    const auth = await authorize();
    const { caller, input, check } = auth;
    const reserved = await store.getDedupProposalId(caller.userId, input.clientRequestId);
    const proposal = reserved === proposalId ? await store.get(proposalId) : null;
    await check();
    return { ...auth, proposal };
  }

  async function readTarget({ caller, input }: Awaited<ReturnType<typeof authorize>>) {
    const event = await events.getEvent(input.eventId, caller.userId);
    return event?.eventId === input.eventId &&
      event.ownerUserId === caller.userId &&
      event.status === 'active' &&
      eventMemoryRevision(event) === input.expectedRevision
      ? event
      : null;
  }

  return {
    async lookupEventCorrectionCapture() {
      const { caller, input, check } = await authorize();
      const proposalId = await store.getDedupProposalId(caller.userId, input.clientRequestId);
      await check();
      return proposalId;
    },
    async readEventCorrectionCapture(value) {
      const { caller, proposal } = await readReference(value);
      if (!proposal) return { status: 'missing' };
      if (proposal.ownerUserId !== caller.userId) return { status: 'foreign' };
      return { status: 'owned', proposal: projectEventCorrectionRecord(proposal) };
    },
    async isEventCorrectionCaptureLatest() {
      const { isLatest, check } = await authorize();
      const latest = await isLatest();
      await check();
      return latest;
    },
    async checkEventCorrectionCaptureSource(value) {
      const { threadId, messageId } = eventCorrectionCaptureSourceSchema.parse(value);
      const auth = await authorize();
      const event = await readTarget(auth);
      if (!event || event.threadId !== threadId || event.messageId !== messageId) return false;
      const source = await readEventMemorySource(event, auth.caller.userId, sourceReaders);
      await auth.check();
      return source.status === 'ready';
    },
    async reserveEventCorrectionCapture() {
      const { caller, input, assertWrite } = await authorize();
      const newId = generateProposalId();
      assertWrite();
      const proposalId = await store.reserveDedup(caller.userId, input.clientRequestId, newId);
      if (proposalId === newId) freshReservations.set(caller, proposalId);
      return { proposalId, reserved: proposalId === newId };
    },
    async createEventCorrectionCapture(value) {
      const { proposalId } = eventCorrectionCaptureReferenceSchema.parse(value);
      const auth = await authorize();
      const { caller, input, check, assertWrite } = auth;
      if (freshReservations.get(caller) !== proposalId) throw new Error('Proposal capture reservation changed');
      freshReservations.delete(caller);
      if ((await store.getDedupProposalId(caller.userId, input.clientRequestId)) !== proposalId) {
        throw new Error('Event correction capture reservation changed');
      }
      const event = await readTarget(auth);
      if (!event || (await readEventMemorySource(event, caller.userId, sourceReaders)).status !== 'ready') {
        throw new Error('Event correction capture source unavailable');
      }
      await check();
      assertWrite();
      const proposal = await store.create({
        ...input,
        proposalId,
        ownerUserId: caller.userId,
        sourceCatId: caller.catId,
        sourceThreadId: caller.threadId,
        sourceInvocationId: caller.invocationId,
        source: { threadId: event.threadId, messageId: event.messageId },
        approvalOriginRef: callbackProposalApprovalOrigin(caller, `Event memory correction from ${caller.catId}`),
      });
      return projectEventCorrectionRecord(proposal);
    },
    async releaseEventCorrectionCapture(value) {
      const { proposalId } = eventCorrectionCaptureReferenceSchema.parse(value);
      const { caller, input, assertWrite } = await authorize();
      assertWrite();
      await store.releaseDedup(caller.userId, input.clientRequestId, proposalId);
    },
    async isEventCorrectionCaptureOriginCurrent(value) {
      const { caller, proposal, check } = await readReference(value);
      if (
        !proposal ||
        proposal.ownerUserId !== caller.userId ||
        proposal.sourceThreadId !== caller.threadId ||
        proposal.sourceCatId !== caller.catId
      )
        return false;
      const origin = await readMemoryProposalRetryOrigin(approvalIngress, 'F321', proposal);
      await check();
      return origin !== null;
    },
    async publishEventCorrectionCapture(value) {
      const { caller, input, proposal, assertWrite } = await readReference(value);
      if (
        !proposal ||
        proposal.ownerUserId !== caller.userId ||
        proposal.sourceThreadId !== caller.threadId ||
        proposal.sourceCatId !== caller.catId ||
        !proposal.approvalOriginRef ||
        proposal.eventId !== input.eventId ||
        proposal.expectedRevision !== input.expectedRevision ||
        proposal.reason !== input.reason ||
        !isDeepStrictEqual(proposal.suggestedPatch, input.suggestedPatch)
      ) {
        throw new Error('Event correction publication access denied');
      }
      assertWrite();
      await publishEventMemoryCorrectionProposal(approvalIngress, store, proposal, proposal.approvalOriginRef);
    },
  };
}
