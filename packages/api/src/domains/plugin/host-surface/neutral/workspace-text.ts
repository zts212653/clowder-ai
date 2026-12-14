import { z } from 'zod';
import { WorkspaceContentSourceService } from '../../../workspace/workspace-content-source.js';
import { resolveWorkspaceContentRoot } from '../../../workspace/workspace-content-source-factory.js';
import { currentPluginOwnerRequestContext } from '../../carrier/plugin-owner-request-context.js';

const textLimit = 16_384;
const requestSchema = z.strictObject({
  worktreeId: z.string().min(1).max(256),
  path: z.string().min(1).max(2048),
  maxBytes: z.number().int().positive().max(textLimit).optional(),
  expectedRevision: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
});
const unavailable = { status: 'unavailable' } as const;

function isTextDocument(path: string): boolean {
  return /\.(?:md|markdown|txt)$/i.test(path) && !path.split(/[\\/]/).some((part) => part.startsWith('.'));
}

export interface PluginWorkspaceTextHost {
  readText(
    input: z.input<typeof requestSchema>,
    signal?: AbortSignal,
  ): Promise<{ readonly status: 'available'; readonly text: string; readonly revision: string } | typeof unavailable>;
}

export function createPluginWorkspaceTextHost(deps: {
  readonly pluginInstanceId: string;
  readonly ownerUserId: string;
  readonly assertCurrent: () => Promise<void>;
  readonly resolveWorktreeRoot?: typeof resolveWorkspaceContentRoot;
}): PluginWorkspaceTextHost {
  return Object.freeze<PluginWorkspaceTextHost>({
    async readText(unsafe, callerSignal) {
      const parsed = requestSchema.safeParse(unsafe);
      if (!parsed.success || !isTextDocument(parsed.data.path)) return unavailable;
      const owner = currentPluginOwnerRequestContext(deps.pluginInstanceId);
      if (owner?.userId !== deps.ownerUserId || !owner.requestIdentity || owner.operation !== 'write')
        return unavailable;
      const { expectedRevision, maxBytes = textLimit, ...locator } = parsed.data;
      const source = new WorkspaceContentSourceService({
        ownerUserId: deps.ownerUserId,
        resolveWorktreeRoot: deps.resolveWorktreeRoot ?? resolveWorkspaceContentRoot,
        maxBytes,
      });
      const assertCurrent = async () => {
        callerSignal?.throwIfAborted();
        await deps.assertCurrent();
        await owner.assertCurrent();
      };
      try {
        await assertCurrent();
        const principal = { userId: owner.userId };
        const verified = await source.resolveFileLocator({ principal, locator });
        if (!isTextDocument(verified.path)) return unavailable;
        const target = { principal, locator: verified };
        const revision = expectedRevision ?? (await source.describe(target)).revision;
        const result = await source.readText({ ...target, expectedRevision: revision });
        await assertCurrent();
        return { status: 'available' as const, text: result.text, revision: result.revision };
      } catch {
        return unavailable;
      }
    },
  });
}
