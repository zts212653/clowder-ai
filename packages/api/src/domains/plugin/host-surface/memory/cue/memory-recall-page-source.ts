import { catRegistry } from '@cat-cafe/shared';
import {
  cueRecallMessageInputSchema,
  cueRecallMetadataInputSchema,
  cueRecallProfileNamesInputSchema,
  cueRecallRepliesInputSchema,
  cueRecallSourceViewSchema,
  cueRecallTasteProposalInputSchema,
  cueRecallThreadInputSchema,
  type MemoryRecallPageSourcePort,
} from '@clowder-ai/plugin-memory-contract/cue';
import type Database from 'better-sqlite3';
import { memoryInvocationAccess } from '../../../../../routes/memory-invocation-access.js';
import type { RecallPageSourceReaders } from '../../../../../routes/memory-recall-page.js';
import { visibleRecallThreads } from '../../../../../routes/memory-recall-query.js';
import { recallCueViewReader } from '../../../../../routes/recall-cue-view.js';
import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import { resolveThreadMessageVisibility } from '../../../../cats/services/stores/visibility.js';
import { canAccessThread } from '../../../../guides/guide-state-access.js';
import { eligibleOwnerMessage } from '../../../../memory/people/PersonMemorySourceBundleResolver.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

type RecallNativeReaders = RecallPageSourceReaders & {
  threadStore: NonNullable<RecallPageSourceReaders['threadStore']>;
  messageStore?: RecallPageSourceReaders['messageStore'] & Partial<Pick<IMessageStore, 'getById'>>;
};

