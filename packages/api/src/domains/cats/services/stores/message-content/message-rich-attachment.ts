import { createHash } from 'node:crypto';
import { type RichBlock, richBlockSchema } from '@cat-cafe/shared';
import { z } from 'zod';
import { legacyMessageSearchAnswerAttachment } from '../message-search-answer-binding.js';
import type { StoredMessage } from '../ports/MessageStore.js';
import { canQuoteInPublicReply, isTimelinePublished } from '../visibility.js';
import { canonicalMessageValue } from './message-public-attribution.js';

const coordinate = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => value === value.trim());
const attachmentCoordinates = {
  reference: coordinate,
  sourceMessageId: coordinate.optional(),
  referenceRevision: coordinate.optional(),
};

export const explicitPostProducerSchema = z
  .object({
    kind: z.literal('agent-key'),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ExplicitPostProducer = Readonly<z.infer<typeof explicitPostProducerSchema>>;

export function agentKeyExplicitPostProducer(agentKeyId: string): ExplicitPostProducer {
  return { kind: 'agent-key', fingerprint: createHash('sha256').update(agentKeyId).digest('hex') };
}

export const pluginRichAttachmentBindingSchema = z.object({
  pluginId: coordinate,
  blockId: coordinate,
  ...attachmentCoordinates,
});
export type PluginRichAttachmentBinding = Readonly<z.infer<typeof pluginRichAttachmentBindingSchema>>;

export function publishedRichAttachments(
  message: StoredMessage,
  pluginId: string,
): readonly PluginRichAttachmentBinding[] {
  const attachments = message.extra?.richAttachments?.filter((binding) => binding.pluginId === pluginId) ?? [];
  if (pluginId === 'official.memory') {
    const historical = legacyMessageSearchAnswerAttachment(message);
    if (historical && !attachments.some(({ blockId }) => blockId === historical.blockId)) attachments.push(historical);
  }
  return attachments;
}

export const appendRichAttachmentSchema = z
  .object({
    threadId: coordinate,
    messageId: coordinate,
    ...attachmentCoordinates,
    block: richBlockSchema.refine((block) => coordinate.safeParse(block.id).success),
  })
  .strict();

export type AppendRichAttachmentInput = z.infer<typeof appendRichAttachmentSchema>;
export interface AuthorizedRichAttachment {
  readonly ownerUserId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly producer: ExplicitPostProducer | { readonly kind: 'invocation'; readonly invocationId: string };
  readonly binding: PluginRichAttachmentBinding;
  readonly block: RichBlock;
  readonly assertCurrent: () => void;
}

export interface RichAttachmentCommit {
  readonly kind: 'applied' | 'replayed';
  readonly message: StoredMessage;
}

type MessageExtra = NonNullable<StoredMessage['extra']>;

/** The only transition that can install a binding beside its canonical block. */
export function prepareRichAttachment(
  message: StoredMessage,
  input: AuthorizedRichAttachment,
): { kind: 'replay' } | { kind: 'append'; extra: MessageExtra } | null {
  if (
    message.recall ||
    message._tombstone ||
    message.deletedAt ||
    message.extra?.pluginMessage ||
    message.userId !== input.ownerUserId ||
    message.threadId !== input.threadId ||
    message.from?.kind !== 'agent' ||
    message.from.catId !== input.catId ||
    !isTimelinePublished(message) ||
    !canQuoteInPublicReply(message)
  )
    return null;

  const explicit = message.origin === 'callback' && message.extra?.isExplicitPost === true;
  if (input.producer.kind === 'agent-key') {
    if (!explicit || message.extra?.explicitPostProducer?.fingerprint !== input.producer.fingerprint) return null;
  } else {
    const invocationId = explicit
      ? message.extra?.stream?.turnInvocationId
      : message.lifecycle?.kind === 'response' && message.lifecycle.status === 'completed'
        ? message.lifecycle.invocationId
        : undefined;
    if ((explicit && message.extra?.explicitPostProducer) || invocationId !== input.producer.invocationId) return null;
  }

  const { binding, block } = input;
  const blocks = message.extra?.rich?.blocks ?? [];
  const prior = message.extra?.richAttachments?.find((entry) => entry.blockId === binding.blockId);
  const existingBlock = blocks.find((entry) => entry.id === binding.blockId);
  const sameBlock =
    existingBlock &&
    JSON.stringify(canonicalMessageValue(existingBlock)) === JSON.stringify(canonicalMessageValue(block));
  if (prior) {
    return sameBlock &&
      prior.pluginId === binding.pluginId &&
      prior.reference === binding.reference &&
      prior.sourceMessageId === binding.sourceMessageId &&
      prior.referenceRevision === binding.referenceRevision
      ? { kind: 'replay' }
      : null;
  }
  if (message.extra?.messageSearchAnswer?.blockId === binding.blockId || (existingBlock && !sameBlock)) return null;

  return {
    kind: 'append',
    extra: {
      ...message.extra,
      rich: { v: 1, blocks: existingBlock ? blocks : [...blocks, structuredClone(block)] },
      richAttachments: [...(message.extra?.richAttachments ?? []), structuredClone(binding)],
    },
  };
}

/** Generic rich replacement may replace ordinary blocks while retaining each bound original. */
export function preserveRichAttachments(extra: MessageExtra, current: StoredMessage['extra']): MessageExtra {
  if (!current?.richAttachments?.length) return extra;
  const ids = new Set(current.richAttachments.map((binding) => binding.blockId));
  return {
    ...extra,
    rich: {
      v: 1,
      blocks: [
        ...(extra.rich?.blocks ?? []).filter((block) => !ids.has(block.id)),
        ...(current.rich?.blocks ?? []).filter((block) => ids.has(block.id)),
      ],
    },
  };
}
