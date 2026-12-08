import type { CatId } from '@cat-cafe/shared';
import type { MemoryThreadOverviewPort } from '@clowder-ai/plugin-memory-contract/cue';
import { readCurationPreference } from '../../../../../config/user-preferences-curation.js';
import { buildSearchableMessageContent } from '../../../../cats/services/stores/message-content-projection.js';
import type { IMessageStore, StoredMessage } from '../../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../../../../cats/services/stores/ports/ThreadStore.js';
import { canViewMessage, isTimelinePublished } from '../../../../cats/services/stores/visibility.js';
import { canAccessThread } from '../../../../guides/guide-state-access.js';
import { isCurationMessageReadable } from '../../../../memory/curation/curation-message-visibility.js';
import { runLunaNative } from '../../../../memory/curation/LunaNativeRun.js';
import { resolveRuntimeCurationProvider } from '../../../../memory/curation-provider.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';
import { projectMessageFrame } from '../governance/memory-curation-source.js';

type ThreadReaders = Pick<IThreadStore, 'get' | 'list'>;
type MessageReaders = Pick<IMessageStore, 'getById' | 'getByThread' | 'getByThreadAfter'>;
type ResolveProvider = typeof resolveRuntimeCurationProvider;

async function readableThread(threadStore: ThreadReaders, ownerUserId: string, threadId: string) {
  const thread = await threadStore.get(threadId);
  return thread && canAccessThread(thread, ownerUserId) && !thread.deletedAt && !thread.systemKind ? thread : null;
}

/** The first canonical Owner message counts queued Owner predecessors without presenting their bodies. */
export async function readCurrentThreadOverviewOpening(input: {
  threadStore: ThreadReaders;
  messageStore: MessageReaders;
  ownerUserId: string;
  threadId: string;
  sourceMessageId: string;
  signal?: AbortSignal;
}) {
  const { threadStore, messageStore, ownerUserId, threadId, sourceMessageId, signal } = input;
  signal?.throwIfAborted();
  const thread = await readableThread(threadStore, ownerUserId, threadId);
  if (thread?.createdBy !== ownerUserId) return null;
  signal?.throwIfAborted();
  const source = await messageStore.getById(sourceMessageId);
  if (!source || !isOpening(source)) return null;

  let cursor: string | undefined;
  while (true) {
    signal?.throwIfAborted();
    const page = await messageStore.getByThreadAfter(threadId, cursor, 200, ownerUserId, {
      includeQueuedUserMessages: true,
    });
    signal?.throwIfAborted();
    const first = page.find(ownedMessage);
    if (first) return first.id === sourceMessageId && isOpening(first) ? first : null;
    if (page.length < 200 || page.some((message) => message.id === sourceMessageId)) return null;
    cursor = page.at(-1)?.id;
  }

  function ownedMessage(message: StoredMessage) {
    return message.catId === null && message.userId === ownerUserId && !message.source;
  }

  function isOpening(message: StoredMessage) {
    return (
      message.threadId === threadId &&
      ownedMessage(message) &&
      !message.deletedAt &&
      !message._tombstone &&
      !message.recall &&
      message.visibility !== 'whisper' &&
      isTimelinePublished(message)
    );
  }
}

