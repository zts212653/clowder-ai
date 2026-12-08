import { catRegistry, type QuoteContextSource } from '@cat-cafe/shared';
import type { CurationSourcePort, CurationThread } from '@clowder-ai/plugin-memory-contract/curation';
import { readCurationPreference } from '../../../../../config/user-preferences-curation.js';
import {
  readUserPreferences,
  readUserPreferencesStrict,
  updateUserPreferences,
} from '../../../../../config/user-preferences-store.js';
import type { DeliverOpts } from '../../../../../infrastructure/scheduler/types.js';
import {
  projectMessageBundleReadableContent,
  sanitizeRichBlock,
} from '../../../../cats/services/context/MessageBundleSourceProjection.js';
import { compareCursors, cursorFor, parseCursor } from '../../../../cats/services/stores/cursor.js';
import type { IMessageStore, StoredMessage } from '../../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../../../../cats/services/stores/ports/ThreadStore.js';
import { isDeliveredMessage } from '../../../../cats/services/stores/thread-publication-predicates.js';
import { canViewMessage, isSystemUserMessage } from '../../../../cats/services/stores/visibility.js';
import { canAccessThread } from '../../../../guides/guide-state-access.js';
import { isCurationMessageReadable } from '../../../../memory/curation/curation-message-visibility.js';
import { runLunaNative } from '../../../../memory/curation/LunaNativeRun.js';
import { canSelectLunaCurator, resolveRuntimeCurationProvider } from '../../../../memory/curation-provider.js';
import { ensureMemoryOperationsThread, memoryOperationsThreadId } from '../../../../memory/MemoryOperationsThread.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';
import { currentPluginScheduleContext } from '../../../carrier/plugin-schedule-context.js';

// Preserve already persisted provider-session identities across the Host-to-Plugin cutover.
const LEGACY_CURATION_SESSION_REVISION = 'f321-luna-overview-v3';

type OwnerOperation = 'config.get' | 'config.set' | 'status';
type ResolveProvider = typeof resolveRuntimeCurationProvider;
type PublishAttempt = Parameters<CurationSourcePort['publishAttempt']>[0];

