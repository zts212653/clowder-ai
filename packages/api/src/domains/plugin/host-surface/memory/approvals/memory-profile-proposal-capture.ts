import { createCatId, generateProposalId, type ProfileUpdateProposal } from '@cat-cafe/shared';
import {
  PROFILE_CAPSULE_RELATIVE_PATH,
  profileCorpusRelativePath,
  relationshipPrimerRelativePath,
} from '@cat-cafe/shared/profile-contract';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import {
  type MemoryProfileProposalCapturePort,
  profileProposalCaptureCreateSchema,
  profileProposalCaptureRecordSchema,
  profileProposalCaptureReferenceSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { profileUpdateProposed } from '../../../../../infrastructure/telemetry/instruments.js';
import {
  buildProfileUpdateCardBlock,
  summarizeProfileProposalDiff,
} from '../../../../../routes/profile-update-card-block.js';
import {
  isEligibleProfileOrigin,
  profileUpdateRetryMatches,
} from '../../../../../routes/profile-update-proposal-input.js';
import {
  publishProfileUpdateApproval,
  releaseEmptyProfileReservation,
} from '../../../../../routes/profile-update-proposal-publication.js';
import type { ApprovalIngress } from '../../../../approval-hub/ApprovalIngress.js';
import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import {
  type IProfileUpdateProposalStore,
  ProfileUpdateReservationLostError,
} from '../../../../cats/services/stores/ports/ProfileUpdateProposalStore.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

interface ProfileCaptureState {
  originMessageId?: string;
  relationshipKey?: string;
  proposalId?: string;
  mayCreate?: boolean;
  createdHere?: true;
  notified?: true;
  recoveryConfirmed?: true;
}

export function createMemoryProfileProposalCapture(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  proposalStore: IProfileUpdateProposalStore;
  messageStore: Pick<IMessageStore, 'getById'>;
  resolveRelationshipKey(userId: string, catId: string): string;
  approvalIngress: ApprovalIngress;
  notifyCreated(userId: string, proposal: ProfileUpdateProposal): void;
}): MemoryProfileProposalCapturePort {
  const { proposalStore, messageStore, approvalIngress } = options;
  const captures = new WeakMap<PluginCallContext, ProfileCaptureState>();

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryProfileCapture;
    if (!caller || caller.catId === 'user' || !grant) throw new Error('Profile capture access denied');
    const check = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    await check();
    let state = captures.get(caller);
    if (!state) {
      state = {};
      captures.set(caller, state);
    }
    return { caller, ...grant, state, check, assertWrite: () => caller.assertWriteCurrent?.() };
  }

  async function readReference(value: { proposalId: string }) {
    const { proposalId } = profileProposalCaptureReferenceSchema.parse(value);
    const auth = await authorize();
    if (!auth.state.originMessageId) throw new Error('Profile capture source is not authorized');
    const proposal = auth.state.proposalId === proposalId ? await proposalStore.get(proposalId) : null;
    await auth.check();
    return { ...auth, proposal };
  }

  return {
    async admitProfileCapture() {
      const { caller, isLatest, state, check } = await authorize();
      if (!(await isLatest())) return { status: 'stale_ignored' };
      const originMessageId = caller.originTriggerMessageId ?? caller.a2aTriggerMessageId;
      if (!originMessageId) return { status: 'missing_origin' };
      const source = await messageStore.getById(originMessageId);
      await check();
      if (!isEligibleProfileOrigin(source, caller.userId, caller.threadId)) return { status: 'origin_not_eligible' };
      state.originMessageId = originMessageId;
      return { status: 'ready', originMessageId };
    },
    async lookupProfileCapture() {
      const { caller, input, state, check } = await authorize();
      if (!state.originMessageId) throw new Error('Profile capture source is not authorized');
      if (!input.clientRequestId) return null;
      const proposalId = await proposalStore.getDedupProposalId(caller.userId, input.clientRequestId);
      await check();
      if (proposalId) state.proposalId = proposalId;
      return proposalId;
    },
    async readProfileCapture(value) {
      const { caller, proposal } = await readReference(value);
      if (!proposal) return { status: 'missing' };
      if (proposal.createdBy !== caller.userId) return { status: 'foreign' };
      const {
        proposalId,
        status,
        createdBy,
        sourceCatId,
        sourceThreadId,
        targetLayer,
        baseContentHash,
        afterContent,
        rationale,
        signalProvenance,
      } = proposal;
      return {
        status: 'owned',
        proposal: profileProposalCaptureRecordSchema.parse({
          proposalId,
          status,
          createdBy,
          sourceCatId,
          sourceThreadId,
          targetLayer,
          baseContentHash,
          afterContent,
          rationale,
          signalProvenance,
        }),
      };
    },
    async confirmProfileCaptureRecovery(value) {
      const { caller, input, state, proposal, check, assertWrite } = await readReference(value);
      if (!proposal || !profileUpdateRetryMatches(proposal, input, caller)) return 'reservation_changed';
      const { sourceMessageId, sourceThreadId } = proposal.signalProvenance;
      const source = sourceMessageId ? await messageStore.getById(sourceMessageId) : null;
      await check();
      if (!isEligibleProfileOrigin(source, caller.userId, sourceThreadId)) return 'origin_not_eligible';
      assertWrite();
      const cached = input.clientRequestId
        ? await proposalStore.reserveDedup(caller.userId, input.clientRequestId, proposal.proposalId)
        : proposal.proposalId;
      if (cached !== proposal.proposalId) return 'reservation_changed';
      state.recoveryConfirmed = true;
      return 'ready';
    },
    async resolveProfileCapturePrimer() {
      const { caller, input, state } = await authorize();
      if (input.targetLayer !== 'primer') throw new Error('Profile capture primer is not authorized');
      try {
        const relationshipKey = options.resolveRelationshipKey(caller.userId, caller.catId);
        state.relationshipKey = relationshipKey;
        return { status: 'ready', relationshipKey };
      } catch (error) {
        return { status: 'invalid_persona', error: error instanceof Error ? error.message : 'invalid profile persona' };
      }
    },
    async reserveProfileCapture() {
      const { caller, input, state, assertWrite } = await authorize();
      if (!state.originMessageId) throw new Error('Profile capture source is not authorized');
      if (state.proposalId) throw new Error('Profile capture is already reserved');
      const newId = generateProposalId();
      assertWrite();
      const proposalId = input.clientRequestId
        ? await proposalStore.reserveDedup(caller.userId, input.clientRequestId, newId)
        : newId;
      state.proposalId = proposalId;
      state.mayCreate = newId === proposalId;
      return { proposalId, reserved: state.mayCreate };
    },
    async createProfileCapture(value) {
      const { proposalId, beforeContent } = profileProposalCaptureCreateSchema.parse(value);
      const { caller, input, state, assertWrite } = await authorize();
      const { originMessageId, relationshipKey } = state;
      if (!originMessageId || proposalId !== state.proposalId || !state.mayCreate) {
        throw new Error('Profile capture reservation changed');
      }
      state.mayCreate = false;
      if (input.sourceMessageId && input.sourceMessageId !== originMessageId) {
        throw new Error('Profile capture source is not authorized');
      }
      if (input.targetLayer === 'primer' && !relationshipKey)
        throw new Error('Profile capture primer is not authorized');
      const targetPath = relationshipKey
        ? relationshipPrimerRelativePath(relationshipKey)
        : input.targetLayer === 'capsule'
          ? PROFILE_CAPSULE_RELATIVE_PATH
          : profileCorpusRelativePath();
      const revision = profileRevisionOf(beforeContent);
      if (input.expectedRevision && revision !== input.expectedRevision)
        throw new Error('Profile capture revision changed');
      assertWrite();
      try {
        const proposal = await proposalStore.create({
          proposalId,
          clientRequestId: input.clientRequestId,
          sourceThreadId: caller.threadId,
          sourceInvocationId: caller.invocationId,
          sourceCatId: createCatId(caller.catId),
          targetLayer: input.targetLayer,
          targetPath,
          beforeContent,
          baseContentHash: revision.slice('sha256:'.length),
          afterContent: input.afterContent,
          rationale: input.rationale,
          signalProvenance: {
            kind: input.signalKind,
            sourceThreadId: caller.threadId,
            sourceMessageId: originMessageId,
          },
          createdBy: caller.userId,
        });
        state.createdHere = true;
        return { status: 'created', proposalId: proposal.proposalId, proposalStatus: proposal.status };
      } catch (error) {
        if (error instanceof ProfileUpdateReservationLostError) return { status: 'reservation_changed' };
        throw error;
      }
    },
    async releaseProfileCapture(value) {
      const { proposalId } = profileProposalCaptureReferenceSchema.parse(value);
      const { caller, input, state, assertWrite } = await authorize();
      if (state.proposalId !== proposalId) throw new Error('Profile capture reservation changed');
      assertWrite();
      await releaseEmptyProfileReservation(proposalStore, caller.userId, input.clientRequestId, proposalId);
    },
    async publishProfileCapture(value) {
      const { caller, input, state, proposal, assertWrite } = await readReference(value);
      if (
        !proposal ||
        (!state.createdHere && !state.recoveryConfirmed) ||
        !profileUpdateRetryMatches(proposal, input, caller)
      ) {
        throw new Error('Profile capture publication access denied');
      }
      assertWrite();
      let messageId: string;
      if (proposal.publication) {
        const envelope = await publishProfileUpdateApproval(approvalIngress, proposalStore, proposal);
        messageId = envelope.approvalCardRef.messageId;
      } else {
        const found =
          proposal.cardMessageId ??
          (await approvalIngress.recoverLegacyCard({
            producerId: 'F231',
            canonicalProposalId: proposal.proposalId,
            ownerUserId: proposal.createdBy,
            cardThreadId: proposal.sourceThreadId,
            cardBlockId: buildProfileUpdateCardBlock(proposal).id,
          }));
        if (!found) return { status: 'legacy_card_unavailable' };
        if (!proposal.cardMessageId) await proposalStore.setCardMessageId(proposal.proposalId, found);
        messageId = found;
      }
      if (state.createdHere && !state.notified) {
        options.notifyCreated(caller.userId, proposal);
        profileUpdateProposed.add(1, {
          'agent.id': caller.catId,
          'signal.kind': input.signalKind,
          'target.layer': input.targetLayer,
        });
        state.notified = true;
      }
      return { status: 'visible', messageId, diff: summarizeProfileProposalDiff(proposal) };
    },
  };
}
