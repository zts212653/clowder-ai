import {
  type MemoryTasteBrowseSourcePort,
  type TasteViewDispatch,
  tasteBrowseCorrectionReadInputSchema,
  tasteBrowseProposalReadInputSchema,
  tasteBrowseThreadReadInputSchema,
  tasteViewDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/taste';
import {
  readApprovedTasteProposal,
  readTasteApprovalFacts,
  readTasteProvenanceFacts,
  readVisibleTasteThread,
  type TasteSourceReaders,
} from '../../../../../routes/taste-browse-source.js';
import {
  tasteMemoryId,
  tasteSourceAnchor,
  validTasteSourcePath,
} from '../../../../memory/taste/taste-memory-identity.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

/** Current Host storage and visibility facts for one admitted browser Taste read. */
export function createMemoryTasteBrowseSourcePort(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  assertActivation(): void;
  readers: TasteSourceReaders;
  readScope(caller: PluginCallContext): TasteViewDispatch | undefined;
}): MemoryTasteBrowseSourcePort {
  const admitted = new WeakSet<PluginCallContext>();
  const owner = options.ownerUserId;
  const readers = options.readers;

  async function check(caller: PluginCallContext) {
    options.assertActivation();
    await caller.assertCurrent();
    options.assertActivation();
  }

  async function authorize(provenance: boolean, sourcePath?: string) {
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller && options.readScope(caller);
    if (!caller || !scope || !admitted.has(caller) || provenance !== (scope.operation === 'taste.view.source'))
      throw new Error('memory_taste_browse_access_denied');
    if (sourcePath !== undefined) {
      const isPrivate = sourcePath.startsWith('private/taste/');
      if (
        !validTasteSourcePath(sourcePath) ||
        (isPrivate && caller.memoryPrivateOwnerAccess !== true) ||
        (!isPrivate && scope.input.publicationStatus === 'not_published') ||
        (scope.operation !== 'taste.view.list' && tasteMemoryId(sourcePath) !== scope.input.memoryId)
      )
        throw new Error('memory_taste_browse_access_denied');
    }
    await check(caller);
    return caller;
  }

  return {
    async admitTasteBrowse(value) {
      const dispatch = tasteViewDispatchSchema.parse(value);
      const caller = currentPluginCallContext(options.pluginInstanceId);
      const scope = caller && options.readScope(caller);
      if (
        !scope ||
        !caller ||
        caller.userId !== owner ||
        caller.catId !== 'user' ||
        caller.threadId !== 'default' ||
        dispatch.operation !== scope.operation ||
        dispatch.input.publicationStatus !== scope.input.publicationStatus ||
        ('memoryId' in dispatch.input &&
          'memoryId' in scope.input &&
          (dispatch.input.memoryId !== scope.input.memoryId || dispatch.input.revision !== scope.input.revision))
      )
        return false;
      await check(caller);
      admitted.add(caller);
      return true;
    },
    async readTasteBrowseApproval(value) {
      const input = tasteBrowseProposalReadInputSchema.parse(value);
      const caller = await authorize(false, input.sourcePath);
      const proposal = await readApprovedTasteProposal(input, owner, readers);
      const facts = proposal ? await readTasteApprovalFacts(proposal, owner, readers) : null;
      await check(caller);
      return facts;
    },
    async readTasteBrowseProvenance(value) {
      const input = tasteBrowseProposalReadInputSchema.parse(value);
      const caller = await authorize(true, input.sourcePath);
      const proposal = await readApprovedTasteProposal(input, owner, readers);
      const facts = proposal
        ? await readTasteProvenanceFacts(proposal, owner, readers)
        : { state: 'unavailable' as const };
      await check(caller);
      return facts;
    },
    async listTasteBrowseCorrections(value) {
      const { sourcePath } = tasteBrowseCorrectionReadInputSchema.parse(value);
      const caller = await authorize(false, sourcePath);
      const anchor = tasteSourceAnchor(sourcePath);
      const proposals = await readers.proposalStore.listCorrectionsBySource?.(owner, anchor, 100);
      await check(caller);
      return (
        proposals?.flatMap((proposal) => {
          const target = proposal.correctionTarget;
          if (proposal.userId !== owner || target?.sourceAnchor !== anchor) return [];
          return [
            {
              proposalId: proposal.id,
              status: proposal.status,
              sourceCatId: proposal.catId,
              sourceThreadId: proposal.threadId,
              createdAt: proposal.createdAt,
              ...(proposal.rejectionReason ? { rejectionReason: proposal.rejectionReason } : {}),
              target,
            },
          ];
        }) ?? []
      );
    },
    async readTasteBrowseThread(value) {
      const { threadId } = tasteBrowseThreadReadInputSchema.parse(value);
      const caller = await authorize(false);
      const thread = await readVisibleTasteThread(threadId, owner, readers);
      await check(caller);
      return thread ? { threadId, title: thread.title?.trim() || null } : null;
    },
  };
}