export function createMemoryRecallPageSource(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  assertActivation(): void;
  evidenceDb: Database.Database;
  readers: RecallNativeReaders;
}): MemoryRecallPageSourcePort {
  const { readers } = options;
  const visibleThreads = new WeakMap<PluginCallContext, Promise<Map<string, string>>>();
  let persistedCue:
    | Database.Statement<[string, string, string, string, string, string, string, string], { present: 1 }>
    | undefined;

  async function read<T>(work: (caller: PluginCallContext) => Promise<T>, allowThreadEvents = false) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = allowThreadEvents ? caller?.memoryRecallThreadEvents : undefined;
    if (
      caller?.catId !== 'user' ||
      (grant ? caller.threadId !== grant.threadId : caller.userId !== options.ownerUserId || !caller.memoryRecallPage)
    )
      throw new Error('memory_recall_page_access_denied');
    await caller.assertCurrent();
    const output = await work(caller);
    await caller.assertCurrent();
    options.assertActivation();
    return output;
  }

  function listedThreads(caller: PluginCallContext) {
    let visible = visibleThreads.get(caller);
    if (!visible) {
      visible = visibleRecallThreads(caller.userId, readers.threadStore);
      visibleThreads.set(caller, visible);
    }
    return visible;
  }

  async function visibleThread(threadId: string, owner: string) {
    const thread = await readers.threadStore.get(threadId);
    if (!thread || thread.deletedAt) return null;
    if (canAccessThread(thread, owner)) return thread;
    return thread.createdBy === 'system' && (await readers.threadStore.list(owner)).some((row) => row.id === threadId)
      ? thread
      : null;
  }

  async function pageThread(caller: PluginCallContext, threadId: string) {
    const requestedThreadId = caller.memoryRecallPage?.threadId;
    return (!requestedThreadId || requestedThreadId === threadId) && (await listedThreads(caller)).has(threadId);
  }

  async function authorizeCue(
    caller: PluginCallContext,
    coordinate: Parameters<MemoryRecallPageSourcePort['readRecallCueMetadata']>[0],
  ) {
    const { userId: owner, memoryRecallThreadEvents: grant } = caller;
    const { threadId, invocationId, resolverFamily } = coordinate;
    if (!grant) {
      if (!(await pageThread(caller, threadId))) return false;
      return (await memoryInvocationAccess(readers, owner, threadId, invocationId)).status === 200;
    }
    if (grant.threadId !== threadId || (resolverFamily === 'matter' && !grant.includeMatter)) return false;
    if (!(await visibleThread(threadId, owner))) return false;
    // Historic F200 rows outlive the volatile invocation registry.
    persistedCue ??= options.evidenceDb.prepare(`
      SELECT 1 AS present FROM memory_cue_events
      WHERE owner_user_id=? AND thread_id=? AND invocation_id=? AND cue_id=?
        AND resolver_family=? AND source_anchor=? AND source_revision=? AND consumer_cat_id=?
      LIMIT 1
    `);
    return !!persistedCue.get(
      owner,
      threadId,
      invocationId,
      coordinate.cueId,
      resolverFamily,
      coordinate.sourceAnchor,
      coordinate.sourceRevision,
      coordinate.consumerCatId,
    );
  }

  return {
    async admitRecallThreadEvents(input) {
      const { threadId } = cueRecallThreadInputSchema.parse(input);
      const caller = currentPluginCallContext(options.pluginInstanceId);
      const grant = caller?.memoryRecallThreadEvents;
      if (caller?.catId !== 'user' || caller.threadId !== threadId || grant?.threadId !== threadId) return null;
      return read(
        async ({ userId }) => ((await visibleThread(threadId, userId)) ? { includeMatter: grant.includeMatter } : null),
        true,
      );
    },
    listRecallThreads() {
      return read(async (caller) =>
        [...(await listedThreads(caller))]
          .filter(([id]) => !caller.memoryRecallPage?.threadId || id === caller.memoryRecallPage.threadId)
          .map(([id, title]) => ({ id, title })),
      );
    },
    readRecallThread(input) {
      const { threadId } = cueRecallThreadInputSchema.parse(input);
      return read(async (caller) => {
        const thread = await visibleThread(threadId, caller.userId);
        if (!thread) return null;
        return { ...(thread.title?.trim() ? { title: thread.title.trim() } : {}) };
      }, true);
    },
    readRecallMessage(input) {
      const { threadId, messageId, requireOwnerAuthorship } = cueRecallMessageInputSchema.parse(input);
      return read(async ({ userId }) => {
        if (!(await visibleThread(threadId, userId))) return false;
        const store = readers.messageStore?.getById
          ? readers.messageStore
          : (readers.eventSources?.sourceReaders.messageStore ?? readers.tasteSources?.sourceReaders.messageStore);
        const message = await store?.getById?.(messageId);
        if (!message || message.threadId !== threadId) return false;
        if (requireOwnerAuthorship) return eligibleOwnerMessage(message, { ownerUserId: userId });
        return (
          message.userId === userId &&
          !message.deletedAt &&
          resolveThreadMessageVisibility({ includeQueuedUserMessages: true }, userId)(message)
        );
      }, true);
    },
    readRecallTasteProposal(input) {
      const { proposalId } = cueRecallTasteProposalInputSchema.parse(input);
      return read(async ({ userId }) => {
        const proposal = await readers.tasteSources?.sourceReaders.proposalStore.get(proposalId);
        if (!proposal || proposal.userId !== userId) return null;
        const origin = proposal.approvalOriginRef;
        const messageId =
          proposal.sourceMessageId ??
          (origin?.kind === 'message' && origin.threadId === proposal.threadId ? origin.messageId : undefined);
        return { status: proposal.status, threadId: proposal.threadId, messageId, vignettePath: proposal.vignettePath };
      }, true);
    },
    readRecallProfileNames(input) {
      const { relationshipKey } = cueRecallProfileNamesInputSchema.parse(input);
      return read(
        async () =>
          Object.values(catRegistry.getAllConfigs())
            .filter((cat) => cat.relationshipKey === relationshipKey)
            .map((cat) => cat.nickname || cat.displayName),
        true,
      );
    },
    readRecallReplies(input) {
      const { threadId, limit } = cueRecallRepliesInputSchema.parse(input);
      return read(async (caller) => {
        if (!(await pageThread(caller, threadId))) return [];
        const owner = caller.userId;
        if (!(await visibleThread(threadId, owner))) return [];
        if (!readers.messageStore) throw new Error('Recall reply source unavailable');
        const messages = readers.messageStore.getThreadReplyProjection
          ? await readers.messageStore.getThreadReplyProjection(threadId, owner, limit)
          : await readers.messageStore.getByThread(threadId, limit, owner);
        return messages.map(({ id, catId, timestamp, timelineOrderAt, extra }) => ({
          id,
          catId,
          timestamp,
          timelineOrderAt,
          ...(extra
            ? {
                extra: {
                  isExplicitPost: extra.isExplicitPost,
                  ...(extra.stream
                    ? {
                        stream: {
                          invocationId: extra.stream.invocationId,
                          turnInvocationId: extra.stream.turnInvocationId,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        }));
      });
    },
    readRecallCueMetadata(input) {
      const coordinate = cueRecallMetadataInputSchema.parse(input);
      const { threadId, invocationId, cueId, resolverFamily, sourceAnchor, sourceRevision, consumerCatId } = coordinate;
      return read(async (caller) => {
        if (resolverFamily !== 'matter' && resolverFamily !== 'thread_overview') return null;
        if (!(await authorizeCue(caller, coordinate))) return null;
        const owner = caller.userId;
        const {
          anchor: _anchor,
          invocationId: _invocation,
          cueId: _cue,
          sourceRevision: _revision,
          ...view
        } = await recallCueViewReader(
          { ownerUserId: owner, threadId },
          async () => ({ href: null }),
          readers.cueSourceReader,
        )({
          invocation_id: invocationId,
          cue_id: cueId,
          resolver_family: resolverFamily,
          source_anchor: sourceAnchor,
          source_revision: sourceRevision,
          consumer_cat_id: consumerCatId,
        });
        return cueRecallSourceViewSchema.parse(view);
      }, true);
    },
  };
}
