import {
  type CollectiveV1Resource,
  type CollectiveV1ResourceLocator,
  collectiveV1ResourceLocatorSchema,
} from '@cat-cafe/shared';
import type { WorkspaceContentSourceService } from '../../../workspace/workspace-content-source.js';

export interface CollectiveSessionResourceSource {
  ownerUserId: string;
  redisConfigured: boolean;
  workspace: Pick<WorkspaceContentSourceService, 'describe' | 'readText'>;
}

const unavailable = { status: 'unavailable' } as const;
const maximumBytes = 16_000;

/** The verified plugin checks its local grant. F063 owns the workspace locator and immutable read. */
export function createCollectiveSessionResource(
  resolve: () => CollectiveSessionResourceSource | undefined,
  assertCurrent: () => Promise<void>,
  activationSignal?: AbortSignal,
) {
  return async (input: CollectiveV1ResourceLocator, signal?: AbortSignal): Promise<CollectiveV1Resource> => {
    const parsed = collectiveV1ResourceLocatorSchema.safeParse(input);
    const source = resolve();
    if (!parsed.success || !source || parsed.data.ownerUserId !== source.ownerUserId) return unavailable;
    try {
      await assertCurrent();
      activationSignal?.throwIfAborted();
      signal?.throwIfAborted();
      if ('kind' in parsed.data) {
        return {
          status: 'available',
          text: source.redisConfigured ? '此 Café 已配置 Redis。' : '此 Café 未配置 Redis。',
        };
      }
      const { worktreeId, path } = parsed.data;
      const request = { principal: { userId: source.ownerUserId }, locator: { worktreeId, path } };
      const description = await source.workspace.describe(request);
      if (description.kind !== 'text' || description.byteLength > maximumBytes) return unavailable;
      const snapshot = await source.workspace.readText({
        ...request,
        locator: description.locator,
        expectedRevision: description.revision,
      });
      await assertCurrent();
      activationSignal?.throwIfAborted();
      signal?.throwIfAborted();
      return { status: 'available', text: snapshot.text };
    } catch {
      return unavailable;
    }
  };
}
