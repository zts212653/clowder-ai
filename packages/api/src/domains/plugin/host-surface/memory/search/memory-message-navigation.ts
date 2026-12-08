import {
  type MemoryMessageNavigationPort,
  type MessageNavigationSourceInput,
  navigationFollowersInputSchema,
  navigationMessageInputSchema,
  navigationThreadInputSchema,
} from '@clowder-ai/plugin-memory-contract/search';

import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../../../cats/services/stores/ports/ThreadStore.js';
import {
  MessageSearchAccessError,
  MessageSearchAuthority,
  type MessageSearchPrincipal,
} from '../../../../memory/message-search-authority.js';
import { projectMessageSourceBody } from '../../../../memory/message-source-context.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

interface NavigationScope {
  input: MessageNavigationSourceInput;
  signal?: AbortSignal;
}

/** Canonical transcript reads for the exact direct-local browser source request. */
export function createMemoryMessageNavigation(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  messageStore: Pick<IMessageStore, 'getById'> & Partial<Pick<IMessageStore, 'getByThreadAfter'>>;
  scopeFor(caller: PluginCallContext): NavigationScope | undefined;
}): MemoryMessageNavigationPort {
  const authority = new MessageSearchAuthority(options);
  const followers = new WeakMap<PluginCallContext, Set<string>>();

  async function readThread(threadId: string, principal: MessageSearchPrincipal, signal?: AbortSignal) {
    try {
      return (await authority.readableThreads({ query: 'navigation', threadId }, principal, { signal })).has(threadId);
    } catch (error) {
      if (error instanceof MessageSearchAccessError) return false;
      throw error;
    }
  }

  async function withinScope<T>(
    threadId: string,
    work: (scope: NavigationScope, principal: MessageSearchPrincipal, caller: PluginCallContext) => Promise<T>,
  ) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller && options.scopeFor(caller);
    if (!caller || !scope || caller.catId !== 'user' || threadId !== scope.input.threadId)
      throw new Error('memory_message_navigation_access_denied');
    scope.signal?.throwIfAborted();
    await caller.assertCurrent();
    const result = await work(scope, { userId: caller.userId, viewer: { type: 'user' } }, caller);
    await caller.assertCurrent();
    scope.signal?.throwIfAborted();
    options.assertActivation();
    return result;
  }

  function canReadMessage(
    caller: PluginCallContext,
    input: MessageNavigationSourceInput,
    messageId: string,
    includeBody: boolean,
  ) {
    const source = messageId === input.messageId;
    if (!includeBody) return source;
    return input.contextCount !== undefined && (source || followers.get(caller)?.has(messageId) === true);
  }

  return {
    async admitNavigationThread(input) {
      const { threadId } = navigationThreadInputSchema.parse(input);
      return withinScope(threadId, async ({ signal }, principal) => ({
        status: (await readThread(threadId, principal, signal)) ? 'allowed' : 'forbidden',
      }));
    },
    async projectNavigationMessage(input) {
      const { threadId, messageId, includeBody } = navigationMessageInputSchema.parse(input);
      return withinScope(threadId, async ({ input: admitted, signal }, principal, caller) => {
        if (!canReadMessage(caller, admitted, messageId, includeBody))
          throw new Error('memory_message_navigation_access_denied');
        if (!(await readThread(threadId, principal, signal))) return null;
        const message = await authority.readableMessage({ threadId, messageId }, principal);
        if (!message || !Number.isFinite(message.timestamp)) return null;
        const body = projectMessageSourceBody(message);
        return { contentRevision: body.contentRevision, ...(includeBody ? { message: body } : {}) };
      });
    },
    async listNavigationFollowers(input) {
      const { threadId, messageId, limit } = navigationFollowersInputSchema.parse(input);
      return withinScope(threadId, async ({ input: admitted, signal }, principal, caller) => {
        if (messageId !== admitted.messageId || limit !== admitted.contextCount)
          throw new Error('memory_message_navigation_access_denied');
        const after = options.messageStore.getByThreadAfter;
        if (!after) throw new Error('Source context reader unavailable');
        if (!(await readThread(threadId, principal, signal))) return [];
        const rows =
          limit > 0 ? await after.call(options.messageStore, threadId, messageId, limit, principal.userId) : [];
        const candidates = rows.filter((row) => row.threadId === threadId && row.id !== messageId).slice(0, limit);
        const snapshot = new Map(candidates.map((row) => [row.id, row]));
        const readable = await Promise.all(
          candidates.map((row) => authority.readableMessage({ threadId, messageId: row.id }, principal, snapshot)),
        );
        const ids = readable.flatMap((row) => (row ? [row.id] : []));
        followers.set(caller, new Set(ids));
        return ids;
      });
    },
  };
}
