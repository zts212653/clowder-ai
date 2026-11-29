import type { CatId, MessageFrom, RichMessageExtra } from '@cat-cafe/shared';
import { messageFrom } from '../message-from.js';
import { DEFAULT_THREAD_ID, type StoredMessage } from '../ports/MessageStore.js';
import {
  parseConnectorSourceField,
  safeParseContentBlocks,
  safeParseExtra,
  safeParseLegacyLifecycleMessageFrom,
  safeParseLifecycleMetadata,
  safeParseMentions,
  safeParseMessageFrom,
  safeParseMessageRecall,
} from './redis-message-parsers.js';
import { parseRedisNumber } from './redis-number.js';

/**
 * Exact Redis hash fields required by F332 Matter source projection
 * (`readMatterMessage`, `projectMatterPointer`, `projectMatterSource`).
 *
 * Deliberately excludes `toolEvents`, `thinking`, `metadata`, `pluginMessage`,
 * `custodyOfferV1`, and `companionDeliveryReceipt`. Includes `mentions` and
 * full `safeParseExtra` on rare `system` rows for F332 system-source admission.
 */
export const MATTER_SOURCE_MESSAGE_FIELDS = [
  'id',
  'threadId',
  'userId',
  'catId',
  'from',
  'source',
  'lifecycle',
  'origin',
  'deliveryStatus',
  'deletedAt',
  '_tombstone',
  'recall',
  'visibility',
  'whisperTo',
  'revealedAt',
  'mentions',
  'timestamp',
  'content',
  'contentBlocks',
  'extra',
] as const;

function parseMatterRichExtra(raw: string | undefined): StoredMessage['extra'] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { rich?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.rich || typeof parsed.rich !== 'object') {
      return undefined;
    }
    const rich = parsed.rich as { v?: unknown; blocks?: unknown };
    return rich.v === 1 && Array.isArray(rich.blocks) ? { rich: parsed.rich as RichMessageExtra } : undefined;
  } catch {
    return undefined;
  }
}

function collectMatterFields(fields: ReadonlyArray<string | null>): Record<string, string> | null {
  if (fields.length !== MATTER_SOURCE_MESSAGE_FIELDS.length) return null;
  const data: Record<string, string> = {};
  for (const [index, key] of MATTER_SOURCE_MESSAGE_FIELDS.entries()) {
    const raw = fields[index];
    if (raw !== null && raw !== undefined) data[key] = raw;
  }
  return data.id ? data : null;
}

function parseMatterOrigin(raw: string | undefined): 'stream' | 'callback' | 'briefing' | undefined {
  return raw === 'stream' || raw === 'callback' || raw === 'briefing' ? raw : undefined;
}

function resolveMatterAuthor(
  data: Record<string, string>,
  sourceField: ReturnType<typeof parseConnectorSourceField>,
  origin: 'stream' | 'callback' | 'briefing' | undefined,
): MessageFrom | undefined {
  const explicit = safeParseMessageFrom(data.from) ?? safeParseLegacyLifecycleMessageFrom(data.lifecycle);
  if (explicit) return explicit;
  return messageFrom({
    userId: data.userId ?? 'unknown',
    catId: (data.catId || null) as CatId | null,
    ...(sourceField.kind === 'valid' ? { source: sourceField.source } : {}),
    ...(sourceField.kind === 'invalid' ? { sourceParseFailure: true as const } : {}),
    ...(origin ? { origin } : {}),
  });
}

function applyOptionalMatterFlags(
  target: StoredMessage,
  data: Record<string, string>,
  from: MessageFrom | undefined,
  sourceField: ReturnType<typeof parseConnectorSourceField>,
  origin: 'stream' | 'callback' | 'briefing' | undefined,
): void {
  const contentBlocks = safeParseContentBlocks(data.contentBlocks);
  const lifecycle = safeParseLifecycleMetadata(data.lifecycle);
  const extra = from?.kind === 'system' ? safeParseExtra(data.extra) : parseMatterRichExtra(data.extra);
  const parsedRecall = safeParseMessageRecall(data.recall);
  const deletedAt = data.deletedAt ? parseInt(data.deletedAt, 10) : undefined;

  if (lifecycle) target.lifecycle = lifecycle;
  if (contentBlocks) target.contentBlocks = contentBlocks;
  if (extra) target.extra = extra;
  if (deletedAt) {
    target.deletedAt = deletedAt;
    target.deletedBy = '';
  }
  if (data._tombstone === '1') target._tombstone = true;
  if (origin) target.origin = origin;
  if (data.visibility === 'whisper') target.visibility = 'whisper';
  if (data.whisperTo) target.whisperTo = safeParseMentions(data.whisperTo);
  if (data.revealedAt) target.revealedAt = parseInt(data.revealedAt, 10);
  if (data.deliveryStatus) target.deliveryStatus = data.deliveryStatus as StoredMessage['deliveryStatus'];
  if (parsedRecall) target.recall = parsedRecall;
  if (sourceField.kind === 'valid') target.source = sourceField.source;
  if (sourceField.kind === 'invalid') target.sourceParseFailure = true;
}

export function hydrateMatterSourceMessage(fields: ReadonlyArray<string | null>): StoredMessage | null {
  const data = collectMatterFields(fields);
  if (!data || !data.id) return null;

  const sourceField = parseConnectorSourceField(data.source);
  const origin = parseMatterOrigin(data.origin);
  const from = resolveMatterAuthor(data, sourceField, origin);

  const message: StoredMessage = {
    id: data.id,
    threadId: data.threadId || DEFAULT_THREAD_ID,
    userId: data.userId ?? 'unknown',
    ...(from ? { from } : {}),
    catId: (data.catId || null) as CatId | null,
    content: data.content ?? '',
    mentions: safeParseMentions(data.mentions),
    timestamp: parseRedisNumber(data.timestamp ?? '0'),
  };
  applyOptionalMatterFlags(message, data, from, sourceField, origin);
  return message;
}
