import {
  buildHumanDispositionLedgerReceipt,
  type HumanDispositionLedgerEntry,
  type HumanDispositionLedgerReceipt,
  humanDispositionLedgerEntrySchema,
  humanDispositionLedgerReceiptSchema,
} from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { z } from 'zod';
import { HumanDispositionKeys } from './human-disposition-keys.js';

const cursorSchema = z
  .object({
    decidedAt: z.number().finite().nonnegative(),
    sourceRef: z.string().trim().min(1).max(500),
  })
  .strict();

const pageOptionsSchema = z
  .object({
    limit: z.number().int().min(1).max(100),
    scanLimit: z.number().int().min(1).max(500).optional(),
    cursor: cursorSchema.optional(),
  })
  .strict();

export type HumanDispositionLedgerCursor = z.infer<typeof cursorSchema>;

export interface HumanDispositionLedgerPageOptions {
  limit: number;
  scanLimit?: number;
  cursor?: HumanDispositionLedgerCursor;
}

export interface HumanDispositionLedgerPage {
  entries: HumanDispositionLedgerEntry[];
  scannedCount: number;
  nextCursor?: HumanDispositionLedgerCursor;
}

export interface HumanDispositionLedgerQueryOptions extends HumanDispositionLedgerPageOptions {
  interactionKind?: string;
  subjectRef?: string;
}

export const PERSON_DISPOSITION_KIND = 'person_memory_proposal';
type DispositionCursorState = 'start' | 'absent' | 'match' | 'mismatch' | 'invariant';

export function compareDispositionCursors(left: HumanDispositionLedgerCursor, right: HumanDispositionLedgerCursor) {
  return right.decidedAt - left.decidedAt || Buffer.compare(Buffer.from(right.sourceRef), Buffer.from(left.sourceRef));
}

export function dispositionScanLimit(limit: number) {
  return Math.min(Math.max(limit * 4, 20), 500);
}

export class HumanDispositionLedgerCursorError extends Error {
  constructor() {
    super('human disposition ledger cursor does not match immutable index truth');
    this.name = 'HumanDispositionLedgerCursorError';
  }
}

export class HumanDispositionLedgerInvariantError extends Error {
  constructor() {
    super('human disposition ledger receipt cannot hydrate exact producer truth');
    this.name = 'HumanDispositionLedgerInvariantError';
  }
}

export interface HumanDispositionProducerEntryLoader {
  loadEntry(input: {
    ownerUserId: string;
    receipt: HumanDispositionLedgerReceipt;
  }): Promise<HumanDispositionLedgerEntry | null>;
}

interface LedgerListBehavior {
  strictHydration?: boolean;
  interactionKind?: string;
}

function indexedCursor(raw: string[], index: number): HumanDispositionLedgerCursor | null {
  const sourceRef = raw[index * 2];
  const scoreText = raw[index * 2 + 1];
  if (sourceRef === undefined || scoreText === undefined) return null;
  return { decidedAt: Number(scoreText), sourceRef };
}

function shouldIncludeEntry(
  entry: HumanDispositionLedgerEntry | null,
  behavior: LedgerListBehavior,
): entry is HumanDispositionLedgerEntry {
  if (!entry && behavior.strictHydration) throw new HumanDispositionLedgerInvariantError();
  return entry !== null && (!behavior.interactionKind || entry.episode.interactionKind === behavior.interactionKind);
}

export class HumanDispositionLedger {
  constructor(
    private readonly redis: RedisClient,
    private readonly producerLoader: HumanDispositionProducerEntryLoader,
  ) {}

  async get(ownerUserId: string, sourceRef: string): Promise<HumanDispositionLedgerEntry | null> {
    const raw = await this.redis.hget(HumanDispositionKeys.receipts(ownerUserId), sourceRef);
    if (!raw) return null;
    const receipt = humanDispositionLedgerReceiptSchema.safeParse(this.parseJson(raw));
    if (!receipt.success || receipt.data.sourceRef !== sourceRef) return null;
    if (!(await this.hasExactIndexes(ownerUserId, receipt.data))) return null;
    return this.hydrate(ownerUserId, receipt.data);
  }

  async listByOwner(
    ownerUserId: string,
    options: HumanDispositionLedgerPageOptions,
  ): Promise<HumanDispositionLedgerPage> {
    return this.listIndex(ownerUserId, HumanDispositionKeys.episodes(ownerUserId), options);
  }

  async listBySubject(
    ownerUserId: string,
    subjectRef: string,
    options: HumanDispositionLedgerPageOptions,
  ): Promise<HumanDispositionLedgerPage> {
    return this.listIndex(ownerUserId, HumanDispositionKeys.subject(ownerUserId, subjectRef), options, subjectRef);
  }

