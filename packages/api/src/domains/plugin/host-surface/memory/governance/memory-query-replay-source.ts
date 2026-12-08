import {
  type QueryReplaySourcePort,
  queryReplayInputSchema,
  resolveQueryReplayInputSchema,
} from '@clowder-ai/plugin-memory-contract/governance';
import type { IKnowledgeResolver } from '../../../../memory/interfaces.js';
import type { LibraryCatalog } from '../../../../memory/LibraryCatalog.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createQueryReplaySource(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  assertActivation(): void;
  resolver: IKnowledgeResolver;
  catalog?: Pick<LibraryCatalog, 'get'>;
}): QueryReplaySourcePort {
  async function admit(captureId: number) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    if (
      caller?.catId !== 'user' ||
      caller.userId !== options.ownerUserId ||
      caller.memoryQueryReplay?.captureId !== captureId
    )
      return null;
    await caller.assertCurrent();
    options.assertActivation();
    return caller;
  }

  function isVisible(id: string) {
    const manifest = options.catalog?.get(id);
    if (!manifest) return id === 'project:legacy' || id === 'global:legacy';
    return (
      manifest.sensitivity === 'public' ||
      manifest.sensitivity === 'internal' ||
      manifest.ownerUserId === options.ownerUserId
    );
  }

  return {
    async admitQueryReplay(input) {
      return Boolean(await admit(queryReplayInputSchema.parse(input).captureId));
    },
    async resolveQueryReplay(input) {
      const request = resolveQueryReplayInputSchema.parse(input);
      const caller = await admit(request.captureId);
      if (!caller || request.capturedCollectionIds.some((id) => !isVisible(id))) return { status: 'forbidden' };
      const authorizedCollections = (request.options.collections ?? []).flatMap((id) => {
        const manifest = options.catalog?.get(id);
        return manifest?.ownerUserId === options.ownerUserId ? [manifest.id] : [];
      });
      const resolved = await options.resolver.resolve(request.query, { ...request.options, authorizedCollections });
      const groups = resolved.collectionGroups ?? [];
      await caller.assertCurrent();
      options.assertActivation();
      if (
        request.capturedCollectionIds.some((id) => !isVisible(id)) ||
        groups.some(({ collectionId }) => !isVisible(collectionId))
      )
        return { status: 'forbidden' };
      return {
        status: 'ready',
        resolverVersion: resolved.resolverVersion,
        collectionGroups: groups.map(({ collectionId, items }) => ({
          collectionId,
          anchors: items.map(({ anchor }) => anchor),
        })),
      };
    },
  };
}