export function createMemoryCurationSource(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  projectRoot: string;
  ownerUserId: string;
  threadStore: IThreadStore;
  messageStore: Pick<
    IMessageStore,
    | 'getById'
    | 'getByThread'
    | 'getByThreadAfter'
    | 'getByThreadBefore'
    | 'getLatestVisibleCursor'
    | 'canonicalizeCursor'
  >;
  agentRegistry: Parameters<ResolveProvider>[2];
  executions: NonNullable<Parameters<ResolveProvider>[3]>['executions'];
  readOpeningCapsule?: Parameters<ResolveProvider>[4];
  scheduleTimeZone(): string;
  deliver(options: DeliverOpts): Promise<string>;
  logAttempt?(attempt: PublishAttempt): void;
  reEmbed?(anchor: string, text: string, signal: AbortSignal): Promise<void>;
  resolveProvider?: ResolveProvider;
  invokeProvider?: typeof runLunaNative;
}): CurationSourcePort {
  const { ownerUserId, projectRoot, threadStore, messageStore } = options;

  async function run<T>(
    policy: 'schedule' | 'both' | 'owner',
    operations: readonly OwnerOperation[],
    work: (assertCurrent: () => Promise<void>, signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const scheduled = currentPluginScheduleContext(options.pluginInstanceId);
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const signal =
      policy !== 'owner' &&
      !caller &&
      (scheduled?.contributionId === 'summary-compact' || scheduled?.contributionId === 'thread-overview-backfill')
        ? scheduled.signal
        : undefined;
    const authorizedOwner =
      policy !== 'schedule' &&
      caller?.userId === ownerUserId &&
      caller.catId === 'user' &&
      caller.memoryPrivateOwnerAccess &&
      caller.memoryCuration &&
      operations.includes(caller.memoryCuration);
    if (!signal && !authorizedOwner) throw new Error('memory_curation_access_denied');

    const assertCurrent = async () => {
      options.assertActivation();
      signal?.throwIfAborted();
      if (authorizedOwner) await caller.assertCurrent();
    };
    await assertCurrent();
    const result = await work(assertCurrent, signal);
    await assertCurrent();
    return result;
  }

  function threadView(thread: Thread, status: boolean): CurationThread {
    return {
      id: thread.id,
      title: status ? thread.title?.trim() || '未命名对话' : thread.title || thread.id,
      createdAt: thread.createdAt,
      ...(thread.systemKind ? { systemKind: thread.systemKind } : {}),
    };
  }

  async function readOwnerThread(threadId: string, status = false) {
    const thread = await threadStore.get(threadId);
    if (!thread || thread.deletedAt) return null;
    if (canAccessThread(thread, ownerUserId)) return thread;
    if (
      status &&
      thread.createdBy === 'system' &&
      (await threadStore.list(ownerUserId)).some(({ id }) => id === threadId)
    )
      return thread;
    return null;
  }

  async function requireSource(threadId: string) {
    const thread = await readOwnerThread(threadId);
    if (!thread || thread.systemKind) throw new Error('memory_curation_source_unavailable');
  }

  async function canonicalCursor(threadId: string, cursor: string) {
    const parsed = parseCursor(cursor);
    if (!parsed) return null;
    if (parsed.version === 2) {
      // The canonical position remains usable after the checkpoint message is purged.
      const previous = await messageStore.getById(parsed.id);
      return !previous || previous.threadId === threadId ? cursor : null;
    }
    const canonical = await messageStore.canonicalizeCursor?.(parsed.id, threadId);
    return canonical && parseCursor(canonical)?.version === 2 ? canonical : null;
  }

  async function scanBoundary(threadId: string, cursor?: string | null) {
    if (!cursor) return null;
    const canonical = await canonicalCursor(threadId, cursor);
    if (!canonical) throw new Error('curation_position_unresolved');
    return canonical;
  }

  function provider(threadId: string, curatorCatId: string) {
    const current = readCurationPreference(projectRoot, process.env, readUserPreferencesStrict);
    if (!current.enabled || current.curatorCatId !== curatorCatId) throw new Error('curation_member_binding_changed');
    const resolved = (options.resolveProvider ?? resolveRuntimeCurationProvider)(
      projectRoot,
      curatorCatId,
      options.agentRegistry,
      { purpose: 'summarize', ownerUserId, sourceThreadId: threadId, executions: options.executions },
      options.readOpeningCapsule,
    );
    const account = resolved.accountIdentity ?? resolved.options?.codexAccountLaunch?.accountRevision ?? 'legacy';
    const identity = [resolved.catId, resolved.model, account, LEGACY_CURATION_SESSION_REVISION, projectRoot].join(':');
    return { resolved, identity };
  }

  return {
    readPreference: () =>
      run('both', ['config.get', 'config.set', 'status'], async (_assert, signal) => ({
        stored: (signal ? readUserPreferencesStrict(projectRoot) : readUserPreferences(projectRoot)).memoryCuration,
        defaultEnabled: process.env.F102_ABSTRACTIVE === 'on',
        defaultCuratorCatId: process.env.F321_CURATOR_CAT_ID?.trim() || 'codex6-luna',
      })),
    writePreference: (memoryCuration) =>
      run('both', ['config.set'], async (_assert, signal) => {
        updateUserPreferences(projectRoot, (current) => {
          if (signal) {
            const previous = current.memoryCuration;
            if (
              !memoryCuration.enabled ||
              !(previous?.enabled ?? process.env.F102_ABSTRACTIVE === 'on') ||
              (previous?.startedAt ?? 0) > 0 ||
              memoryCuration.curatorCatId !== previous?.curatorCatId
            ) {
              throw new Error('memory_curation_schedule_preference_denied');
            }
          }
          return { ...current, memoryCuration };
        });
      }),
    describeMember: ({ catId }) =>
      run('owner', ['config.get', 'config.set', 'status'], async () => ({
        modelLabel: catRegistry.tryGet(catId)?.config.displayName ?? catId,
        curationAvailable: canSelectLunaCurator(projectRoot, catId, options.agentRegistry),
      })),
    operationsThread: ({ ensure }) =>
      run('both', ensure ? ['config.set'] : ['config.get', 'config.set', 'status'], () =>
        ensure
          ? ensureMemoryOperationsThread(threadStore, ownerUserId)
          : Promise.resolve(memoryOperationsThreadId(ownerUserId)),
      ),
    scheduleScope: () => run('schedule', [], async () => ({ timeZone: options.scheduleTimeZone() })),
    listThreads: () =>
      run('both', ['status'], async (_assert, signal) => {
        const status = !signal;
        const ids = [...new Set((await threadStore.list(ownerUserId)).map(({ id }) => id))];
        const canonical = await threadStore.getMany?.(ids, { recoverMissing: false });
        const threads = canonical ? [...canonical.values()] : await Promise.all(ids.map((id) => threadStore.get(id)));
        return threads.flatMap((thread) =>
          thread &&
          !thread.deletedAt &&
          (canAccessThread(thread, ownerUserId) || (status && thread.createdBy === 'system'))
            ? [threadView(thread, status)]
            : [],
        );
      }),
    readThread: ({ threadId }) =>
      run('schedule', [], async () => {
        const thread = await readOwnerThread(threadId);
        return thread ? threadView(thread, false) : null;
      }),
    hasStatusSource: ({ threadId, messageId }) =>
      run('owner', ['status'], async () => {
        if (!(await readOwnerThread(threadId, true))) return false;
        const message = await messageStore.getById(messageId);
        return Boolean(
          message &&
            message.threadId === threadId &&
            !message.deletedAt &&
            !message._tombstone &&
            (message.userId === ownerUserId || isSystemUserMessage(message)) &&
            isDeliveredMessage(message),
        );
      }),
    hasReadableSource: ({ threadId, messageId }) =>
      run('schedule', [], async () => {
        await requireSource(threadId);
        const message = await messageStore.getById(messageId);
        return Boolean(message && isCurationMessageReadable(message, ownerUserId, threadId));
      }),
    lastActivity: ({ threadId }) =>
      run('schedule', [], async () => {
        await requireSource(threadId);
        return (await messageStore.getByThread(threadId, 1, ownerUserId))[0]?.timestamp ?? null;
      }),
    latestCursor: ({ threadId }) =>
      run('schedule', [], async () => {
        await requireSource(threadId);
        return (await messageStore.getLatestVisibleCursor(threadId, { viewerUserId: ownerUserId }))?.cursor ?? null;
      }),
    canonicalizeCursor: ({ threadId, cursor }) =>
      run('schedule', [], async () => {
        await requireSource(threadId);
        return canonicalCursor(threadId, cursor);
      }),
    readBatch: ({ threadId, after, limit, startedAt, until }) =>
      run('schedule', [], async () => {
        await requireSource(threadId);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('invalid_curation_batch_limit');
        const position = await scanBoundary(threadId, after);
        const target = await scanBoundary(threadId, until);
        const baseline =
          !position && startedAt !== undefined
            ? (await messageStore.getByThreadBefore(threadId, startedAt, 1, undefined, ownerUserId)).at(-1)
            : undefined;
        const page = await messageStore.getByThreadAfter(threadId, position ?? baseline?.id, limit, undefined, {
          unresolvedCursorPolicy: 'empty',
          includeQueuedCatMessages: true,
          includeRecalledUserMessages: true,
        });
        const last = page.at(-1);
        const reachesTarget = target && last && compareCursors(cursorFor(last), target) >= 0;
        const scanned = target ? page.filter((message) => compareCursors(cursorFor(message), target) <= 0) : page;
        const readable = scanned.filter(
          (message) =>
            message.timestamp >= (startedAt ?? 0) && isCurationMessageReadable(message, ownerUserId, threadId),
        );
        const messages = await Promise.all(readable.map((message) => projectMessageFrame(message, messageStore)));
        await requireSource(threadId);
        return {
          messages,
          scannedMessages: scanned.map((message) => ({
            id: message.id,
            cursor: cursorFor(message),
            tokenCount: Math.ceil(message.content.length / 4),
          })),
          scanIncomplete: page.length === limit && !reachesTarget,
        };
      }),
    resolveProvider: ({ threadId, curatorCatId }) =>
      run('schedule', [], async () => {
        await requireSource(threadId);
        const { resolved, identity } = provider(threadId, curatorCatId);
        return { identity, modelId: resolved.model };
      }),
    invokeNative: (input) =>
      run('schedule', [], async (assertCurrent, signal) => {
        await requireSource(input.threadId);
        const { resolved, identity } = provider(input.threadId, input.curatorCatId);
        if (input.providerIdentity !== identity) throw new Error('curation_provider_binding_changed');
        await assertCurrent();
        const { text, success, modelId, sessionId, usage } = await (options.invokeProvider ?? runLunaNative)({
          userId: ownerUserId,
          provider: resolved,
          prompt: input.prompt,
          instructions: input.instructions,
          workingDirectory: projectRoot,
          signal,
          sessionId: input.sessionId,
        });
        await requireSource(input.threadId);
        return { text, success, modelId, sessionId, usage };
      }),
    publishAttempt: (attempt) =>
      run('schedule', [], async (assertCurrent) => {
        const threadId = await ensureMemoryOperationsThread(threadStore, ownerUserId);
        await assertCurrent();
        options.logAttempt?.(attempt);
        await options.deliver({ threadId, userId: 'scheduler', content: attempt.content });
      }),
    reEmbed: ({ anchor, text }) =>
      run('schedule', [], async (assertCurrent, signal) => {
        if (!anchor.startsWith('thread-')) throw new Error('memory_curation_source_unavailable');
        await requireSource(anchor.slice('thread-'.length));
        await assertCurrent();
        if (signal) await options.reEmbed?.(anchor, text, signal);
      }),
  };
}

export async function projectMessageFrame(message: StoredMessage, store: Pick<IMessageStore, 'getById'>) {
  const author = message.catId ?? 'user';
  const blocks = message.contentBlocks ?? [];
  const content = projectMessageBundleReadableContent({
    content: message.content,
    contentBlocks: blocks.filter((block) => block.type !== 'context_attachment' || block.attachment.kind !== 'quote'),
    extra: { rich: { v: 1, blocks: (message.extra?.rich?.blocks ?? []).map(sanitizeRichBlock) } },
  });
  const quotes = await Promise.all(
    blocks.flatMap((block) =>
      block.type === 'context_attachment' && block.attachment.kind === 'quote' ? [projectQuote(block.attachment)] : [],
    ),
  );
  return {
    id: message.id,
    heading: `[message ${message.id}] [${new Date(message.timestamp).toISOString()}] [author ${author}]`,
    parts: [{ heading: `[Body author ${author}]`, text: content }, ...quotes.flat()],
  };

  async function projectQuote(attachment: { source: QuoteContextSource; text: string; comment?: string }) {
    const { source } = attachment;
    const linked = source.kind !== 'workspace_file' && source.kind !== 'collective_message' ? source : null;
    const sourceMessage = linked ? await store.getById(linked.messageId) : null;
    const sourceAuthor =
      sourceMessage &&
      linked &&
      sourceMessage.threadId === linked.threadId &&
      sourceMessage.userId === message.userId &&
      !sourceMessage.deletedAt &&
      !sourceMessage._tombstone &&
      canViewMessage(sourceMessage, { type: 'user' })
        ? (sourceMessage.catId ?? 'user')
        : 'unknown (see source coordinate)';
    const coordinate =
      source.kind === 'workspace_file'
        ? source.path
        : source.kind === 'collective_message'
          ? 'collective:' +
            JSON.stringify([source.serviceInstanceId, source.collectiveId, source.channelId, source.eventId])
          : `${source.threadId}#${source.messageId}`;
    return [
      { heading: `[Quoted text; author ${sourceAuthor}; source ${coordinate}]`, text: attachment.text },
      { heading: `[Comment author ${author}; outer message ${message.id}]`, text: attachment.comment ?? '' },
    ];
  }
}
