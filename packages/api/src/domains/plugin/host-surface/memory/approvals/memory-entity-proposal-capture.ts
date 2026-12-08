import type { EntityProposal } from '@cat-cafe/shared';
import {
  entityProposalCaptureRecordSchema,
  entityProposalReadRequestSchema,
  type MemoryEntityProposalCapturePort,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { entityRequestMatches } from '../../../../../routes/entity-proposal-retry.js';
import { readMemoryProposalRetryOrigin } from '../../../../../routes/memory-proposal-retry-origin.js';
import {
  callbackProposalApprovalOrigin,
  publishEntityProposal,
} from '../../../../../routes/wave2-proposal-publication.js';
import type { ApprovalIngress } from '../../../../approval-hub/ApprovalIngress.js';
import type { IEntityProposalStore } from '../../../../approval-hub/stores/ports/IEntityProposalStore.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { projectEntityProposalRecord } from './memory-entity-proposals.js';

export function createMemoryEntityProposalCapture(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: IEntityProposalStore;
  approvalIngress: ApprovalIngress;
}): MemoryEntityProposalCapturePort {
  const { store, approvalIngress } = options;
  const freshReservations = new WeakMap<PluginCallContext, string>();

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const input = caller?.memoryEntityCapture;
    if (!caller || caller.catId === 'user' || !input) throw new Error('Entity proposal capture access denied');
    const check = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    const assertWrite = () => caller.assertWriteCurrent?.();
    await check();
    return { caller, input, check, assertWrite };
  }

  async function readReference(value: { proposalId: string }) {
    const { proposalId } = entityProposalReadRequestSchema.parse(value);
    const auth = await authorize();
    const { caller, input, check } = auth;
    const reserved = await store.getDedupProposalId(caller.userId, input.clientRequestId);
    const proposal = reserved === proposalId ? await store.get(proposalId) : null;
    await check();
    return { ...auth, proposal };
  }

  function project(proposal: EntityProposal) {
    return entityProposalCaptureRecordSchema.parse({
      ...projectEntityProposalRecord(proposal),
      sourceCatId: proposal.sourceCatId,
    });
  }

  return {
    async lookupEntityCapture() {
      const { caller, input, check } = await authorize();
      const id = await store.getDedupProposalId(caller.userId, input.clientRequestId);
      await check();
      return id;
    },
    async reserveEntityCapture() {
      const { caller, input, assertWrite } = await authorize();
      const newId = `ep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      assertWrite();
      const proposalId = await store.reserveDedup(caller.userId, input.clientRequestId, newId);
      if (proposalId === newId) freshReservations.set(caller, proposalId);
      return { proposalId, reserved: proposalId === newId };
    },
    async readEntityCapture(value) {
      const { caller, proposal } = await readReference(value);
      if (!proposal) return { status: 'missing' };
      if (proposal.ownerUserId !== caller.userId) return { status: 'foreign' };
      return { status: 'owned', proposal: project(proposal) };
    },
    async createEntityCapture(value) {
      const { proposalId } = entityProposalReadRequestSchema.parse(value);
      const { caller, input, check, assertWrite } = await authorize();
      if (freshReservations.get(caller) !== proposalId) throw new Error('Proposal capture reservation changed');
      freshReservations.delete(caller);
      if ((await store.getDedupProposalId(caller.userId, input.clientRequestId)) !== proposalId) {
        throw new Error('Entity proposal capture reservation changed');
      }
      await check();
      assertWrite();
      const proposal = await store.create({
        ...input,
        proposalId,
        sourceCatId: caller.catId,
        sourceThreadId: caller.threadId,
        ownerUserId: caller.userId,
        approvalOriginRef: callbackProposalApprovalOrigin(caller, `Entity proposal from ${caller.catId}`),
      });
      return project(proposal);
    },
    async releaseEntityCapture(value) {
      const { proposalId } = entityProposalReadRequestSchema.parse(value);
      const { caller, input, assertWrite } = await authorize();
      assertWrite();
      await store.releaseDedup(caller.userId, input.clientRequestId, proposalId);
    },
    async isEntityCaptureOriginCurrent(value) {
      const { caller, input, proposal, check } = await readReference(value);
      if (!proposal || !entityRequestMatches(proposal, input, caller)) return false;
      const origin = await readMemoryProposalRetryOrigin(approvalIngress, 'F260', proposal);
      await check();
      return origin !== null;
    },
    async publishEntityCapture(value) {
      const { caller, input, proposal, check, assertWrite } = await readReference(value);
      if (!proposal?.approvalOriginRef || !entityRequestMatches(proposal, input, caller)) {
        throw new Error('Entity proposal publication access denied');
      }
      if (proposal.publication?.state === 'anchored') {
        const origin = await readMemoryProposalRetryOrigin(approvalIngress, 'F260', proposal);
        if (!origin) throw new Error('Entity proposal origin no longer eligible');
        await check();
      }
      assertWrite();
      await publishEntityProposal(approvalIngress, store, proposal, proposal.approvalOriginRef);
    },
  };
}