export function createMemoryThreadOverviewPort(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  projectRoot: string;
  ownerUserId: string;
  threadStore: ThreadReaders;
  messageStore: MessageReaders;
  agentRegistry: Parameters<ResolveProvider>[2];
  executions: NonNullable<Parameters<ResolveProvider>[3]>['executions'];
  readOpeningCapsule?: Parameters<ResolveProvider>[4];
  readPreference?: () => { enabled: boolean; curatorCatId: string };
  resolveProvider?: ResolveProvider;
  invokeProvider?: typeof runLunaNative;
}): MemoryThreadOverviewPort {
  const { projectRoot, ownerUserId, threadStore, messageStore } = options;
  const preference = options.readPreference ?? (() => readCurationPreference(projectRoot));
  type Scope = {
    readonly threadId: string;
    readonly catId: CatId;
    readonly signal?: AbortSignal;
    readonly openingMessageId?: string;
  };

  async function run<T>(
    selection: { openingOnly: true } | { threadId: string },
    work: (scope: Scope) => Promise<T>,
  ): Promise<T> {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryThreadOverview;
    if (!grant || caller.userId !== ownerUserId || caller.catId === 'user') {
      throw new Error('memory_thread_overview_access_denied');
    }
    if (grant.kind === 'read' && (!('threadId' in selection) || grant.threadId !== selection.threadId)) {
      throw new Error('memory_thread_overview_access_denied');
    }
    if (grant.kind === 'opening' && 'threadId' in selection && selection.threadId === caller.threadId) {
      throw new Error('memory_thread_overview_access_denied');
    }
    const assertCurrent = async () => {
      grant.signal?.throwIfAborted();
      await caller.assertCurrent();
      options.assertActivation();
      grant.signal?.throwIfAborted();
    };
    await assertCurrent();
    const result = await work({
      threadId: caller.threadId,
      catId: caller.catId as CatId,
      signal: grant.signal,
      ...(grant.kind === 'opening' ? { openingMessageId: grant.sourceMessageId } : {}),
    });
    await assertCurrent();
    return result;
  }

  const opening = ({ threadId, openingMessageId, signal }: Scope) =>
    openingMessageId
      ? readCurrentThreadOverviewOpening({
          threadStore,
          messageStore,
          threadId,
          sourceMessageId: openingMessageId,
          ownerUserId,
          signal,
        })
      : Promise.resolve(null);

  const canRead = (message: StoredMessage, threadId: string, catId: CatId) =>
    isCurationMessageReadable(message, ownerUserId, threadId) && canViewMessage(message, { type: 'cat', catId });
  const threadResult = (thread: Pick<Thread, 'id' | 'title'>) => ({ threadId: thread.id, title: thread.title ?? '' });

  return {
    readOpening: () =>
      run({ openingOnly: true }, async (scope) => {
        if (!preference().enabled) return null;
        const source = await opening(scope);
        return source ? projectMessageFrame(source, messageStore) : null;
      }),

    listReadableThreads: () =>
      run({ openingOnly: true }, async (scope) => {
        if (!preference().enabled || !(await opening(scope))) return [];
        const threads = await threadStore.list(ownerUserId);
        return threads
          .filter(
            (thread) =>
              canAccessThread(thread, ownerUserId) &&
              !thread.deletedAt &&
              !thread.systemKind &&
              thread.id !== scope.threadId,
          )
          .sort((left, right) => left.id.localeCompare(right.id))
          .map(threadResult);
      }),

    readThread: ({ threadId }) =>
      run({ threadId }, async () => {
        const thread = await readableThread(threadStore, ownerUserId, threadId);
        return thread ? threadResult(thread) : null;
      }),

    readRecentMessages: ({ threadId }) =>
      run({ threadId }, async (scope) => {
        if (!(await readableThread(threadStore, ownerUserId, threadId)))
          return { allCurationReadable: false, rows: [] };
        const messages = await messageStore.getByThread(threadId, 100, ownerUserId);
        const readable = messages.filter((message) => canRead(message, threadId, scope.catId));
        return {
          allCurationReadable: readable.length === messages.length,
          rows: readable.map((message) => ({
            messageId: message.id,
            speaker: message.catId ?? 'user',
            text: buildSearchableMessageContent(message),
            consumerReadable: true,
          })),
        };
      }),

    hasReadableSources: ({ threadId, messageIds }) =>
      run({ threadId }, async (scope) => {
        if (!messageIds.length || !(await readableThread(threadStore, ownerUserId, threadId))) return false;
        const messages = await Promise.all(messageIds.map((id) => messageStore.getById(id)));
        return messages.every(
          (message, index) => message && message.id === messageIds[index] && canRead(message, threadId, scope.catId),
        );
      }),

    invokeNative: ({ prompt, instructions }) =>
      run({ openingOnly: true }, async (scope) => {
        const { enabled, curatorCatId } = preference();
        if (!enabled || !(await opening(scope))) throw new Error('memory_thread_overview_opening_unavailable');
        const provider = (options.resolveProvider ?? resolveRuntimeCurationProvider)(
          projectRoot,
          curatorCatId,
          options.agentRegistry,
          { ownerUserId, sourceThreadId: scope.threadId, purpose: 'recall', executions: options.executions },
          options.readOpeningCapsule,
        );
        const { text, success, modelId, elapsedMs, usage } = await (options.invokeProvider ?? runLunaNative)({
          userId: ownerUserId,
          provider,
          prompt,
          instructions,
          workingDirectory: projectRoot,
          signal: scope.signal,
        });
        return { text, success, modelId, elapsedMs, usage };
      }),
  };
}
