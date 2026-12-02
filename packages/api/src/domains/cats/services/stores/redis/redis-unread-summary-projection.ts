import type { CatId } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { parseCursor } from '../cursor.js';
import type {
  StoredMessage,
  ThreadUnreadMessageProjection,
  ThreadUnreadProjectionCursor,
} from '../ports/MessageStore.js';
import { awaitStoreRead, type StoreReadOptions, throwIfStoreReadAborted } from '../ports/StoreReadOptions.js';
import { type MeasureUnreadRead, unmeasuredUnreadRead } from '../ports/ThreadReadStateStore.js';
import { MessageKeys } from '../redis-keys/message-keys.js';
import {
  isDurableOwnerReadEvidence,
  isManagedHoldConnectorMessage,
  isSystemUserMessage,
  passesManagedHoldViewerBoundary,
} from '../visibility.js';
import { safeParseConnectorSource, safeParseExtra, safeParseMessageFrom } from './redis-message-parsers.js';

type PipelineResults = Array<[Error | null, unknown]> | null;
type UnreadFields = Array<string | null>;

const UNREAD_FIELDS = [
  'userId',
  'catId',
  'from',
  'source',
  'deletedAt',
  'mentionsUser',
  'deliveryStatus',
  'origin',
  'threadId',
] as const;

const UNREAD_BATCH_SIZE = 1000;
const COMPACT_UNREAD_BATCH_SIZE = 512;

// A null row is the first tuple repeated verbatim. Redis reads all hashes in
// the current batch and never decides visibility or reuses an earlier result.
const COMPACT_UNREAD_FIELDS_LUA = `
local first = redis.call('HMGET', KEYS[1], unpack(ARGV))
local tail = {}
for i = 2, #KEYS do
  local row = redis.call('HMGET', KEYS[i], unpack(ARGV))
  local same = true
  for field = 1, #ARGV do
    if row[field] ~= first[field] then
      same = false
      break
    end
  end
  if same then tail[i - 1] = false else tail[i - 1] = row end
end
return {first, tail}
`;

async function readUnreadFields(
  redis: RedisClient,
  batch: readonly string[],
  compact: boolean,
  options?: StoreReadOptions,
): Promise<UnreadFields[]> {
  if (compact) {
    const value = await awaitStoreRead(
      redis.eval(COMPACT_UNREAD_FIELDS_LUA, batch.length, ...batch.map(MessageKeys.detail), ...UNREAD_FIELDS),
      options,
    );
    if (!Array.isArray(value) || value.length !== 2) throw new Error('Unread compact batch returned an invalid result');
    const [first, tail] = value as [UnreadFields, (UnreadFields | null)[]];
    if (
      !Array.isArray(first) ||
      first.length !== UNREAD_FIELDS.length ||
      !Array.isArray(tail) ||
      tail.length !== batch.length - 1
    ) {
      throw new Error('Unread compact batch returned an invalid row or length');
    }
    return [
      first,
      ...tail.map((fields) => {
        if (fields === null) return first;
        if (!Array.isArray(fields) || fields.length !== UNREAD_FIELDS.length) {
          throw new Error('Unread compact batch returned an invalid row');
        }
        return fields;
      }),
    ];
  }

  const pipeline = redis.pipeline();
  for (const messageId of batch) pipeline.hmget(MessageKeys.detail(messageId), ...UNREAD_FIELDS);
  const results = (await awaitStoreRead(pipeline.exec(), options)) as PipelineResults;
  return batch.map((_, index) => readPipelineValue<UnreadFields>(results, index, 'Unread hash'));
}

function readPipelineValue<T>(results: PipelineResults, index: number, label: string): T {
  if (!results) throw new Error(`${label} pipeline returned no results`);
  const entry = results[index];
  if (!entry) throw new Error(`${label} pipeline omitted command ${index}`);
  const [error, value] = entry;
  if (error) throw error;
  return value as T;
}

