import { messageSearchResponseSchema } from '@cat-cafe/shared';
import {
  type MemorySearchAnswerReadPort,
  memorySearchAnswerProofInputSchema,
  memorySearchAnswerReadInputSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import { answerDigest } from '@clowder-ai/plugin-memory-contract/search-answer';
import { matchesMessageSearchAnswer } from '../../../../cats/services/stores/message-search-answer-binding.js';
import type { IMessageStore } from '../../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../../../cats/services/stores/ports/ThreadStore.js';
import { MessageSearchAccessError, type MessageSearchService } from '../../../../memory/MessageSearchService.js';
import {
  assertAnswerDestination,
  isAnswerMessageReadable,
} from '../../../../memory/message-search-answer-admission.js';
import { boundMessageSearchResponse } from '../../../../memory/message-search-budget.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

const unavailable = { status: 'denied' } as const;
const viewer = { type: 'user' } as const;

export function createMemorySearchAnswerRead(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  messageStore: Pick<IMessageStore, 'getById'>;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  search: Pick<MessageSearchService, 'readAnswerSnapshot'>;
}): MemorySearchAnswerReadPort {
  async function authorize(messageId: string, blockId: string) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memorySearchAnswerRead;
    if (caller?.catId !== 'user' || scope?.messageId !== messageId || scope.blockId !== blockId)
      throw new Error('memory_search_answer_read_access_denied');
    const check = async () => {
      scope.signal?.throwIfAborted();
      await caller.assertCurrent();
      options.assertActivation();
    };
    await check();
    return { userId: caller.userId, signal: scope.signal, check };
  }

  async function readCard(userId: string, messageId: string, blockId: string) {
    const message = await options.messageStore.getById(messageId);
    const binding = message?.extra?.messageSearchAnswer;
    if (
      !message ||
      !binding ||
      binding.blockId !== blockId ||
      !isAnswerMessageReadable(message, userId, viewer) ||
      !matchesMessageSearchAnswer(message, binding)
    )
      return null;
    try {
      await assertAnswerDestination(options.threadStore, userId, message.threadId);
    } catch (error) {
      if (error instanceof MessageSearchAccessError) return null;
      throw error;
    }
    return { threadId: message.threadId, binding: structuredClone(binding) };
  }

  function parseSnapshot(json: string, digest: string) {
    try {
      const raw: unknown = JSON.parse(json);
      return answerDigest(raw) === digest ? messageSearchResponseSchema.safeParse(raw) : null;
    } catch {
      return null;
    }
  }

  return {
    async admitAnswerCard(value) {
      const { messageId, blockId } = memorySearchAnswerReadInputSchema.parse(value);
      const { userId, check } = await authorize(messageId, blockId);
      const card = await readCard(userId, messageId, blockId);
      await check();
      if (!card) return null;
      const { publicationRef, responseDigest, forwardedFromMessageId } = card.binding;
      return { threadId: card.threadId, publicationRef, responseDigest, forwardedFromMessageId };
    },
    async proveAnswerSnapshot(value) {
      const {
        messageId,
        blockId,
        publicationRef,
        responseDigest,
        targetThreadId,
        boundMessageId,
        boundBlockId,
        responseJson,
      } = memorySearchAnswerProofInputSchema.parse(value);
      const { userId, signal, check } = await authorize(messageId, blockId);
      const card = await readCard(userId, messageId, blockId);
      if (!card || card.binding.publicationRef !== publicationRef || card.binding.responseDigest !== responseDigest)
        return unavailable;
      const forwarded = card.binding.forwardedFromMessageId;
      if (
        forwarded
          ? forwarded !== boundMessageId
          : messageId !== boundMessageId || blockId !== boundBlockId || card.threadId !== targetThreadId
      )
        return unavailable;
      const validate = async () => {
        await check();
        const current = await readCard(userId, messageId, blockId);
        if (
          current?.threadId !== card.threadId ||
          current.binding.publicationRef !== publicationRef ||
          current.binding.responseDigest !== responseDigest ||
          current.binding.forwardedFromMessageId !== forwarded
        )
          return false;
        if (!forwarded) return true;
        const original = await readCard(userId, forwarded, boundBlockId);
        return (
          original?.threadId === targetThreadId &&
          original.binding.publicationRef === publicationRef &&
          original.binding.responseDigest === responseDigest &&
          !original.binding.forwardedFromMessageId
        );
      };
      if (!(await validate())) return unavailable;

      const snapshot = parseSnapshot(responseJson, responseDigest);
      if (!snapshot?.success) return unavailable;
      const selected = snapshot.data.results.some((row) => row.selection);
      const references = [
        { threadId: card.threadId, messageId },
        ...(forwarded ? [{ threadId: targetThreadId, messageId: forwarded }] : []),
      ];
      const result = await options.search.readAnswerSnapshot(
        snapshot.data,
        { userId, viewer, publicReply: true },
        signal,
        undefined,
        selected ? { references, validate } : undefined,
      );
      await check();
      if (!selected && !(await validate())) return unavailable;
      if (snapshot.data.results.length && !result.response.results.length) return unavailable;
      const response = result.response.meta.answerSelection
        ? boundMessageSearchResponse(
            { ...result.response, meta: { ...result.response.meta, answerBinding: { messageId, blockId } } },
            result.response.meta.response.budgetChars,
          )
        : result.response;
      return {
        status: 'verified',
        responseJson: JSON.stringify(response),
        changedSources: result.changedSources,
        decisionUpdated: result.decisionUpdated,
        readRefs: response.results.map(({ threadId, messageId, contentRevision }) => ({
          kind: 'message',
          threadId,
          messageId,
          expectedRevision: contentRevision,
        })),
      };
    },
  };
}