  async query(ownerUserId: string, options: HumanDispositionLedgerQueryOptions): Promise<HumanDispositionLedgerPage> {
    const { interactionKind, subjectRef, ...pageOptions } = options;
    const indexKey = subjectRef
      ? HumanDispositionKeys.subject(ownerUserId, subjectRef)
      : HumanDispositionKeys.episodes(ownerUserId);
    return this.listIndex(ownerUserId, indexKey, pageOptions, subjectRef, {
      strictHydration: true,
      interactionKind,
    });
  }

  /** Pull a bounded window of retained producer positions, skipping obsolete People receipt indexes. */
  async retainedWindow(
    ownerUserId: string,
    { subjectRef, after, limit }: { subjectRef?: string; after?: HumanDispositionLedgerCursor; limit: number },
  ) {
    const indexKey = subjectRef
      ? HumanDispositionKeys.subject(ownerUserId, subjectRef)
      : HumanDispositionKeys.episodes(ownerUserId);
    const receiptKey = HumanDispositionKeys.receipts(ownerUserId);
    const { rank: startRank, cursorState } = await this.resolveRetainedStart(ownerUserId, indexKey, after, subjectRef);
    const rows: Array<{
      cursor: HumanDispositionLedgerCursor;
      read: () => Promise<HumanDispositionLedgerEntry | null>;
    }> = [];
    let rank = startRank;
    while (rows.length <= limit) {
      const raw = await this.redis.zrevrange(indexKey, rank, rank + limit, 'WITHSCORES');
      const cursors = Array.from({ length: Math.floor(raw.length / 2) }, (_, index) =>
        indexedCursor(raw, index),
      ).filter((cursor) => cursor !== null);
      if (!cursors.length) break;
      const receipts = await this.redis.hmget(receiptKey, ...cursors.map(({ sourceRef }) => sourceRef));
      rows.push(
        ...cursors.flatMap((cursor, index) => {
          const receipt = this.parseReceipt(receipts[index] ?? null);
          return receipt?.interactionKind === PERSON_DISPOSITION_KIND
            ? []
            : [
                {
                  cursor,
                  read: () => this.hydrateReceiptAtCursor(ownerUserId, cursor, subjectRef, receipt),
                },
              ];
        }),
      );
      if (cursors.length <= limit) break;
      rank += cursors.length;
    }
    const hasMore = rows.length > limit;
    return { cursorState, rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
  }

  private async resolveRetainedStart(
    ownerUserId: string,
    indexKey: string,
    after?: HumanDispositionLedgerCursor,
    subjectRef?: string,
  ): Promise<{ rank: number; cursorState: DispositionCursorState }> {
    if (!after) return { rank: 0, cursorState: 'start' };
    const [rank, raw] = await Promise.all([
      this.redis.zrevrank(indexKey, after.sourceRef),
      this.redis.hget(HumanDispositionKeys.receipts(ownerUserId), after.sourceRef),
    ]);
    const receipt = this.parseReceipt(raw);
    if (rank === null || receipt?.interactionKind === PERSON_DISPOSITION_KIND) {
      return { rank: await this.seekAfter(indexKey, after), cursorState: 'absent' };
    }
    const score = await this.redis.zscore(indexKey, after.sourceRef);
    if (score === null || Number(score) !== after.decidedAt) return { rank: rank + 1, cursorState: 'mismatch' };
    const entry = await this.hydrateReceiptAtCursor(ownerUserId, after, subjectRef, receipt);
    return { rank: rank + 1, cursorState: entry ? 'match' : 'invariant' };
  }

  private async seekAfter(indexKey: string, after: HumanDispositionLedgerCursor) {
    // A live People anchor need not have a Redis rank. Seek its insertion point in the same order.
    let start = 0;
    let end = await this.redis.zcard(indexKey);
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      const cursor = indexedCursor(await this.redis.zrevrange(indexKey, middle, middle, 'WITHSCORES'), 0);
      if (cursor && compareDispositionCursors(cursor, after) <= 0) start = middle + 1;
      else end = middle;
    }
    return start;
  }

