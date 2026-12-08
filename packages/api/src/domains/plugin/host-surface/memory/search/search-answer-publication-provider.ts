import { messageSearchResponseSchema } from '@cat-cafe/shared';
import {
  type SearchAnswerPublicationFailure,
  searchAnswerPublicationResultSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import { messageSearchAnswerBlock } from '../../../../cats/services/stores/message-search-answer-binding.js';
import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import type { MessageSearchAnswerPublicationService } from '../../../../memory/MessageSearchAnswerPublicationService.js';
import { MessageSearchAccessError } from '../../../../memory/MessageSearchService.js';
import { MessageSelectionError } from '../../../../memory/message-selected-quote.js';
import type { MemoryPluginHost } from '../memory-plugin-host.js';
import type { NativeSearchAnswerPublicationScope } from './memory-search-answer-publication.js';

export type SearchAnswerPublicationProvider = Pick<
  MessageSearchAnswerPublicationService,
  'prepare' | 'preparePost' | 'publishPost' | 'publishResponse' | 'recoverPreparedResponses'
>;

function rejectPublication(result: SearchAnswerPublicationFailure): never {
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
    case 'unavailable':
      throw Object.assign(new Error('Answer publication unavailable'), { statusCode: 503 });
  }
}

export function createSearchAnswerPublicationProvider(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  messages: Pick<IMessageStore, 'getById'>,
): SearchAnswerPublicationProvider {
  async function dispatch(scope: NativeSearchAnswerPublicationScope) {
    const identity =
      scope.kind === 'recover'
        ? { userId: 'system', catId: 'user', threadId: 'default', invocationId: 'startup-answer-recovery' }
        : {
            userId: scope.ownerUserId,
            catId: scope.producer.catId,
            threadId: scope.threadId,
            invocationId: scope.producer.id,
          };
    const signal = 'signal' in scope ? scope.signal : undefined;
    const outcome = await provider.attempt(
      { operation: 'search.answer.publication', input: {} },
      {
        ...identity,
        memorySearchAnswerPublication: scope,
        publicReply: true,
        assertCurrent: async () => signal?.throwIfAborted(),
      },
      signal,
    );
    if (outcome.status !== 'failed') return searchAnswerPublicationResultSchema.parse(outcome.value);
    if (outcome.effect === 'unknown' && (scope.kind === 'publish_post' || scope.kind === 'publish_response')) {
      throw outcome.error;
    }
    const error: SearchAnswerPublicationFailure['error'] =
      signal?.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'timeout' : 'unavailable';
    return { kind: 'failure' as const, error };
  }

  return {
    async prepare(input, execution = {}) {
      const result = await dispatch({
        kind: 'prepare',
        ownerUserId: input.principal.userId,
        threadId: input.targetThreadId,
        producer: input.producer,
        operationId: input.operationId,
        input: input.input,
        acceptedUseRef: input.acceptedUseRef,
        principal: input.principal,
        selections: input.selections,
        ...execution,
      });
      if (result.kind === 'failure') return rejectPublication(result);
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
    async preparePost(request, ownerUserId, producer, threadId, existingMessageId) {
      const result = await dispatch({
        kind: 'prepare_post',
        ownerUserId,
        producer,
        threadId,
        request,
        existingMessageId,
      });
      if (result.kind === 'failure') return rejectPublication(result);
      if (result.kind !== 'post_plan') throw new Error('Unexpected answer post plan');
      return result.binding ? messageSearchAnswerBlock(result.binding) : null;
    },
    async publishPost(request, messageId, producer, ownerUserId) {
      const message = await messages.getById(messageId);
      if (!message || message.userId !== ownerUserId) return null;
      const result = await dispatch({
        kind: 'publish_post',
        ownerUserId,
        producer,
        threadId: message.threadId,
        request,
        messageId,
      });
      if (result.kind === 'failure') {
        if (result.error === 'unavailable') return null;
        return rejectPublication(result);
      }
      if (result.kind !== 'attachment') throw new Error('Unexpected answer attachment');
      return result.attached ? messages.getById(messageId) : null;
    },
    async publishResponse(message, invocationId) {
      if (!message.catId) return message;
      const result = await dispatch({
        kind: 'publish_response',
        ownerUserId: message.userId,
        threadId: message.threadId,
        producer: { kind: 'invocation', id: invocationId, catId: message.catId },
        messageId: message.id,
      });
      if (result.kind === 'failure') {
        if (result.error === 'unavailable') return message;
        return rejectPublication(result);
      }
      if (result.kind !== 'attachment') throw new Error('Unexpected answer attachment');
      return result.attached ? ((await messages.getById(message.id)) ?? message) : message;
    },
    async recoverPreparedResponses() {
      const result = await dispatch({ kind: 'recover' });
      if (result.kind === 'failure') return rejectPublication(result);
      if (result.kind !== 'recovery') throw new Error('Unexpected answer recovery result');
      return { scanned: result.scanned, deferred: result.deferred, hasMore: result.hasMore };
    },
  };
}
