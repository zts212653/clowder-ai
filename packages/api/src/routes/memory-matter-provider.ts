import type { MatterReadDetails } from '@cat-cafe/shared';
import {
  type MatterDispatchInput,
  matterBusinessFailureSchema,
  matterOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/matter';
import type { z } from 'zod';
import type { ConversationSourceActor } from '../domains/cats/services/session/source/conversation-source-access.js';
import type { PluginCallContext } from '../domains/plugin/carrier/plugin-call-context.js';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';

type MatterInput<Op extends MatterDispatchInput['operation']> = Extract<
  MatterDispatchInput,
  { operation: Op }
>['input'];
type MatterOutput<Op extends keyof typeof matterOutputSchemas> = Promise<z.infer<(typeof matterOutputSchemas)[Op]>>;
type MatterFailure = z.infer<typeof matterBusinessFailureSchema>;
type MatterScope = { ownerUserId: string; threadId: string; invocationId: string };
export type MatterActor = ConversationSourceActor & { invocation?: { threadId: string; triggerMessageId?: string } };

export class MatterRouteError extends Error {
  constructor(
    readonly code: MatterFailure['code'],
    readonly detail?: MatterFailure['detail'],
  ) {
    super(code);
  }
}

export type MatterRouteProvider = (caller: PluginCallContext) => {
  catalog(
    actor: MatterActor,
    input?: MatterInput<'matter.catalog'> & { threadId?: string },
  ): MatterOutput<'matter.catalog'>;
  read(
    actor: MatterActor,
    matterId: string,
    options?: MatterInput<'matter.read'>['options'],
  ): MatterOutput<'matter.read'>;
  readForInvocation(
    scope: MatterScope,
    catId: string,
    matterId: string,
    options?: MatterInput<'matter.read_for_invocation'>['options'],
  ): MatterOutput<'matter.read_for_invocation'>;
  selectSource(actor: MatterActor, input: MatterInput<'matter.select_source'>): MatterOutput<'matter.select_source'>;
  write(actor: MatterActor, input: MatterInput<'matter.write'>): MatterOutput<'matter.write'>;
  writeSnapshot(
    actor: MatterActor,
    matterId: string,
    ref: MatterInput<'matter.write_snapshot'>['ref'],
  ): MatterOutput<'matter.write_snapshot'>;
};

export function createMatterCueReadProvider(provider: MemoryPluginHost) {
  async function attemptReceipt(
    scope: Pick<PluginCallContext, 'userId' | 'catId' | 'threadId' | 'invocationId'>,
    details: MatterReadDetails,
  ) {
    // The caller has already matched this historical receipt to the owner,
    // invocation, and consumer. Keep the consumer's public source visibility.
    const outcome = await provider.attempt(
      { operation: 'matter.read_receipt', input: details },
      { ...scope, publicReply: true, assertCurrent: async () => {} },
    );
    if (outcome.status === 'failed') return undefined;
    const receipt = matterOutputSchemas['matter.read_receipt'].safeParse(outcome.value);
    return receipt.success ? receipt.data : undefined;
  }
  const readMatterDrill = async (scope: MatterScope, catId: string, details: MatterReadDetails) => {
    const { ownerUserId: userId, threadId, invocationId } = scope;
    const read = await attemptReceipt({ userId, catId, threadId, invocationId }, details);
    // A temporary provider failure cannot invalidate an existing source.
    if (!read) throw new MemoryProviderCallError('unknown');
    return read.status === 'current'
      ? { status: 'ok' as const, payload: read.page }
      : {
          status: 'not_available' as const,
          invalidationReason: read.status === 'changed' ? ('source_corrected' as const) : ('scope_revoked' as const),
        };
  };
  return {
    projectMatter: (userId: string, matterId: string) =>
      callMemoryOwner(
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
  notifyOwner?: (userId: string) => void,
): MatterRouteProvider {
  return (caller) => {
    async function invoke<T>(request: MatterDispatchInput, schema: z.ZodType<T>): Promise<T> {
      const outcome = await provider.attempt(request, caller);
      if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
      const response = schema.safeParse(outcome.value);
      if (response.success) return response.data;
      const failure = matterBusinessFailureSchema.safeParse(outcome.value);
      if (failure.success) throw new MatterRouteError(failure.data.code, failure.data.detail);
      throw new MemoryProviderCallError('unknown');
    }

    return {
      catalog: async (actor, options = {}) => {
        const { query, cursor, limit, management, threadId } = options;
        const catalog = await invoke(
          { operation: 'matter.catalog', input: { query, cursor, limit, management } },
          matterOutputSchemas['matter.catalog'],
        );
        if (actor.viewer.type !== 'user' || !threadId) return catalog;

        // Only enrich this authorized page. The plugin groups callback reads itself.
        // project checks source visibility without generating a read receipt.
        const items = await Promise.all(
          catalog.items.map(async (item) => {
            if ('unavailable' in item) return item;
            const { matterId, revision, status } = item;
            const page = await invoke(
              { operation: 'matter.project', input: { matterId } },
              matterOutputSchemas['matter.project'],
            ).catch((error: unknown) => {
              // Preserve explicit access rejections and request failures.
              if (!(error instanceof MemoryProviderCallError)) throw error;
              return null;
            });
            if (!page || page.matter.matterId !== matterId || page.matter.revision !== revision) {
              return { matterId, revision, status, unavailable: true as const };
            }
            return {
              ...item,
              hasThreadSource: page.entries.some(
                (entry) =>
                  entry.status === 'active' && entry.sourceStatus !== 'changed' && entry.source.threadId === threadId,
              ),
            };
          }),
        );
        await caller.assertCurrent();
        return { ...catalog, items };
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
      write: async (_actor, input) => {
        const result = await invoke({ operation: 'matter.write', input }, matterOutputSchemas['matter.write']);
        notifyOwner?.(caller.userId);
        return result;
      },
      writeSnapshot: (_actor, matterId, ref) =>
        invoke(
          { operation: 'matter.write_snapshot', input: { matterId, ref } },
          matterOutputSchemas['matter.write_snapshot'],
        ),
    };
  };
}
