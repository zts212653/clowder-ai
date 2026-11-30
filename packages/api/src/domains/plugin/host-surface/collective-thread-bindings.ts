import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withOwnerOperationRequest } from '../carrier/plugin-owner-operation-context.js';
import type { InstalledPluginOperations } from '../operations/plugin-operation-routes.js';

const threadBindingsReadSchema = z
  .object({
    bindings: z
      .array(
        z
          .object({
            catId: z.string().min(1).max(160),
            threadId: z.string().min(1).max(500),
          })
          .strict(),
      )
      .max(10_000),
  })
  .passthrough();

export interface CollectiveThreadBinding {
  readonly catId: string;
  readonly threadId: string;
}

export interface CollectiveThreadBindingReader {
  /**
   * Current Collective thread bindings for this owner, or `undefined` when the
   * plugin cannot prove them (not installed, action absent, revoked, failed).
   * `undefined` must be treated as "not bound" by the caller.
   */
  read(input: {
    readonly ownerUserId: string;
    readonly catId: string;
    readonly threadId: string;
  }): Promise<readonly CollectiveThreadBinding[] | undefined>;
}

/**
 * Host-side consumption of the Collective owner's narrow, read-only binding
 * projection. The plugin owns the binding truth (its private route state); this
 * reader only authenticates an owner read and validates the narrow payload.
 *
 * The plugin-side action is `binding/threads` and returns `{ bindings:
 * [{ catId, threadId }] }`. Until that action ships, reads resolve to
 * `undefined`, which the capability projection treats as "not bound" — the safe
 * default that keeps ordinary threads free of Collective MCP servers.
 */
export function createCollectiveThreadBindingReader(
  operations: Pick<InstalledPluginOperations, 'runAction'>,
  pluginId = 'official.collective-connector',
): CollectiveThreadBindingReader {
  return {
    async read({ ownerUserId, catId, threadId }) {
      if (!ownerUserId || !catId || !threadId) return undefined;
      const controller = new AbortController();
      try {
        const result = await withOwnerOperationRequest(
          {
            pluginId,
            operationKey: 'binding',
            actionId: 'threads',
            userId: ownerUserId,
            requestId: randomUUID(),
            signal: controller.signal,
            assertCurrent: () => controller.signal.throwIfAborted(),
          },
          () => operations.runAction(pluginId, 'binding', 'threads', {}),
        );
        if (!result.matched || result.status !== 200) return undefined;
        const parsed = threadBindingsReadSchema.safeParse(result.body?.data);
        return parsed.success ? parsed.data.bindings : undefined;
      } catch {
        return undefined;
      } finally {
        controller.abort();
      }
    },
  };
}