function resolveViewerBoundProjectionCursor(
  cursor: ThreadUnreadProjectionCursor,
  resultIndex: number | undefined,
  results: PipelineResults,
  userId: string,
): ThreadUnreadProjectionCursor {
  if (resultIndex === undefined || !cursor.fallbackAfterId) return cursor;
  const fields = readPipelineValue<Array<string | null>>(results, resultIndex, 'Unread anchor eligibility');
  if (fields.every((field) => field === null)) {
    // A pruned canonical anchor retains its encoded monotonic position.
    return cursor;
  }
  const [messageUserId, catIdRaw, fromRaw, source, deliveryStatus, origin, threadId, extra] = fields;
  const message = {
    userId: messageUserId ?? '',
    catId: (catIdRaw || null) as CatId | null,
    from: safeParseMessageFrom(fromRaw),
    threadId: threadId ?? '',
    source: safeParseConnectorSource(source ?? undefined),
    extra: safeParseExtra(extra ?? undefined),
    ...(deliveryStatus ? { deliveryStatus } : {}),
    ...(origin ? { origin } : {}),
  } as StoredMessage;
  const eligible =
    message.threadId === cursor.threadId &&
    isDurableOwnerReadEvidence(message) &&
    passesManagedHoldViewerBoundary(message, userId);
  return eligible ? cursor : { threadId: cursor.threadId, afterId: cursor.fallbackAfterId };
}

async function selectViewerBoundProjectionCursors(
  redis: RedisClient,
  cursors: readonly ThreadUnreadProjectionCursor[],
  userId: string,
  options?: StoreReadOptions,
): Promise<ThreadUnreadProjectionCursor[]> {
  const pipeline = redis.pipeline();
  const selected = [...cursors];
  const commandIndexByCursor = new Map<number, number>();
  let commandIndex = 0;
  for (const [index, cursor] of cursors.entries()) {
    if (!cursor.fallbackAfterId || cursor.fallbackAfterId === cursor.afterId) continue;
    let parsed: ReturnType<typeof parseCursor> = null;
    try {
      parsed = parseCursor(cursor.afterId);
    } catch {
      // A malformed durable anchor is not a scan frontier.
    }
    if (parsed?.version !== 2) {
      selected[index] = { threadId: cursor.threadId, afterId: cursor.fallbackAfterId };
      continue;
    }
    commandIndexByCursor.set(index, commandIndex++);
    pipeline.hmget(
      MessageKeys.detail(parsed.id),
      'userId',
      'catId',
      'from',
      'source',
      'deliveryStatus',
      'origin',
      'threadId',
      'extra',
    );
  }
  if (commandIndex === 0) return selected;

  const results = (await awaitStoreRead(pipeline.exec(), options)) as PipelineResults;
  return selected.map((cursor, index) =>
    resolveViewerBoundProjectionCursor(cursor, commandIndexByCursor.get(index), results, userId),
  );
}

async function projectMessageIds(
  redis: RedisClient,
  cursors: readonly ThreadUnreadProjectionCursor[],
  options?: StoreReadOptions,
): Promise<Map<string, string[]>> {
  const cursorPlans = cursors.map((cursor) => {
    const { afterId } = cursor;
    const parsed = parseCursor(afterId);
    if (!parsed) throw new Error('Unread projection cursor must not be empty');
    return { cursor, parsed };
  });

  // Resolve legacy v1 cursors in the same visibility domain as
  // RedisMessageStore.getByThreadAfter. HGET is authoritative when the cursor
  // member was evicted from the visibility ZSET; ZSCORE is the fallback for a
  // surviving index member whose message hash was pruned.
  const legacyPlans = cursorPlans.filter(({ parsed }) => parsed.version === 1);
  let positionResults: PipelineResults = null;
  if (legacyPlans.length > 0) {
    const positionPipeline = redis.pipeline();
    for (const { cursor, parsed } of legacyPlans) {
      positionPipeline.hget(MessageKeys.detail(parsed.id), 'visibilitySeq');
      positionPipeline.zscore(MessageKeys.threadVisibility(cursor.threadId), parsed.id);
    }
    positionResults = (await awaitStoreRead(positionPipeline.exec(), options)) as PipelineResults;
    throwIfStoreReadAborted(options);
  }
  let legacyCommandIndex = 0;
  const positions = cursorPlans.map(({ parsed }) => {
    if (parsed.version === 2) return parsed.seq;
    const hashSeq = readPipelineValue<string | null>(positionResults, legacyCommandIndex++, 'Unread visibility hash');
    const indexSeq = readPipelineValue<string | null>(positionResults, legacyCommandIndex++, 'Unread visibility score');
    const raw = hashSeq ?? indexSeq;
    return raw === null ? null : Number(raw);
  });

  type RangePlan = { kind: 'stale' } | { kind: 'scored'; sameScoreIndex: number; higherScoreIndex: number };
  const rangePipeline = redis.pipeline();
  const rangePlans: RangePlan[] = [];
  const idsByThread = new Map<string, string[]>();
  let commandIndex = 0;
  for (const [index, { cursor }] of cursorPlans.entries()) {
    const position = positions[index];
    if (position === null) {
      // #1304: Stale cursor — position can't be resolved in the visibility
      // index (message hash pruned AND ZSET membership evicted). Scanning
      // the entire visibility set (zrange 0 -1) produces phantom 99+ unread
      // badges for every old thread. The cursor was valid at some point; the
      // safe default is 0 unread, not "entire history is unread."
      idsByThread.set(cursor.threadId, []);
      rangePlans.push({ kind: 'stale' });
      continue;
    }
    rangePipeline.zrangebyscore(MessageKeys.threadVisibility(cursor.threadId), position, position);
    const sameScoreIndex = commandIndex++;
    rangePipeline.zrangebyscore(MessageKeys.threadVisibility(cursor.threadId), `(${position}`, '+inf');
    rangePlans.push({ kind: 'scored', sameScoreIndex, higherScoreIndex: commandIndex++ });
  }

  if (commandIndex > 0) {
    const rangeResults = (await awaitStoreRead(rangePipeline.exec(), options)) as PipelineResults;
    throwIfStoreReadAborted(options);
    for (const [index, { cursor, parsed }] of cursorPlans.entries()) {
      const plan = rangePlans[index];
      if (!plan) throw new Error(`Unread range plan missing cursor ${index}`);
      if (plan.kind === 'stale') {
        // Already set to empty in the range-building loop
        continue;
      }
      const sameScoreIds = readPipelineValue<string[]>(rangeResults, plan.sameScoreIndex, 'Unread range');
      const higherScoreIds = readPipelineValue<string[]>(rangeResults, plan.higherScoreIndex, 'Unread range');
      idsByThread.set(cursor.threadId, [...sameScoreIds.filter((id) => id > parsed.id), ...higherScoreIds]);
    }
  }
  return idsByThread;
}

