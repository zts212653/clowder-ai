import { randomUUID } from 'node:crypto';
import { type MessageSearchInput, type MessageSearchResponse, messageSearchResponseSchema } from '@cat-cafe/shared';
import {
  type ConversationSourceReaders,
  canReadConversationSourceThread,
  readInvocationSourceAccess,
} from '../../domains/cats/services/session/source/conversation-source-access.js';
import type { Viewer } from '../../domains/cats/services/stores/visibility.js';
import type { PluginInvocationOutcome } from '../../domains/plugin/carrier/host-invocation.js';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';

export interface MessageSearchCaller {
  userId: string;
  viewer: Viewer;
  /** Bound by authenticated invocation or ingress. */
  source?: { threadId: string; messageId: string };
  publicReply?: boolean;
  authority?: Partial<Pick<PluginCallContext, 'invocationId' | 'threadId' | 'ownerAuthProvenance' | 'assertCurrent'>>;
}
export interface MessageSearchReader {
  search(
    input: MessageSearchInput,
    principal: MessageSearchCaller,
    execution?: { signal?: AbortSignal; deadlineAt?: number; onTrace?: (trace: Record<string, unknown>) => void },
  ): Promise<MessageSearchResponse>;
}

type MessageSearchTransport = {
  attempt(
    input: { operation: 'search.messages'; input: MessageSearchInput },
    caller: PluginCallContext,
    signal?: AbortSignal,
  ): Promise<PluginInvocationOutcome>;
};

export class MessageSearchAccessError extends Error {
  readonly statusCode = 403;
}

export class MessageSelectionError extends Error {
  readonly statusCode = 409;
}

export class MessageSearchProviderUnavailable extends Error {
  constructor() {
    super('Message search unavailable');
  }
}

/** Keep admission in the kernel and send bounded retrieval through the plugin carrier. */
export function createMessageSearchPluginProvider(
  provider: MessageSearchTransport,
  readers: ConversationSourceReaders,
): MessageSearchReader {
  return {
    async search(input, principal, execution = {}) {
      if (!principal.userId) throw new MessageSearchAccessError('Search identity is not accessible');
      const { authority, source, publicReply, viewer, userId } = principal;
      const deadlineAt = Math.min(execution.deadlineAt ?? Infinity, Date.now() + 15_000);
      const timeoutError = new DOMException('Message search deadline exceeded', 'TimeoutError');
      const controller = new AbortController();
      const signal = execution.signal ? AbortSignal.any([controller.signal, execution.signal]) : controller.signal;
      signal.throwIfAborted();
      if (Date.now() >= deadlineAt) throw timeoutError;
      let stop: (() => void) | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
      });
      const timeout = setTimeout(() => controller.abort(timeoutError), Math.max(0, deadlineAt - Date.now()));
      const assertCurrent = async () => {
        signal.throwIfAborted();
        if (Date.now() >= deadlineAt) throw timeoutError;
        await authority?.assertCurrent?.();
        signal.throwIfAborted();
      };
      const verify = async () => {
        await assertCurrent();
        const actor = { userId, viewer, publicReply, signal };
        if (input.threadId && !(await canReadConversationSourceThread(readers, actor, input.threadId)))
          throw new MessageSearchAccessError('Thread is not accessible');
        if (source) {
          const access = await readInvocationSourceAccess(readers, actor, source);
          if (access !== 'available')
            throw new MessageSearchAccessError(
              access === 'thread_unavailable'
                ? 'Invocation source thread is not accessible'
                : 'Invocation source is not accessible',
            );
        }
        await assertCurrent();
      };
      const run = async () => {
        await verify();
        const outcome = await provider.attempt(
          { operation: 'search.messages', input },
          {
            userId,
            catId: viewer.type === 'cat' ? viewer.catId : 'user',
            threadId: source?.threadId ?? authority?.threadId ?? 'default',
            invocationId: authority?.invocationId ?? randomUUID(),
            ownerAuthProvenance: authority?.ownerAuthProvenance,
            conversationRead: { threadId: input.threadId, userId },
            originTriggerMessageId: source?.messageId,
            publicReply,
            assertCurrent,
            signal,
          },
          signal,
        );
        await verify();
        if (outcome.status === 'failed') {
          if (outcome.error instanceof Error && outcome.error.name === 'TimeoutError') throw outcome.error;
          throw new MessageSearchProviderUnavailable();
        }
        return messageSearchResponseSchema.parse(outcome.value);
      };
      try {
        return await Promise.race([stopped, run()]);
      } finally {
        clearTimeout(timeout);
        if (stop) signal.removeEventListener('abort', stop);
      }
    },
  };
}
