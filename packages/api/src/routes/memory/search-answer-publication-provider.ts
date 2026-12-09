import { type MessageSearchAnswerAttachmentRequest, messageSearchResponseSchema } from '@cat-cafe/shared';
import {
  type SearchAnswerPublicationDispatch,
  type SearchAnswerPublicationFailure,
  searchAnswerPublicationResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type { AnswerProducer } from '@clowder-ai/plugin-memory-contract/search-answer';
import {
  type ConversationSourceActor,
  type ConversationSourceReaders,
  canReadConversationSourceThread,
  readInvocationSourceAccess,
} from '../../domains/cats/services/session/source/conversation-source-access.js';
import { agentKeyExplicitPostProducer } from '../../domains/cats/services/stores/message-content/message-rich-attachment.js';
import { messageSearchAnswerBlock } from '../../domains/cats/services/stores/message-search-answer-binding.js';
import { MessageSearchAccessError } from '../../domains/memory/MessageSearchService.js';
import { MessageSelectionError } from '../../domains/memory/message-selected-quote.js';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';

type Request = SearchAnswerPublicationDispatch['input'];
type Prepare = Omit<Extract<Request, { kind: 'prepare' }>, 'kind'> & {
  principal: ConversationSourceActor & { source?: { threadId: string; messageId: string } };
  producer: AnswerProducer;
  targetThreadId: string;
};
type PrepareExecution = {
  signal?: AbortSignal;
  authorizeAcceptedUse?: () => Promise<void>;
  assertCurrent?: () => Promise<void>;
};
export type SearchAnswerPublicationProvider = ReturnType<typeof createSearchAnswerPublicationProvider>;

function publicationError(result: SearchAnswerPublicationFailure): never {
  switch (result.error) {
    case 'selection_invalid':
      throw new MessageSelectionError(result.message ?? 'Select source quotations before preparing a new answer');
    case 'access_denied':
      throw new MessageSearchAccessError(result.message ?? 'Answer destination unavailable');
    case 'operation_conflict':
      throw new Error('ANSWER_OPERATION_CONFLICT');
    case 'invocation_conflict':
      throw new Error('ANSWER_INVOCATION_ALREADY_PREPARED');
    case 'timeout':
      throw new DOMException('Message search deadline exceeded', 'TimeoutError');
    default:
      throw Object.assign(new Error('Answer publication unavailable'), { statusCode: 503 });
  }
}

export function createSearchAnswerPublicationProvider(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  readers: ConversationSourceReaders,
) {
  async function dispatch(
    request: Request,
    userId: string,
    threadId: string,
    producer: AnswerProducer,
    context: Pick<
      PluginCallContext,
      'signal' | 'originTriggerMessageId' | 'acceptedSource' | 'assertCurrent' | 'assertWriteCurrent'
    >,
  ) {
    const result = await provider.attempt(
      { operation: 'search.answer.publication', input: request },
      {
        ...context,
        userId,
        threadId,
        catId: producer.catId,
        invocationId: producer.id,
        publicReply: true,
        ...(producer.kind === 'agent_key' ? { explicitPostProducer: agentKeyExplicitPostProducer(producer.id) } : {}),
      },
      context.signal,
    );
    if (result.status !== 'failed') return searchAnswerPublicationResultSchema.parse(result.value);
    if (result.effect === 'unknown' && request.kind === 'publish_post') throw result.error;
    const error: SearchAnswerPublicationFailure['error'] =
      context.signal?.reason instanceof Error && context.signal.reason.name === 'TimeoutError'
        ? 'timeout'
        : 'unavailable';
    return { kind: 'failure' as const, error };
  }

  function guard(actor: ConversationSourceActor, threadId: string) {
    return async () => {
      actor.signal?.throwIfAborted();
      if (!(await canReadConversationSourceThread(readers, actor, threadId)))
        throw new MessageSearchAccessError('Answer destination unavailable');
      actor.signal?.throwIfAborted();
    };
  }

  return {
    async prepare(input: Prepare, execution: PrepareExecution = {}) {
      const { principal, producer, targetThreadId } = input;
      const actor = { ...principal, signal: execution.signal };
      const verifyDestination = guard(actor, targetThreadId);
      async function assertCurrent() {
        await execution.assertCurrent?.();
        await verifyDestination();
        if (!principal.source) return;
        const result = await readInvocationSourceAccess(readers, actor, principal.source);
        if (result === 'thread_unavailable')
          throw new MessageSearchAccessError('Invocation source thread is not accessible');
        if (result === 'message_unavailable') throw new MessageSearchAccessError('Invocation source is not accessible');
      }

      const request = {
        kind: 'prepare' as const,
        input: input.input,
        operationId: input.operationId,
        acceptedUseRef: input.acceptedUseRef,
        selections: input.selections,
      };
      const context = { assertCurrent, signal: execution.signal, originTriggerMessageId: principal.source?.messageId };
      await assertCurrent();
      let result = await dispatch(request, principal.userId, targetThreadId, producer, context);
      if (
        result.kind === 'failure' &&
        result.error === 'accepted_use_required' &&
        input.acceptedUseRef &&
        execution.authorizeAcceptedUse
      ) {
        await execution.authorizeAcceptedUse();
        await assertCurrent();
        result = await dispatch(request, principal.userId, targetThreadId, producer, {
          ...context,
          acceptedSource: { threadId: targetThreadId, messageId: input.acceptedUseRef },
        });
      }
      if (result.kind === 'failure') publicationError(result);
      if (result.kind !== 'draft') throw new Error('Unexpected answer publication result');
      const { status, publicationRef } = result;
      if (!('responseJson' in result)) return { status, publicationRef };
      const { responseJson, searchId, readRefs, changedSources, decisionUpdated } = result;
      return {
        status,
        publicationRef,
        searchId,
        readRefs,
        response: messageSearchResponseSchema.parse(JSON.parse(responseJson)),
        changedSources,
        decisionUpdated,
      };
    },
    async preparePost(
      request: MessageSearchAnswerAttachmentRequest,
      userId: string,
      producer: AnswerProducer,
      threadId: string,
      existingMessageId?: string,
    ) {
      const verify = guard({ userId, viewer: { type: 'user' } }, threadId);
      await verify();
      const result = await dispatch({ kind: 'prepare_post', request, existingMessageId }, userId, threadId, producer, {
        assertCurrent: verify,
      });
      if (result.kind === 'failure') publicationError(result);
      if (result.kind !== 'post_plan') throw new Error('Unexpected answer post plan');
      return result.binding ? messageSearchAnswerBlock(result.binding) : null;
    },
    async publishPost(
      request: MessageSearchAnswerAttachmentRequest,
      messageId: string,
      producer: AnswerProducer,
      userId: string,
      assertRequestCurrent?: () => void,
    ) {
      const message = await readers.messageStore.getById(messageId);
      if (!message || message.userId !== userId) return null;
      const signal = AbortSignal.timeout(5000);
      const assertWriteCurrent = () => {
        signal.throwIfAborted();
        assertRequestCurrent?.();
      };
      const verify = guard({ userId, viewer: { type: 'user' }, signal }, message.threadId);
      const result = await dispatch({ kind: 'publish_post', request, messageId }, userId, message.threadId, producer, {
        signal,
        assertWriteCurrent,
        async assertCurrent() {
          assertWriteCurrent();
          await verify();
        },
      });
      if (result.kind === 'failure') {
        if (result.error === 'unavailable') return null;
        publicationError(result);
      }
      if (result.kind !== 'attachment') throw new Error('Unexpected answer attachment');
      return result.attached ? readers.messageStore.getById(messageId) : null;
    },
  };
}