async function foldUnreadFieldBatch(
  redis: RedisClient,
  batch: readonly string[],
  fieldsByMessage: UnreadFields[],
  userId: string,
  threadIdsByMessage: ReadonlyMap<string, string[]>,
  summaries: ReadonlyMap<string, ThreadUnreadMessageProjection>,
  measure: MeasureUnreadRead,
  options?: StoreReadOptions,
): Promise<void> {
  const holdOffsets = fieldsByMessage.flatMap(([owner, catId, from, source, , , , , threadId], index) => {
    if (owner !== userId || !source) return [];
    const message = {
      userId: owner,
      catId: (catId || null) as CatId | null,
      from: safeParseMessageFrom(from),
      threadId: threadId ?? '',
      source: safeParseConnectorSource(source),
    };
    return isManagedHoldConnectorMessage(message) ? [index] : [];
  });
  if (holdOffsets.length > 0) {
    const pipeline = redis.pipeline();
    // Read the extra and its eligibility fields together for this small subset.
    holdOffsets.forEach((index) => pipeline.hmget(MessageKeys.detail(batch[index]!), ...UNREAD_FIELDS, 'extra'));
    const holds = (await measure('messageMetadataReadMs', () =>
      awaitStoreRead(pipeline.exec(), options),
    )) as PipelineResults;
    throwIfStoreReadAborted(options);
    holdOffsets.forEach((index, offset) => {
      fieldsByMessage[index] = readPipelineValue<Array<string | null>>(holds, offset, 'Unread managed-hold hash');
    });
  }
  await measure('messageFoldMs', () => {
    let firstProjection: ReturnType<typeof isProjectedUnread> | undefined;
    for (let index = 0; index < batch.length; index += 1) {
      const messageId = batch[index];
      if (!messageId) throw new Error(`Unread hash batch missing message ${index}`);
      const fields = fieldsByMessage[index]!;
      const projected =
        fields === fieldsByMessage[0]
          ? (firstProjection ??= isProjectedUnread(fields, userId))
          : isProjectedUnread(fields, userId);
      if (!projected.unread) continue;
      for (const threadId of threadIdsByMessage.get(messageId) ?? []) {
        const summary = summaries.get(threadId);
        if (!summary) throw new Error(`Unread summary missing thread ${threadId}`);
        summary.unreadCount += 1;
        if (projected.mentioned) summary.hasUserMention = true;
      }
    }
  });
}

