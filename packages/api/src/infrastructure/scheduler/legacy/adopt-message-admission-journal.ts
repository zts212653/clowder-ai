import { setImmediate } from 'node:timers/promises';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  type MessageAdmission,
  messageAdmissionSchema,
} from '../../../domains/cats/services/stores/message-admission.js';

const PAGE_SIZE = 32;
const transferComplete = Symbol('messageAdmissionTransferComplete');
export type MessageAdmissionTransferReceipt = { readonly [transferComplete]: true };

export async function completeMessageAdmissionTransfer(
  transfer: ReturnType<typeof createMessageAdmissionTransfer>,
  signal: AbortSignal,
): Promise<MessageAdmissionTransferReceipt> {
  while (!(await transfer(signal))) await setImmediate(undefined, { signal });
  return { [transferComplete]: true };
}
const legacyRedisKey = 'msg:memory-events:pending';
const legacyRedisCoordinate = messageAdmissionSchema
  .omit({ ownerUserId: true })
  .extend({ owner: z.string().min(1) })
  .strip();
const legacySqliteCoordinate = z.object({
  owner: z.string().min(1),
  event: messageAdmissionSchema
    .omit({ ownerUserId: true, catId: true })
    .extend({ cat: z.string().min(1) })
    .strip(),
});

function fromRedis(payload: string): MessageAdmission {
  const { owner, ...coordinate } = legacyRedisCoordinate.parse(JSON.parse(payload));
  return { ownerUserId: owner, ...coordinate };
}

function fromSqlite(payload: string): MessageAdmission {
  const {
    owner,
    event: { cat, ...coordinate },
  } = legacySqliteCoordinate.parse(JSON.parse(payload));
  return { ownerUserId: owner, catId: cat, ...coordinate };
}

/** Copy bounded pages from stopped legacy producers; progress lives only in the destination. */
export function createMessageAdmissionTransfer(
  db: Database.Database,
  stage: (entries: MessageAdmission[]) => unknown,
  redis?: Pick<RedisClient, 'zrange'>,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_admission_transfer (
    source TEXT PRIMARY KEY, cursor INTEGER NOT NULL, complete INTEGER NOT NULL
  )`);
  const progress = db.prepare('SELECT cursor, complete FROM message_admission_transfer WHERE source = ?');
  const advance = db.prepare('INSERT OR REPLACE INTO message_admission_transfer VALUES (?, ?, ?)');
  const sqliteSource = redis ? 'intent-table:redis' : 'intent-table:local';
  const redisSource = 'intent-index:redis';
  const progressOf = (source: string) =>
    (progress.get(source) as { cursor: number; complete: number } | undefined) ?? { cursor: 0, complete: 0 };
  const hasLegacyTable = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_event_outbox'",
  );
  return async function transfer(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const sqlite = progressOf(sqliteSource);
    if (!sqlite.complete) {
      const rows = hasLegacyTable.get()
        ? (db
            .prepare(`
        SELECT rowid, payload FROM memory_event_outbox
        WHERE rowid > ? AND json_extract(payload, '$.kind') = 'magic_word'
        ORDER BY rowid LIMIT ?
      `)
            .all(sqlite.cursor, PAGE_SIZE) as { rowid: number; payload: string }[])
        : [];
      if (rows.length) {
        await stage(rows.map(({ payload }) => fromSqlite(payload)));
        signal.throwIfAborted();
      }
      const complete = rows.length < PAGE_SIZE;
      advance.run(sqliteSource, rows.at(-1)?.rowid ?? sqlite.cursor, Number(complete));
      if (!complete) return false;
    }
    const index = progressOf(redisSource);
    if (redis && !index.complete) {
      const rows = await redis.zrange(legacyRedisKey, index.cursor, index.cursor + PAGE_SIZE - 1);
      signal.throwIfAborted();
      if (rows.length) {
        await stage(rows.map(fromRedis));
        signal.throwIfAborted();
      }
      const complete = rows.length < PAGE_SIZE;
      advance.run(redisSource, index.cursor + rows.length, Number(complete));
      if (!complete) return false;
    }
    return true;
  };
}
