import { createCatId, type MatterReadDetails } from '@cat-cafe/shared';
import {
  MATTER_DIRECTORY_UNAVAILABLE,
  type MatterDispatchInput,
  matterBusinessFailureSchema,
  matterOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/matter';
import type { z } from 'zod';
import type { ReadMatterDrill } from '../domains/memory/cue/MemoryCueSourceReader.js';
import type { MatterMemoryService } from '../domains/memory/matters/MatterMemoryService.js';
import { matterOpeningDirectory } from '../domains/memory/matters/matter-opening-directory.js';
import { MatterMemoryError } from '../domains/memory/matters/matter-source.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type { MatterRouteProvider } from './memory-matter-routes.js';

export async function readMatterOpeningPrompt(
  provider: MemoryPluginHost,
  caller: PluginCallContext,
  legacy?: MatterMemoryService,
) {
  if (legacy && provider.canUseHostMemory()) {
    return provider.runHostMemory(async () => {
      await caller.assertCurrent();
      return matterOpeningDirectory(legacy, caller.userId, createCatId(caller.catId), caller.threadId, {
        invocationId: caller.invocationId,
      });
    });
  }
  const outcome = await provider.attempt({ operation: 'matter.opening', input: {} }, caller);
  if (outcome.status === 'failed') return MATTER_DIRECTORY_UNAVAILABLE;
  const response = matterOutputSchemas['matter.opening'].safeParse(outcome.value);
  return response.success ? response.data : MATTER_DIRECTORY_UNAVAILABLE;
}

export function createMatterCueReadProvider(provider: MemoryPluginHost, legacy?: MatterMemoryService) {
  async function attemptReceipt(
    scope: Pick<PluginCallContext, 'userId' | 'catId' | 'threadId' | 'invocationId'>,
    details: MatterReadDetails,
  ) {
    if (legacy && provider.canUseHostMemory()) {
      return provider.runHostMemory(() => legacy.readReceipt(scope.userId, createCatId(scope.catId), details, true));
    }
    // The caller has already matched this historical receipt to the owner,
    // invocation, and consumer. Keep the consumer's public source visibility.
    const outcome = await provider.attempt(
      { operation: 'matter.read_receipt', input: details },
      { ...scope, memoryPublicReply: true, assertCurrent: async () => {} },
    );
    if (outcome.status === 'failed') return undefined;
    const receipt = matterOutputSchemas['matter.read_receipt'].safeParse(outcome.value);
    return receipt.success ? receipt.data : undefined;
  }
  const readMatterDrill: ReadMatterDrill = async (scope, catId, details) => {
    const { ownerUserId: userId, threadId, invocationId } = scope;
    const read = await attemptReceipt({ userId, catId, threadId, invocationId }, details);
    // A temporary provider failure cannot invalidate an existing source.
    if (!read) throw new MemoryProviderCallError('unknown');
    return read.status === 'current'
      ? { status: 'ok', payload: read.page }
      : {
          status: 'not_available',
          invalidationReason: read.status === 'changed' ? 'source_corrected' : 'scope_revoked',
        };
  };
  return {
    projectMatter: (userId: string, matterId: string) =>
      legacy && provider.canUseHostMemory()
        ? provider.runHostMemory(() => legacy.project({ userId, viewer: { type: 'user' } }, matterId))
        : callMemoryOwner(
            provider,
            { operation: 'matter.project', input: { matterId } },
            matterOutputSchemas['matter.project'],
            userId,
          ),
    readMatterReceipt: async (...args: Parameters<typeof attemptReceipt>) =>
      (await attemptReceipt(...args)) ?? { status: 'not_available' as const },
    readMatterDrill,
  };
}

export function createMatterRouteProvider(
  provider: MemoryPluginHost,
  legacy?: MatterMemoryService,
): MatterRouteProvider {
  return (caller) => {
    if (legacy && provider.canUseHostMemory()) {
      const use = <T>(operation: () => T | Promise<T>) =>
        provider.runHostMemory(async () => {
          await caller.assertCurrent();
          return operation();
        });
      return {
        catalog: (...args) => use(() => legacy.catalog(...args)),
        read: (...args) => use(() => legacy.read(...args)),
        readForInvocation: (...args) => use(() => legacy.readForInvocation(...args)),
        selectSource: (...args) => use(() => legacy.selectSource(...args)),
        write: (...args) => use(() => legacy.write(...args)),
        writeSnapshot: (...args) => use(() => legacy.writeSnapshot(...args)),
      };
    }
    async function invoke<T>(request: MatterDispatchInput, schema: z.ZodType<T>): Promise<T> {
      const outcome = await provider.attempt(request, caller);
      if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
      const response = schema.safeParse(outcome.value);
      if (response.success) return response.data;
      const failure = matterBusinessFailureSchema.safeParse(outcome.value);
      if (failure.success) throw new MatterMemoryError(failure.data.code, failure.data.detail);
      throw new MemoryProviderCallError('unknown');
    }

    return {
      catalog: (_actor, options = {}) => {
        const { query, cursor, limit, management } = options;
        return invoke(
          { operation: 'matter.catalog', input: { query, cursor, limit, management } },
          matterOutputSchemas['matter.catalog'],
        );
      },
      read: (_actor, matterId, options = {}) =>
        invoke({ operation: 'matter.read', input: { matterId, options } }, matterOutputSchemas['matter.read']),
      readForInvocation: (_scope, _catId, matterId, options = {}) =>
        invoke(
          { operation: 'matter.read_for_invocation', input: { matterId, options } },
          matterOutputSchemas['matter.read_for_invocation'],
        ),
      selectSource: (_actor, input) =>
        invoke({ operation: 'matter.select_source', input }, matterOutputSchemas['matter.select_source']),
      write: (_actor, input) => invoke({ operation: 'matter.write', input }, matterOutputSchemas['matter.write']),
      writeSnapshot: (_actor, matterId, ref) =>
        invoke(
          { operation: 'matter.write_snapshot', input: { matterId, ref } },
          matterOutputSchemas['matter.write_snapshot'],
        ),
    };
  };
}