async function summarizeMessageFields(
  redis: RedisClient,
  idsByThread: ReadonlyMap<string, string[]>,
  userId: string,
  measure: MeasureUnreadRead,
  options?: StoreReadOptions,
): Promise<Map<string, ThreadUnreadMessageProjection>> {
  const threadIdsByMessage = new Map<string, string[]>();
  const summaries = new Map<string, ThreadUnreadMessageProjection>();
  for (const [threadId, ids] of idsByThread) {
    summaries.set(threadId, { threadId, unreadCount: 0, hasUserMention: false });
    for (const id of ids) {
      const targets = threadIdsByMessage.get(id) ?? [];
      targets.push(threadId);
      threadIdsByMessage.set(id, targets);
    }
  }
  const uniqueIds = [...threadIdsByMessage.keys()];
  let tryCompact = uniqueIds.length >= 4 * UNREAD_BATCH_SIZE;
  let compact = false;
  for (let offset = 0; offset < uniqueIds.length; ) {
    throwIfStoreReadAborted(options);
    const batchSize = compact ? COMPACT_UNREAD_BATCH_SIZE : UNREAD_BATCH_SIZE;
    const batch = uniqueIds.slice(offset, offset + batchSize);
    offset += batch.length;
    const fields: UnreadFields[] = await measure(compact ? 'compactMetadataReadMs' : 'messageMetadataReadMs', () =>
      readUnreadFields(redis, batch, compact, options),
    );
    throwIfStoreReadAborted(options);
    if (tryCompact && uniqueIds.length - offset >= COMPACT_UNREAD_BATCH_SIZE) {
      const first = fields[0];
      // Prefer batches with strong exact repetition, and leave owner connector
      // batches on the ordinary path where per-message extra reads are common.
      const repetitive =
        first &&
        (first[0] !== userId || !first[3]) &&
        fields.filter((row) => row === first || row.every((value, index) => value === first[index])).length * 8 >=
          fields.length * 7;
      if (compact && !repetitive) tryCompact = false;
      compact = !!repetitive;
    }
    await foldUnreadFieldBatch(redis, batch, fields, userId, threadIdsByMessage, summaries, measure, options);
  }
  // Keep only counts across awaits, releasing raw metadata before the next batch.
  return summaries;
}

function isProjectedUnread(fields: Array<string | null>, userId: string): { unread: boolean; mentioned: boolean } {
  const [messageUserId, catIdRaw, fromRaw, source, deletedAt, mentionsUser, deliveryStatus, origin, threadId, extra] =
    fields;
  const catId = (catIdRaw || null) as CatId | null;
  const from = safeParseMessageFrom(fromRaw);
  const managedHoldMessage = {
    userId: messageUserId ?? '',
    catId,
    from,
    threadId: threadId ?? '',
    source: safeParseConnectorSource(source ?? undefined),
    extra: safeParseExtra(extra ?? undefined),
  };
  if (!passesManagedHoldViewerBoundary(managedHoldMessage, userId)) {
    return { unread: false, mentioned: false };
  }
  const visibleToUser = messageUserId === userId || isSystemUserMessage({ userId: messageUserId ?? '', catId, from });
  const timelinePublished =
    !deliveryStatus ||
    deliveryStatus === 'delivered' ||
    (deliveryStatus === 'queued' &&
      (from ? from.kind === 'agent' : catId !== null && catId !== 'system') &&
      (!from ? messageUserId !== 'system' && messageUserId !== 'scheduler' : true) &&
      origin !== 'briefing');
  return {
    unread:
      visibleToUser && timelinePublished && !deletedAt && (from ? from.kind !== 'user' : catId !== null || !!source),
    mentioned: mentionsUser === '1',
  };
}

export async function projectRedisUnreadSummaries(
  redis: RedisClient,
  cursors: readonly ThreadUnreadProjectionCursor[],
  userId: string,
  options?: StoreReadOptions,
  measure: MeasureUnreadRead = unmeasuredUnreadRead,
): Promise<ThreadUnreadMessageProjection[]> {
  throwIfStoreReadAborted(options);
  if (cursors.length === 0) return [];
  const viewerBoundCursors = await measure('viewerAnchorMs', () =>
    selectViewerBoundProjectionCursors(redis, cursors, userId, options),
  );
  throwIfStoreReadAborted(options);
  const idsByThread = await measure('messageRangeMs', () => projectMessageIds(redis, viewerBoundCursors, options));
  const summaries = await summarizeMessageFields(redis, idsByThread, userId, measure, options);

  return viewerBoundCursors.map(({ threadId }) => {
    const summary = summaries.get(threadId);
    if (!summary) throw new Error(`Unread summary missing thread ${threadId}`);
    return { ...summary };
  });
}
