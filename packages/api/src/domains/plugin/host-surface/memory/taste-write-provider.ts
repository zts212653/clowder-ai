import type { TasteMemoryOwnerAction, TasteProposal } from '@cat-cafe/shared';
import { tasteWriteOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import type { OwnerMemoryActionCoordinator } from '../../../memory/owner/OwnerMemoryActionCoordinator.js';
import type { TasteMemoryLifecycleService } from '../../../memory/taste/TasteMemoryLifecycleService.js';
import { tasteMemoryId } from '../../../memory/taste/taste-memory-identity.js';
import type { TasteApprovalCoordinator } from '../../../taste/services/approveTasteProposal.js';
import type { WriteVignetteResult } from '../../../taste/services/writeVignette.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

/** Host authorizes and records the decision; the admitted writer owns the Taste effects. */
export function createTasteWriteProvider(
  provider: MemoryPluginHost,
  receipts: OwnerMemoryActionCoordinator,
  repository: TasteApprovalCoordinator,
  legacy?: { lifecycle: TasteMemoryLifecycleService; approve(proposal: TasteProposal): Promise<WriteVignetteResult> },
) {
  const execute = (owner: string, memoryId: string, sourcePath: string, command: TasteMemoryOwnerAction) => {
    const input = { sourcePath, memoryId, command };
    const scope = { privateOwnerAccess: sourcePath.startsWith('private/taste/') };
    return receipts.execute(
      { ownerUserId: owner, lane: 'taste', memoryId, requestId: command.requestId, command },
      {
        recover: () =>
          callMemoryOwner(
            provider,
            { operation: 'taste.recover', input },
            tasteWriteOutputSchemas['taste.recover'],
            owner,
            scope,
          ),
        run: () =>
          callMemoryOwner(
            provider,
            { operation: 'taste.mutate', input },
            tasteWriteOutputSchemas['taste.mutate'],
            owner,
            scope,
          ),
      },
    );
  };
  return {
    async approveVignette(proposal: TasteProposal) {
      if (legacy && provider.canUseHostMemory()) return provider.runHostMemory(() => legacy.approve(proposal));
      const {
        id,
        catId,
        scene,
        quote,
        tags,
        takeaway,
        dimension,
        privacy,
        createdAt,
        decisionDigest,
        legacyPublicationRecovery,
      } = proposal;
      const result = await callMemoryOwner(
        provider,
        {
          operation: 'taste.approve_vignette',
          input: {
            id,
            catId,
            scene,
            quote,
            tags,
            takeaway,
            dimension,
            privacy,
            createdAt,
            decisionDigest,
            legacyPublicationRecovery,
          },
        },
        tasteWriteOutputSchemas['taste.approve_vignette'],
        proposal.userId,
      );
      if ('error' in result) throw new Error('Taste vignette publication failed');
      return result;
    },
    async executeOwnerAction(owner: string, memoryId: string, sourcePath: string, command: TasteMemoryOwnerAction) {
      if (legacy && provider.canUseHostMemory()) {
        return provider.runHostMemory(() => legacy.lifecycle.executeOwnerAction(owner, memoryId, sourcePath, command));
      }
      const release = await repository.lock.acquire(repository.lockKey());
      try {
        return await execute(owner, memoryId, sourcePath, command);
      } finally {
        release();
      }
    },
    applyApprovedCorrectionUnderTargetLock(input: {
      ownerUserId: string;
      sourcePath: string;
      expectedRevision: string;
      patch: Extract<TasteMemoryOwnerAction, { action: 'correct' }>['patch'];
      requestId: string;
    }) {
      if (legacy && provider.canUseHostMemory()) {
        return provider.runHostMemory(() => legacy.lifecycle.applyApprovedCorrectionUnderTargetLock(input));
      }
      const { ownerUserId, sourcePath, expectedRevision, patch, requestId } = input;
      return execute(ownerUserId, tasteMemoryId(sourcePath), sourcePath, {
        action: 'correct',
        expectedRevision,
        patch,
        requestId,
      });
    },
  };
}
