import {
  type PerspectiveFederatedSourcePort,
  perspectiveGraphInputSchema,
  perspectiveGraphResultSchema,
  perspectiveSearchInputSchema,
  perspectiveSearchResultSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import {
  GraphQueryResolver,
  type GraphQueryResolverCatalog,
  type GraphQueryResolverStore,
} from '../../../../memory/GraphQueryResolver.js';
import type { IKnowledgeResolver } from '../../../../memory/interfaces.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

export function createMemoryPerspectiveSource(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  assertActivation(): void;
  resolver: IKnowledgeResolver;
  catalog?: GraphQueryResolverCatalog;
  stores?: Map<string, GraphQueryResolverStore>;
}): PerspectiveFederatedSourcePort {
  const graph = options.catalog && options.stores ? new GraphQueryResolver(options.catalog, options.stores) : undefined;
  async function acquire(planId: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    if (caller?.userId !== options.ownerUserId || caller.memoryPerspectivePlanId !== planId)
      throw new Error('memory_perspective_access_denied');
    await caller.assertCurrent();
    options.assertActivation();
    return caller;
  }
  return {
    async searchPerspective(input) {
      const { planId, query, options: search } = perspectiveSearchInputSchema.parse(input);
      const caller = await acquire(planId);
      const result = await options.resolver.resolve(query, search);
      await caller.assertCurrent();
      options.assertActivation();
      return perspectiveSearchResultSchema.parse({
        items: result.results.map(({ anchor, title, summary, sourcePath, drillDown, readRef }) => ({
          anchor,
          title,
          summary,
          sourcePath,
          drillDown,
          readRef,
        })),
        meta: {
          degraded: result.meta?.degraded ?? false,
          degradeReason: result.meta?.degradeReason,
          effectiveMode: result.meta?.effectiveMode,
        },
      });
    },
    ...(graph
      ? {
          async resolvePerspectiveGraph(
            input: Parameters<NonNullable<PerspectiveFederatedSourcePort['resolvePerspectiveGraph']>>[0],
          ) {
            const { planId, anchor } = perspectiveGraphInputSchema.parse(input);
            const caller = await acquire(planId);
            const resolved = await graph.resolve(anchor, { depth: 1 });
            await caller.assertCurrent();
            options.assertActivation();
            if (resolved.status === 'candidates') {
              return perspectiveGraphResultSchema.parse({
                status: 'candidates',
                candidates: resolved.candidates.map(({ anchor, title, source, collectionId, readRef }) => ({
                  anchor,
                  title,
                  sourcePath: source,
                  collectionId,
                  readRef,
                })),
              });
            }
            if (resolved.status === 'graph') {
              return perspectiveGraphResultSchema.parse({
                status: 'graph',
                anchor: resolved.resolvedAnchor,
                sourcePath: resolved.resolvedSource,
                collectionId: resolved.resolvedCollectionId,
                readRef: resolved.graph.nodes.find((node) => !node.redacted && node.anchor === resolved.resolvedAnchor)
                  ?.readRef,
              });
            }
            return { status: 'no_match' as const };
          },
        }
      : {}),
  };
}
