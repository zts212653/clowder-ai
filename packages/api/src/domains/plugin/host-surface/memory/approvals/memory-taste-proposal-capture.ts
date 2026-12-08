import { isDeepStrictEqual } from 'node:util';
import { type ApprovalOriginRef, generateProposalId, type TasteProposal } from '@cat-cafe/shared';
import {
  type MemoryTasteProposalCapturePort,
  type TasteProposalCaptureInput,
  tasteCaptureCreateSchema,
  tasteCaptureReferenceSchema,
  tasteCaptureRequestSchema,
  tasteProposalCaptureInputSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { z } from 'zod';
import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import { eligibleTasteOrigin, readTasteProposalOrigin } from '../../../../taste/services/taste-proposal-source.js';
import type { ITasteProposalStore } from '../../../../taste/stores/ports/TasteProposalStore.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';
import { projectTasteProposalRecord } from './memory-taste-proposals.js';

export function createMemoryTasteProposalCapture(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  store: ITasteProposalStore;
  messageStore: Pick<IMessageStore, 'getById'>;
  publish(proposal: TasteProposal, origin: ApprovalOriginRef): Promise<unknown>;
}): MemoryTasteProposalCapturePort {
  const { store, messageStore } = options;

  async function authorize(clientRequestId: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memoryTasteCapture;
    if (!caller || caller.catId === 'user' || scope?.input.clientRequestId !== clientRequestId)
      throw new Error('memory_taste_capture_access_denied');
    const check = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    const assertSource = async () => {
      if (!(await eligibleTasteOrigin(messageStore, scope.originMessageId, caller)))
        throw new Error('memory_taste_capture_source_withdrawn');
      await check();
      caller.assertWriteCurrent?.();
    };
    await check();
    return { caller, scope, check, assertSource };
  }

  function project(proposal: TasteProposal) {
    return { ...projectTasteProposalRecord(proposal), sourceMessageId: proposal.sourceMessageId };
  }

  async function readReference(value: z.input<typeof tasteCaptureReferenceSchema>) {
    const { clientRequestId, proposalId } = tasteCaptureReferenceSchema.parse(value);
    const { caller, check } = await authorize(clientRequestId);
    const reserved = await store.getDedupProposalId(caller.userId, clientRequestId);
    if (reserved !== proposalId) throw new Error('memory_taste_capture_reservation_changed');
    const proposal = await store.get(proposalId);
    await check();
    return { proposal: proposal?.userId === caller.userId ? proposal : null, caller, check };
  }

  function reconcileNormalCapture(
    admitted: Exclude<TasteProposalCaptureInput, { target: unknown }>,
    output: Omit<z.infer<typeof tasteCaptureCreateSchema>, 'proposalId' | 'sourceMessageId'>,
  ) {
    const { sourceMessageId: _sourceMessageId, ...expected } = admitted;
    return isDeepStrictEqual(expected, output);
  }

  return {
    async admitTasteCapture(value) {
      const input = tasteProposalCaptureInputSchema.parse(value);
      const { caller, scope, check } = await authorize(input.clientRequestId);
      if (!isDeepStrictEqual(input, scope.input)) throw new Error('memory_taste_capture_access_denied');
      const ready = await eligibleTasteOrigin(messageStore, scope.originMessageId, caller);
      await check();
      return ready ? { status: 'ready', originMessageId: scope.originMessageId } : { status: 'origin_not_eligible' };
    },
    async lookupTasteCapture(value) {
      const { clientRequestId } = tasteCaptureRequestSchema.parse(value);
      const { caller, check } = await authorize(clientRequestId);
      const result = await store.getDedupProposalId(caller.userId, clientRequestId);
      await check();
      return result;
    },
    async reserveTasteCapture(value) {
      const { clientRequestId } = tasteCaptureRequestSchema.parse(value);
      const { caller, assertSource } = await authorize(clientRequestId);
      await assertSource();
      const newId = generateProposalId();
      const proposalId = await store.reserveDedup(caller.userId, clientRequestId, newId);
      return { proposalId, reserved: proposalId === newId };
    },
    async readTasteCapture(value) {
      const { proposal } = await readReference(value);
      return proposal ? project(proposal) : null;
    },
    async createTasteCapture(value) {
      const request = tasteCaptureCreateSchema.parse(value);
      const { clientRequestId, proposalId, sourceMessageId, ...output } = request;
      const { caller, scope, assertSource } = await authorize(clientRequestId);
      const { input, originMessageId } = scope;
      const sameCapture =
        'target' in input
          ? 'correctionTarget' in output && isDeepStrictEqual(input.target, output.correctionTarget)
          : reconcileNormalCapture(input, { ...output, clientRequestId });
      if (
        !sameCapture ||
        sourceMessageId !== originMessageId ||
        (await store.getDedupProposalId(caller.userId, clientRequestId)) !== proposalId
      )
        throw new Error('memory_taste_capture_reservation_changed');
      await assertSource();
      return project(
        await store.create({
          ...request,
          userId: caller.userId,
          catId: caller.catId,
          threadId: caller.threadId,
          approvalOriginRef: { kind: 'message', threadId: caller.threadId, messageId: originMessageId },
        }),
      );
    },
    async releaseTasteCapture(value) {
      const { clientRequestId, proposalId } = tasteCaptureReferenceSchema.parse(value);
      const { caller, check } = await authorize(clientRequestId);
      await check();
      caller.assertWriteCurrent?.();
      await store.releaseDedup(caller.userId, clientRequestId, proposalId);
    },
    async isTasteCaptureOriginCurrent(value) {
      const { proposal, caller, check } = await readReference(value);
      if (!proposal || proposal.catId !== caller.catId || proposal.threadId !== caller.threadId) return false;
      const origin = await readTasteProposalOrigin(proposal, messageStore);
      await check();
      return origin !== null;
    },
    async publishTasteCapture(value) {
      const { proposal, caller, check } = await readReference(value);
      if (!proposal || proposal.catId !== caller.catId || proposal.threadId !== caller.threadId)
        throw new Error('memory_taste_capture_publication_denied');
      const origin = await readTasteProposalOrigin(proposal, messageStore);
      if (!origin) throw new Error('memory_taste_capture_source_withdrawn');
      await check();
      caller.assertWriteCurrent?.();
      await options.publish(proposal, origin);
    },
  };
}
