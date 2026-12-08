import { addAbortListener } from 'node:events';
import type { RecallScopeV1 } from '@cat-cafe/shared';
import {
  type memoryThreadOverviewDispatchSchema,
  memoryThreadOverviewReadResultSchema,
  memoryThreadOverviewResolveResultSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { z } from 'zod';
import type { MemoryCueOpportunitySeed } from '../../../../cats/services/session/context/recall-opportunity-seed.js';
import { buildCueEnvelope, type MemoryCueResolver } from '../../../../memory/cue/MemoryCueResolverRegistry.js';
import type { PluginInvocationOutcome } from '../../../carrier/host-invocation.js';
import type { PluginCallContext } from '../../../carrier/plugin-call-context.js';
import { MemoryProviderCallError } from '../memory-plugin-host.js';
import { readCurrentThreadOverviewOpening } from './memory-thread-overview-source.js';

const PREFIX = 'thread-overview:';
const OPENING_DEADLINE_MS = 180_000;

type NativeOpeningInput = Parameters<typeof readCurrentThreadOverviewOpening>[0];
type Dispatch = z.infer<typeof memoryThreadOverviewDispatchSchema>;
type Resolve = MemoryCueResolver['resolve'];
type OpeningSeed = Extract<MemoryCueOpportunitySeed, { kind: 'thread_opened' }>;
type Opening = Omit<NativeOpeningInput, 'threadStore' | 'messageStore' | 'sourceMessageId'> & {
  sourceMessageId?: string;
  consumerCatId?: string;
  occurredAt: number;
};

export interface MemoryThreadOverviewCueSource extends MemoryCueResolver {
  prepareOpportunity(input: Opening): Promise<OpeningSeed | null>;
  read(input: {
    scope: RecallScopeV1;
    ownerUserId: string;
    consumerCatId?: string;
    anchor: string;
    expectedRevision: string;
    signal?: AbortSignal;
  }): Promise<z.infer<typeof memoryThreadOverviewReadResultSchema>>;
}

export function createMemoryThreadOverviewCueSource(options: {
  provider: { attempt(request: Dispatch, caller: PluginCallContext): Promise<PluginInvocationOutcome> };
  ownerUserId: string;
  threadStore: NativeOpeningInput['threadStore'];
  messageStore: NativeOpeningInput['messageStore'];
  enabled: () => boolean;
}): MemoryThreadOverviewCueSource {
  const { ownerUserId, threadStore, messageStore, provider } = options;
  const family = 'thread_overview';
  const resolverVersion = 1;

  const resolve: Resolve = async (opportunity, context) => {
    if (
      opportunity.kind !== 'thread_opened' ||
      opportunity.scope.ownerUserId !== ownerUserId ||
      !context.consumerCatId ||
      !options.enabled()
    )
      return [];
    context.signal?.throwIfAborted();

    const shutdown = new AbortController();
    const signals = [shutdown.signal, AbortSignal.timeout(OPENING_DEADLINE_MS)];
    if (context.signal) signals.push(context.signal);
    const signal = AbortSignal.any(signals);
    const { threadId, invocationId } = opportunity.scope;
    const { sourceMessageId } = opportunity.payload;
    let listener: Disposable | undefined;
    const canceled = new Promise<null>((finish) => {
      listener = addAbortListener(signal, () => finish(null));
    });
    try {
      const attempted = provider.attempt(
        { operation: 'cue.thread_overview.resolve', input: {} },
        {
          userId: ownerUserId,
          catId: context.consumerCatId,
          threadId,
          invocationId,
          originTriggerMessageId: sourceMessageId,
          memoryThreadOverview: { kind: 'opening', sourceMessageId, signal },
          assertCurrent: async () => signal.throwIfAborted(),
        },
      );
      const outcome = await Promise.race([attempted, canceled]);
      context.signal?.throwIfAborted();
      if (signal.aborted || !outcome || outcome.status === 'failed') return [];
      const result = memoryThreadOverviewResolveResultSchema.parse(outcome.value);
      return result.records.map(({ overview, reason, background, sourceIds }) =>
        buildCueEnvelope({
          opportunity,
          context,
          family,
          resolverVersion,
          whyNow: reason,
          source: {
            title: overview.title.slice(0, 160),
            summary: `${background}\n来源：${sourceIds.map((id) => `${overview.threadId}#${id}`).join('，')}`,
            anchor: PREFIX + overview.threadId,
            revision: overview.revision,
            visibility: 'owner_private',
            drillFamily: 'thread_overview',
          },
        }),
      );
    } finally {
      listener?.[Symbol.dispose]();
      shutdown.abort();
    }
  };

  return {
    family,
    resolverVersion,
    resolve,

    async prepareOpportunity(input) {
      const { sourceMessageId } = input;
      if (!sourceMessageId || input.ownerUserId !== ownerUserId || !options.enabled()) return null;
      const opening = await readCurrentThreadOverviewOpening({ ...input, sourceMessageId, threadStore, messageStore });
      return opening
        ? {
            kind: 'thread_opened',
            producer: 'owner_message',
            occurredAt: input.occurredAt,
            payload: { sourceMessageId },
          }
        : null;
    },

    async read(input) {
      const { scope, consumerCatId, expectedRevision, anchor, signal } = input;
      if (
        input.ownerUserId !== ownerUserId ||
        scope.ownerUserId !== ownerUserId ||
        !consumerCatId ||
        !anchor.startsWith(PREFIX)
      )
        return { status: 'not_available', invalidationReason: 'scope_revoked' };
      const threadId = anchor.slice(PREFIX.length);
      if (!threadId) return { status: 'not_available', invalidationReason: 'scope_revoked' };
      signal?.throwIfAborted();
      const outcome = await provider.attempt(
        { operation: 'cue.thread_overview.read', input: { threadId, expectedRevision } },
        {
          userId: ownerUserId,
          catId: consumerCatId,
          threadId: scope.threadId,
          invocationId: scope.invocationId,
          memoryThreadOverview: { kind: 'read', threadId, ...(signal ? { signal } : {}) },
          assertCurrent: async () => signal?.throwIfAborted(),
        },
      );
      signal?.throwIfAborted();
      if (outcome.status === 'failed') throw new MemoryProviderCallError(outcome.effect);
      const result = memoryThreadOverviewReadResultSchema.parse(outcome.value);
      if (
        result.status === 'ok' &&
        (result.payload.threadId !== threadId || result.payload.revision !== expectedRevision)
      )
        return { status: 'not_available', invalidationReason: 'scope_revoked' };
      return result;
    },
  };
}
