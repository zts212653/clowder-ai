import { messageSearchResponseSchema, type SelectedMessageSource } from '@cat-cafe/shared';
import type {
  MemorySearchAnswerPublicationPort,
  SearchAnswerPublicationBinding,
  SearchAnswerPublicationFailure,
  SearchAnswerPublicationMessage,
  SearchAnswerPublicationProjection,
  SearchAnswerPublicationScope,
} from '@clowder-ai/plugin-memory-contract/search';
import { answerDigest } from '@clowder-ai/plugin-memory-contract/search-answer';
import { matchesMessageSearchAnswer } from '../../../../cats/services/stores/message-search-answer-binding.js';
import type { IMessageStore, StoredMessage } from '../../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../../../cats/services/stores/ports/ThreadStore.js';
import {
  MessageSearchAccessError,
  type MessageSearchPrincipal,
  type MessageSearchService,
} from '../../../../memory/MessageSearchService.js';
import {
  assertAnswerDestination,
  isAnswerMessageReadable,
} from '../../../../memory/message-search-answer-admission.js';
import { boundMessageSearchResponse } from '../../../../memory/message-search-budget.js';
import { MessageSelectionError } from '../../../../memory/message-selected-quote.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

type Prepare = Extract<SearchAnswerPublicationScope, { kind: 'prepare' }>;
type Execution = { signal?: AbortSignal; deadlineAt?: number };
export type NativeSearchAnswerPublicationScope = Execution &
  (
    | Exclude<SearchAnswerPublicationScope, Prepare>
    | (Omit<Prepare, 'selections'> & {
        selections?: SelectedMessageSource[];
        principal: MessageSearchPrincipal;
        onTrace?: (trace: Record<string, unknown>) => void;
        authorizeAcceptedUse?: () => Promise<void>;
      })
  );

type ReadTarget = Parameters<MemorySearchAnswerPublicationPort['readAnswerMessage']>[0];
type ProjectionResult = SearchAnswerPublicationProjection | SearchAnswerPublicationFailure;
type CallState = {
  selection?: Promise<ProjectionResult>;
  target?: ReadTarget & { message: SearchAnswerPublicationMessage };
  projection?: { publicationRef: string; responseDigest: string };
  forwarded?: {
    publicationRef: string;
    responseDigest: string;
    originalMessageId: string;
    validate(): Promise<boolean>;
  };
};

const denied = { kind: 'failure', error: 'access_denied' } as const;
const unavailable = { kind: 'failure', error: 'unavailable' } as const;
const viewer = { type: 'user' } as const;