  private async listIndex(
    ownerUserId: string,
    indexKey: string,
    optionsInput: HumanDispositionLedgerPageOptions,
    expectedSubjectRef?: string,
    behavior: LedgerListBehavior = {},
  ): Promise<HumanDispositionLedgerPage> {
    const options = pageOptionsSchema.parse(optionsInput);
    const scanLimit = options.scanLimit ?? dispositionScanLimit(options.limit);
    const startRank = await this.resolveStartRank(
      ownerUserId,
      indexKey,
      options.cursor,
      expectedSubjectRef,
      behavior.strictHydration === true,
    );
    if (startRank === null) return { entries: [], scannedCount: 0 };

    const raw = await this.redis.zrevrange(indexKey, startRank, startRank + scanLimit, 'WITHSCORES');
    const availablePairs = Math.floor(raw.length / 2);
    const processCount = Math.min(availablePairs, scanLimit);
    const entries: HumanDispositionLedgerEntry[] = [];
    let scannedCount = 0;
    let lastScanned: HumanDispositionLedgerCursor | undefined;
    let hasMore = availablePairs > processCount;

    for (let index = 0; index < processCount; index += 1) {
      const cursor = indexedCursor(raw, index);
      if (!cursor) break;
      scannedCount += 1;
      lastScanned = cursor;

      const entry = await this.hydrateIndexedReceipt(ownerUserId, lastScanned, expectedSubjectRef);
      if (shouldIncludeEntry(entry, behavior)) entries.push(entry);

      if (entries.length === options.limit) {
        hasMore = hasMore || index + 1 < availablePairs;
        break;
      }
    }

    return {
      entries,
      scannedCount,
      ...(hasMore && lastScanned ? { nextCursor: lastScanned } : {}),
    };
  }

  private async resolveStartRank(
    ownerUserId: string,
    indexKey: string,
    cursor: HumanDispositionLedgerCursor | undefined,
    expectedSubjectRef: string | undefined,
    strict: boolean,
  ): Promise<number | null> {
    if (!cursor) return 0;
    const [rank, score] = await Promise.all([
      this.redis.zrevrank(indexKey, cursor.sourceRef),
      this.redis.zscore(indexKey, cursor.sourceRef),
    ]);
    if (rank === null || score === null || Number(score) !== cursor.decidedAt) {
      if (strict) throw new HumanDispositionLedgerCursorError();
      return null;
    }
    if (strict) {
      const entry = await this.hydrateIndexedReceipt(ownerUserId, cursor, expectedSubjectRef);
      if (!entry) throw new HumanDispositionLedgerInvariantError();
    }
    return rank + 1;
  }

  private async hydrateIndexedReceipt(
    ownerUserId: string,
    cursor: HumanDispositionLedgerCursor,
    expectedSubjectRef?: string,
  ): Promise<HumanDispositionLedgerEntry | null> {
    const raw = await this.redis.hget(HumanDispositionKeys.receipts(ownerUserId), cursor.sourceRef);
    return this.hydrateReceiptAtCursor(ownerUserId, cursor, expectedSubjectRef, this.parseReceipt(raw));
  }

  private async hydrateReceiptAtCursor(
    ownerUserId: string,
    cursor: HumanDispositionLedgerCursor,
    expectedSubjectRef: string | undefined,
    receipt: HumanDispositionLedgerReceipt | null,
  ): Promise<HumanDispositionLedgerEntry | null> {
    if (!receipt || receipt.sourceRef !== cursor.sourceRef || receipt.decidedAt !== cursor.decidedAt) return null;
    if (expectedSubjectRef !== undefined && receipt.subjectRef !== expectedSubjectRef) return null;
    if (!(await this.hasExactIndexes(ownerUserId, receipt))) return null;
    return this.hydrate(ownerUserId, receipt);
  }

  private parseReceipt(raw: string | null) {
    const receipt = humanDispositionLedgerReceiptSchema.safeParse(this.parseJson(raw));
    return receipt.success ? receipt.data : null;
  }

  private async hasExactIndexes(ownerUserId: string, receipt: HumanDispositionLedgerReceipt): Promise<boolean> {
    const [ownerScore, subjectScore] = await Promise.all([
      this.redis.zscore(HumanDispositionKeys.episodes(ownerUserId), receipt.sourceRef),
      this.redis.zscore(HumanDispositionKeys.subject(ownerUserId, receipt.subjectRef), receipt.sourceRef),
    ]);
    return (
      ownerScore !== null &&
      subjectScore !== null &&
      Number(ownerScore) === receipt.decidedAt &&
      Number(subjectScore) === receipt.decidedAt
    );
  }

  private async hydrate(
    ownerUserId: string,
    receipt: HumanDispositionLedgerReceipt,
  ): Promise<HumanDispositionLedgerEntry | null> {
    try {
      const loaded = await this.producerLoader.loadEntry({ ownerUserId, receipt });
      const entry = humanDispositionLedgerEntrySchema.safeParse(loaded);
      if (!entry.success || entry.data.episode.ownerUserId !== ownerUserId) return null;
      const canonicalReceipt = buildHumanDispositionLedgerReceipt(entry.data);
      return JSON.stringify(canonicalReceipt) === JSON.stringify(receipt) ? entry.data : null;
    } catch {
      return null;
    }
  }

  private parseJson(raw: string | null): unknown {
    if (raw === null) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
}
