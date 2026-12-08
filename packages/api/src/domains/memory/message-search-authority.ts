import { isSelectableManagedHoldConnectorSource, type MessageSearchInput } from '@cat-cafe/shared';
import { resolveThreadAccess } from '../cats/services/session/thread-access-policy.js';
import type { IMessageStore, StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../cats/services/stores/ports/ThreadStore.js';
import { isReadableSchedulerWork } from '../cats/services/stores/readable-scheduler-work.js';
import {
  canQuoteInPublicReply,
  canViewMessage,
  isAgentReadableManagedHoldMessage,
  isEligibleReplyParent,
  isInternalNonQuotableParent,
  isSystemUserMessage,
  passesManagedHoldViewerBoundary,
  type Viewer,
} from '../cats/services/stores/visibility.js';
import type { CanonicalWaveSources } from './message-search-canonical-wave.js';
import {
  checkSearchExecution,
  type MessageReadObservation,
  type MessageSearchExecutionContext,
} from './message-search-lifetime.js';

export interface MessageSearchPrincipal {
  userId: string;
  viewer: Viewer;
  /** Bound by authenticated invocation/ingress; never copied from model arguments. */
  source?: { threadId: string; messageId: string };
  /** Shared public reply/prefetch contexts cannot publish unrevealed whispers. */
  publicReply?: boolean;
}

export class MessageSearchAccessError extends Error {
  readonly statusCode = 403;
}

export class MessageSearchAuthority {
  constructor(
    private readonly deps: {
      messageStore: Pick<IMessageStore, 'getById'>;
      threadStore: Pick<IThreadStore, 'get' | 'list'>;
    },
  ) {}

  async readableThreads(
    input: MessageSearchInput,
    principal: MessageSearchPrincipal,
    execution: MessageSearchExecutionContext = {},
  ): Promise<Map<string, Thread>> {
    const rows = input.threadId
      ? [await this.deps.threadStore.get(input.threadId)]
      : await this.deps.threadStore.list(principal.userId);
    const allowed = new Map<string, Thread>();
    // list(userId) is already the durable visibility index. Reuse this exact
    // admission snapshot rather than re-reading it for every system thread.
    const authority = input.threadId ? this.deps.threadStore : { list: async () => rows.filter((row) => row !== null) };
    for (const thread of rows) {
      checkSearchExecution(execution);
      if (!thread || thread.deletedAt) continue;
      const decision = await resolveThreadAccess({
        threadStore: authority,
        thread,
        userId: principal.userId,
        request: { resource: 'transcript', action: 'search' },
      });
      if (decision.status === 200) allowed.set(thread.id, thread);
    }
    if (input.threadId && !allowed.has(input.threadId)) throw new MessageSearchAccessError('Thread is not accessible');
    return allowed;
  }

  async readableMessage(
    ref: { threadId: string; messageId: string },
    principal: MessageSearchPrincipal,
    messages?: CanonicalWaveSources['messages'],
  ): Promise<StoredMessage | null> {
    const message = messages ? messages.get(ref.messageId) : await this.deps.messageStore.getById(ref.messageId);
    if (
      !message ||
      message.id !== ref.messageId ||
      message.threadId !== ref.threadId ||
      message.recall ||
      message._tombstone ||
      message.deletedAt
    )
      return null;
    // Owner-bound delivered command wakes are readable system notices, as in
    // callback History/drill. They do not grant access to other system rows.
    const managedHold = isAgentReadableManagedHoldMessage(message) && message.userId === principal.userId;
    if (!managedHold && !isEligibleReplyParent(message, { threadId: ref.threadId, viewer: principal.viewer }))
      return null;
    if (!canViewMessage(message, principal.viewer)) return null;
    if (principal.publicReply && !canQuoteInPublicReply(message)) return null;
    if (message.userId !== principal.userId && !isSystemUserMessage(message)) return null;
    if (!passesManagedHoldViewerBoundary(message, principal.userId)) return null;
    return message;
  }

  async requireSource(
    input: MessageSearchInput,
    principal: MessageSearchPrincipal,
    execution: MessageSearchExecutionContext = {},
    observation?: MessageReadObservation,
  ): Promise<void> {
    checkSearchExecution(execution);
    const sourceRef = principal.source;
    if (!sourceRef) return;
    let sourceThread: Thread | undefined;
    try {
      const read = () =>
        this.readableThreads({ query: input.query, threadId: sourceRef.threadId }, principal, execution);
      sourceThread = (await (observation ? observation.run('source-thread', read) : read())).get(sourceRef.threadId);
      checkSearchExecution(execution);
    } catch (error) {
      if (error instanceof MessageSearchAccessError)
        throw new MessageSearchAccessError('Invocation source thread is not accessible');
      throw error;
    }
    // The authenticated question may still be in flight. Source admission only
    // validates its identity/owner; it does not grant publication of queued bodies.
    const read = () => this.deps.messageStore.getById(sourceRef.messageId);
    const source = await (observation ? observation.run('source-message', read) : read());
    checkSearchExecution(execution);
    if (
      !source ||
      source.id !== sourceRef.messageId ||
      source.threadId !== sourceRef.threadId ||
      source.deletedAt ||
      source._tombstone ||
      source.deliveryStatus === 'canceled' ||
      (isInternalNonQuotableParent(source) &&
        !(
          source.origin !== 'briefing' &&
          isAgentReadableManagedHoldMessage(source) &&
          isSelectableManagedHoldConnectorSource(source.source)
        ) &&
        !isReadableSchedulerWork(
          source,
          principal.userId,
          sourceThread,
          principal.viewer.type === 'cat' ? principal.viewer.catId : undefined,
        )) ||
      !canViewMessage(source, principal.viewer) ||
      (source.userId !== principal.userId && !isSystemUserMessage(source)) ||
      !passesManagedHoldViewerBoundary(source, principal.userId)
    )
      throw new MessageSearchAccessError('Invocation source is not accessible');
  }
}
