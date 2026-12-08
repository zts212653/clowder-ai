import {
  memoryPeopleLegacyGetRequestSchema,
  memoryPeopleLegacyMembersRequestSchema,
  memoryPeopleLegacyScanRequestSchema,
  memoryPeopleOwnerMessageRequestSchema,
  memoryPeopleOwnerProposalStatusRequestSchema,
  memoryPeopleProposalMessageRequestSchema,
  type OwnerMessageSourceResult,
  peopleReadObservationSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { Redis } from 'ioredis';
import type { ConversationSourceReaders } from '../../../../cats/services/session/source/conversation-source-access.js';
import { admitInvocationThread } from '../../../../cats/services/stores/invocation-ownership.js';
import {
  eligibleOwnerMessage,
  ownerMessageAttachmentBlock,
} from '../../../../memory/people/PersonMemorySourceBundleResolver.js';
import {
  normalizePrivateAlias,
  PersonMemoryKeys,
  redisGlobLiteral,
} from '../../../../memory/people/person-memory-keys.js';
import { ownerMessageRejectionReason } from '../../../../memory/people/person-memory-source-diagnostics.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

const receiptItems = peopleReadObservationSchema.array().max(1);

export function createMemoryPeopleReadPort(options: {
  pluginInstanceId: string;
  ownerUserId?: string;
  ownerSourceReaders?: ConversationSourceReaders;
  redis: Pick<Redis, 'get' | 'smembers' | 'zrange' | 'scan' | 'mget' | 'options'>;
  assertActivation(): void;
}) {
  const { redis } = options;
  async function forOwner<T>(read: (caller: PluginCallContext) => Promise<T>) {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    if (!caller) throw new Error('memory_people_access_denied');
    await caller.assertCurrent();
    const value = await read(caller);
    await caller.assertCurrent();
    options.assertActivation();
    return value;
  }

  function requirePrivateOwner(caller: PluginCallContext) {
    if (caller.catId !== 'user' || caller.userId !== options.ownerUserId || !caller.memoryPrivateOwnerAccess)
      throw new Error('memory_people_owner_access_denied');
  }

  async function readSource(
    caller: PluginCallContext,
    input: ReturnType<typeof memoryPeopleProposalMessageRequestSchema.parse> & { threadId?: string },
  ): Promise<OwnerMessageSourceResult> {
    const { messageId, attachmentLocator } = input;
    const readers = options.ownerSourceReaders;
    if (
      !readers ||
      (input.threadId && (await admitInvocationThread(readers.threadStore, caller.userId, input.threadId)))
    )
      return { status: 'unavailable', reason: 'thread_unavailable' };
    const message = await readers.messageStore.getById(messageId);
    if (!eligibleOwnerMessage(message, { ownerUserId: caller.userId }))
      return { status: 'unavailable', reason: ownerMessageRejectionReason(message, caller.userId) };
    const { threadId } = message;
    if (message.id !== messageId || (input.threadId && input.threadId !== threadId))
      return { status: 'unavailable', reason: 'message_thread_changed' };
    if (!input.threadId && (await admitInvocationThread(readers.threadStore, caller.userId, threadId)))
      return { status: 'unavailable', reason: 'thread_unavailable' };
    const thread = await readers.threadStore.get(threadId);
    if (!thread || thread.deletedAt) return { status: 'unavailable', reason: 'thread_unavailable' };
    const quoteComments = (message.contentBlocks ?? []).flatMap((block, contentBlockIndex) =>
      block.type === 'context_attachment' &&
      block.attachment.kind === 'quote' &&
      typeof block.attachment.comment === 'string'
        ? [{ contentBlockIndex, attachment: { ...block.attachment, comment: block.attachment.comment } }]
        : [],
    );
    return {
      status: 'ready',
      threadId,
      messageId,
      title: thread.title?.trim() || null,
      occurredAt: message.timestamp,
      content: message.content,
      quoteComments,
      ...(attachmentLocator ? { selectedAttachment: ownerMessageAttachmentBlock(message, { attachmentLocator }) } : {}),
    };
  }

  return {
    async caller() {
      return forOwner(async (caller) => {
        if (!caller.memoryPeopleRead) throw new Error('memory_people_callback_required');
        return caller.memoryPeopleRead.principal;
      });
    },
    async readRequestDigest(input: unknown) {
      const items = receiptItems.parse(input);
      return forOwner(async (caller) => caller.memoryPeopleRead?.digest(items) ?? null);
    },
    async readOwnerProposalStatus(input: unknown) {
      const { proposalId } = memoryPeopleOwnerProposalStatusRequestSchema.parse(input);
      return forOwner((caller) => {
        if (caller.catId !== 'user' || caller.memoryPeopleProposalStatus?.proposalId !== proposalId)
          throw new Error('memory_people_proposal_status_access_denied');
        return redis.get(PersonMemoryKeys.candidate(caller.userId, proposalId));
      });
    },
    async get(input: unknown) {
      const { family, id } = memoryPeopleLegacyGetRequestSchema.parse(input);
      return forOwner(({ userId }) => redis.get(PersonMemoryKeys[family](userId, id)));
    },
    async members(input: unknown) {
      const { family, id } = memoryPeopleLegacyMembersRequestSchema.parse(input);
      return forOwner((caller) => {
        if (family === 'alias') return redis.smembers(PersonMemoryKeys.alias(caller.userId, normalizePrivateAlias(id)));
        const key = PersonMemoryKeys[family](caller.userId, id);
        if (family === 'personCandidates' || family === 'targetCandidates') {
          requirePrivateOwner(caller);
          return redis.smembers(key);
        }
        return redis.zrange(key, 0, -1);
      });
    },
    async readOwnerMessage(input: unknown) {
      const coordinate = memoryPeopleOwnerMessageRequestSchema.parse(input);
      return forOwner((caller) => {
        requirePrivateOwner(caller);
        return readSource(caller, coordinate);
      });
    },
    async readProposalMessage(input: unknown) {
      const coordinate = memoryPeopleProposalMessageRequestSchema.parse(input);
      return forOwner((caller) => {
        if (caller.catId === 'user' || !caller.memoryPeopleProposal)
          throw new Error('memory_people_proposal_access_denied');
        return readSource(caller, coordinate);
      });
    },
    async scanPeople(input: unknown) {
      const { cursor = '0' } = memoryPeopleLegacyScanRequestSchema.parse(input);
      return forOwner(async (caller) => {
        requirePrivateOwner(caller);
        const keyPrefix = redis.options.keyPrefix ?? '';
        const physicalPrefix = keyPrefix + PersonMemoryKeys.person(caller.userId, '');
        const [next, keys] = await redis.scan(cursor, 'MATCH', redisGlobLiteral(physicalPrefix) + '*', 'COUNT', 100);
        const logicalKeys = [
          ...new Set(keys.filter((key) => key.startsWith(physicalPrefix)).map((key) => key.slice(keyPrefix.length))),
        ];
        const records = logicalKeys.length ? (await redis.mget(...logicalKeys)).filter((value) => value !== null) : [];
        return { nextCursor: next === '0' ? null : next, records };
      });
    },
  };
}