function parseSnapshot(responseJson: string) {
  if (typeof responseJson !== 'string' || responseJson.length > 24_000) return null;
  try {
    const raw: unknown = JSON.parse(responseJson);
    const parsed = messageSearchResponseSchema.safeParse(raw);
    return parsed.success ? { response: parsed.data, digest: answerDigest(raw) } : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function projectFailure(error: unknown): SearchAnswerPublicationFailure {
  if (error instanceof MessageSelectionError)
    return { kind: 'failure', error: 'selection_invalid', message: error.message, statusCode: error.statusCode };
  if (error instanceof MessageSearchAccessError)
    return { ...denied, message: error.message, statusCode: error.statusCode };
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
    return { kind: 'failure', error: 'timeout', message: error.message };
  throw error;
}

function candidateCard(message: StoredMessage, publicationRef: string, blockId: string): boolean {
  return !!message.extra?.rich?.blocks.some(
    (block) =>
      block.id === blockId &&
      block.kind === 'card' &&
      block.meta?.domain === 'message-search-answer' &&
      block.meta.publicationRef === publicationRef,
  );
}

function exactDestination(
  scope: NativeSearchAnswerPublicationScope,
  coords: { ownerUserId: string; threadId: string },
) {
  return scope.kind === 'recover' || (scope.ownerUserId === coords.ownerUserId && scope.threadId === coords.threadId);
}

function isApprovedTarget(scope: NativeSearchAnswerPublicationScope, input: ReadTarget): boolean {
  const { target, publicationRef, blockId } = input;
  if (
    !exactDestination(scope, input) ||
    !/^message-search-answer:[a-f0-9]{64}$/.test(publicationRef) ||
    blockId !== `search-answer-${publicationRef.slice(-32)}`
  )
    return false;
  switch (scope.kind) {
    case 'prepare_post':
      return (
        scope.request.publicationRef === publicationRef &&
        target.kind === 'message' &&
        target.id === scope.existingMessageId
      );
    case 'publish_post':
      return (
        scope.request.publicationRef === publicationRef && target.kind === 'message' && target.id === scope.messageId
      );
    case 'publish_response':
      return scope.producer.kind === 'invocation' && target.kind === 'message' && target.id === scope.messageId;
    case 'prepare':
      return (
        target.kind === 'message' || (scope.producer.kind === 'invocation' && target.invocationId === scope.producer.id)
      );
    case 'recover':
      return true;
  }
}

function projectTargetMessage(
  scope: NativeSearchAnswerPublicationScope,
  input: ReadTarget,
  message: StoredMessage,
): SearchAnswerPublicationMessage | null {
  const { ownerUserId, threadId, target, publicationRef, blockId } = input;
  if (message.threadId !== threadId || message.userId !== ownerUserId || message.from?.kind !== 'agent') return null;
  const agentCatId = message.from.catId;
  if (scope.kind !== 'recover' && agentCatId !== scope.producer.catId) return null;
  const stream = message.origin === 'stream';
  const lifecycle = message.lifecycle;
  const response =
    stream && lifecycle?.kind === 'response'
      ? { invocationId: lifecycle.invocationId, completed: lifecycle.status === 'completed' }
      : undefined;
  if (target.kind === 'response' && response?.invocationId !== target.invocationId) return null;
  if (stream && scope.kind !== 'recover' && response?.invocationId !== scope.producer.id) return null;
  if (scope.kind === 'publish_response' && !response?.completed) return null;
  const explicitPost = message.extra?.isExplicitPost === true;
  const saved = message.extra?.messageSearchAnswer;
  const binding = saved && matchesMessageSearchAnswer(message, saved) ? structuredClone(saved) : undefined;
  const alreadyBound = binding?.publicationRef === publicationRef && binding.blockId === blockId;
  const readable = isAnswerMessageReadable(message, ownerUserId, viewer);
  if (!readable && !alreadyBound) return null;
  // Recovery can observe a published explicit post. Only the original completed response can acquire a binding.
  if ((scope.kind === 'prepare' || scope.kind === 'recover') && !response?.completed && !(explicitPost && alreadyBound))
    return null;
  return {
    id: message.id,
    threadId,
    agentCatId,
    explicitPost,
    stream,
    readable,
    hasCandidateCard: candidateCard(message, publicationRef, blockId),
    binding,
    response,
  };
}
export function createMemorySearchAnswerPublication(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  messageStore: Pick<IMessageStore, 'getById' | 'getByIdempotencyKey' | 'attachMessageSearchAnswer'>;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  search: Pick<MessageSearchService, 'selectAnswer' | 'readAnswerSnapshot'>;
}): MemorySearchAnswerPublicationPort {
  const calls = new WeakMap<PluginCallContext, CallState>();

  async function authorize() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const scope = caller?.memorySearchAnswerPublication;
    if (
      !caller ||
      !scope ||
      (scope.kind === 'recover'
        ? caller.userId !== 'system' || caller.catId !== 'user'
        : caller.userId !== scope.ownerUserId ||
          caller.threadId !== scope.threadId ||
          caller.catId !== scope.producer.catId ||
          caller.invocationId !== scope.producer.id)
    )
      throw new Error('memory_search_answer_publication_access_denied');
    if (
      scope.kind === 'prepare' &&
      (scope.principal.userId !== scope.ownerUserId ||
        scope.principal.viewer.type !== 'cat' ||
        scope.principal.viewer.catId !== scope.producer.catId)
    )
      throw new Error('memory_search_answer_publication_access_denied');
    const check = async () => {
      scope.signal?.throwIfAborted();
      await caller.assertCurrent();
      options.assertActivation();
    };
    await check();
    let state = calls.get(caller);
    if (!state) {
      state = {};
      calls.set(caller, state);
    }
    return { scope, state, check, caller };
  }

  async function destination(ownerUserId: string, threadId: string) {
    try {
      await assertAnswerDestination(options.threadStore, ownerUserId, threadId);
      return true;
    } catch (error) {
      if (error instanceof MessageSearchAccessError) return false;
      throw error;
    }
  }

  async function readTarget(scope: NativeSearchAnswerPublicationScope, input: ReadTarget) {
    if (!isApprovedTarget(scope, input)) return null;
    const { ownerUserId, threadId, target } = input;
    const message = await (target.kind === 'message'
      ? options.messageStore.getById(target.id)
      : options.messageStore.getByIdempotencyKey(
          ownerUserId,
          threadId,
          `message-lifecycle-response:${target.invocationId}`,
        ));
    return message ? projectTargetMessage(scope, input, message) : null;
  }
  async function readBoundCard(ownerUserId: string, messageId: string, expected: SearchAnswerPublicationBinding) {
    const message = await options.messageStore.getById(messageId);
    const binding = message?.extra?.messageSearchAnswer;
    return message &&
      binding &&
      binding.publicationRef === expected.publicationRef &&
      binding.blockId === expected.blockId &&
      binding.responseDigest === expected.responseDigest &&
      isAnswerMessageReadable(message, ownerUserId, viewer) &&
      matchesMessageSearchAnswer(message, binding) &&
      (await destination(ownerUserId, message.threadId))
      ? { threadId: message.threadId, forwardedFromMessageId: binding.forwardedFromMessageId }
      : null;
  }

  return {
    async dispatchScope() {
      const { scope } = await authorize();
      if (scope.kind === 'recover') return { kind: scope.kind };
      const base = {
        ownerUserId: scope.ownerUserId,
        producer: structuredClone(scope.producer),
        threadId: scope.threadId,
        signal: scope.signal,
      };
      switch (scope.kind) {
        case 'prepare':
          return {
            ...base,
            kind: scope.kind,
            input: structuredClone(scope.input),
            operationId: scope.operationId,
            acceptedUseRef: scope.acceptedUseRef,
            selections: structuredClone(scope.selections),
          };
        case 'prepare_post':
          return {
            ...base,
            kind: scope.kind,
            request: structuredClone(scope.request),
            existingMessageId: scope.existingMessageId,
          };
        case 'publish_post':
          return { ...base, kind: scope.kind, request: structuredClone(scope.request), messageId: scope.messageId };
        case 'publish_response':
          return { ...base, kind: scope.kind, messageId: scope.messageId };
      }
    },

    async checkDestination(input) {
      const { scope, state, check } = await authorize();
      if (!exactDestination(scope, input)) return false;
      if (
        scope.kind === 'recover' &&
        (state.target?.ownerUserId !== input.ownerUserId || state.target.threadId !== input.threadId)
      )
        return false;
      const allowed = await destination(input.ownerUserId, input.threadId);
      await check();
      return allowed;
    },

    async prepareSelectedAnswer() {
      const { scope, state } = await authorize();
      if (scope.kind !== 'prepare') return denied;
      const { selections, principal, producer } = scope;
      if (!selections)
        return {
          kind: 'failure',
          error: 'selection_invalid',
          message: 'Select source quotations before preparing a new answer',
          statusCode: 409,
        };

      state.selection ??= (async () => {
        try {
          await scope.authorizeAcceptedUse?.();
          const response = await options.search.selectAnswer(
            scope.input.query,
            selections,
            producer.catId,
            { ...principal, publicReply: true },
            { signal: scope.signal, deadlineAt: scope.deadlineAt, onTrace: scope.onTrace },
          );
          return {
            kind: 'projection',
            responseJson: JSON.stringify(boundMessageSearchResponse(response, 23_000)),
            changedSources: 0,
            decisionUpdated: false,
          } as const;
        } catch (error) {
          return projectFailure(error);
        }
      })();
      // Worker records an exact failed claim if the request aborts after selection.
      return state.selection;
    },

    async projectAnswerSnapshot(input) {
      const { scope, state, check } = await authorize();
      if (
        input.purpose === 'draft'
          ? scope.kind !== 'prepare' || input.ownerUserId !== scope.ownerUserId
          : state.target?.ownerUserId !== input.ownerUserId || state.target.publicationRef !== input.publicationRef
      )
        return denied;
      const snapshot = parseSnapshot(input.responseJson);
      if (!snapshot) return unavailable;
      if (scope.kind === 'prepare' && snapshot.response.query !== scope.input.query) return denied;
      const principal =
        input.purpose === 'draft' && scope.kind === 'prepare'
          ? { ...scope.principal, publicReply: true }
          : { userId: input.ownerUserId, viewer, publicReply: true };
      try {
        const result = await options.search.readAnswerSnapshot(
          snapshot.response,
          principal,
          scope.signal,
          scope.deadlineAt,
        );
        await check();
        if (input.purpose === 'bind' && (!snapshot.response.results.length || result.response.results.length))
          state.projection = { publicationRef: input.publicationRef, responseDigest: snapshot.digest };
        return {
          kind: 'projection',
          responseJson: JSON.stringify(result.response),
          changedSources: result.changedSources,
          decisionUpdated: result.decisionUpdated,
        };
      } catch (error) {
        return projectFailure(error);
      }
    },

    async readAnswerMessage(input) {
      const { scope, state, check } = await authorize();
      const message = await readTarget(scope, input);
      await check();
      if (message) {
        state.target = { ...structuredClone(input), message: structuredClone(message) };
        state.projection = undefined;
        state.forwarded = undefined;
      }
      return message;
    },

    async proveForwardedAnswer(input) {
      const { scope, state, check } = await authorize();
      if (scope.kind !== 'prepare_post' && scope.kind !== 'publish_post') return false;
      const { source, ownerUserId, publicationRef, responseDigest, boundMessageId, boundBlockId, targetThreadId } =
        input;
      if (
        scope.ownerUserId !== ownerUserId ||
        scope.request.publicationRef !== publicationRef ||
        scope.request.source?.messageId !== source.messageId ||
        scope.request.source.blockId !== source.blockId ||
        boundBlockId !== `search-answer-${publicationRef.slice(-32)}`
      )
        return false;
      const snapshot = parseSnapshot(input.responseJson);
      if (!snapshot || snapshot.digest !== responseDigest) return false;
      const expected = { v: 1 as const, publicationRef, blockId: boundBlockId, responseDigest };
      const sourceBinding = { ...expected, blockId: source.blockId };
      const sourceCard = await readBoundCard(ownerUserId, source.messageId, sourceBinding);
      if (!sourceCard) return false;
      const validate = async () => {
        await check();
        const card = await readBoundCard(ownerUserId, source.messageId, sourceBinding);
        if (!card || card.threadId !== sourceCard.threadId) return false;
        if (!card.forwardedFromMessageId)
          return (
            source.messageId === boundMessageId && source.blockId === boundBlockId && card.threadId === targetThreadId
          );
        if (card.forwardedFromMessageId !== boundMessageId) return false;
        const original = await readBoundCard(ownerUserId, boundMessageId, expected);
        return original?.threadId === targetThreadId && !original.forwardedFromMessageId;
      };
      if (!(await validate())) return false;
      const { response } = snapshot;
      const selected = response.results.some((row) => row.selection);
      const references = [
        { threadId: sourceCard.threadId, messageId: source.messageId },
        ...(sourceCard.forwardedFromMessageId ? [{ threadId: targetThreadId, messageId: boundMessageId }] : []),
      ];
      const view = await options.search.readAnswerSnapshot(
        response,
        { userId: ownerUserId, viewer, publicReply: true },
        scope.signal,
        scope.deadlineAt,
        selected ? { references, validate } : undefined,
      );
      await check();
      if ((!selected && !(await validate())) || (response.results.length && !view.response.results.length))
        return false;
      state.forwarded = { publicationRef, responseDigest, originalMessageId: boundMessageId, validate };
      return true;
    },

    async attachAnswerMessage(input) {
      const { scope, state, check, caller } = await authorize();
      const { messageId, ownerUserId, threadId, catId, binding } = input;
      const target = state.target;
      if (
        !target ||
        target.message.id !== messageId ||
        target.ownerUserId !== ownerUserId ||
        target.threadId !== threadId ||
        target.publicationRef !== binding.publicationRef ||
        target.blockId !== binding.blockId ||
        target.message.agentCatId !== catId
      )
        return false;
      if (scope.kind === 'prepare_post') return false;
      const forwarded = scope.kind === 'publish_post' && scope.request.source;
      if (forwarded) {
        const proof = state.forwarded;
        if (
          !proof ||
          proof.publicationRef !== binding.publicationRef ||
          proof.responseDigest !== binding.responseDigest ||
          proof.originalMessageId !== binding.forwardedFromMessageId ||
          !(await proof.validate())
        )
          return false;
      } else if (
        binding.forwardedFromMessageId ||
        state.projection?.publicationRef !== binding.publicationRef ||
        state.projection.responseDigest !== binding.responseDigest
      )
        return false;
      const current = await readTarget(scope, target);
      if (
        !current?.readable ||
        current.id !== messageId ||
        current.agentCatId !== catId ||
        (scope.kind === 'publish_post'
          ? !current.explicitPost || !current.hasCandidateCard
          : !current.response?.completed)
      )
        return false;
      if (!(await destination(ownerUserId, threadId))) return false;
      await check();
      caller.assertWriteCurrent?.();
      const attached = await options.messageStore.attachMessageSearchAnswer(messageId, {
        ownerUserId,
        threadId,
        catId,
        binding,
      });
      return !!attached && matchesMessageSearchAnswer(attached, binding);
    },
  };
}
