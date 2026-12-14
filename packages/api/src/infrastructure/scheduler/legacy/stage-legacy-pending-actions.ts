import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';

const PAGE_SIZE = 32;

/** Produce a startup-only attachment from the stopped legacy producer's pending actions. */
export async function stageLegacyPendingActions(source: Database.Database) {
  if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_event_outbox'").get()) {
    return;
  }
  const select = source.prepare(`
    SELECT rowid, id, payload FROM memory_event_outbox
    WHERE rowid > ? AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.kind') END = 'recall'
    ORDER BY rowid LIMIT ?
  `);
  const page = (after: number) => select.all(after, PAGE_SIZE) as { rowid: number; id: string; payload: string }[];
  let rows = page(0);
  if (!rows.length) return;

  const dir = await mkdtemp(join(tmpdir(), 'clowder-pending-actions-'));
  const path = join(dir, 'pending-actions.ndjson');
  const close = async () => {
    await unlink(path);
    await rmdir(dir);
  };
  try {
    const file = await open(path, 'wx', 0o600);
    try {
      while (rows.length) {
        await file.writeFile(rows.map(({ id, payload }) => JSON.stringify({ id, payload })).join('\n') + '\n', 'utf8');
        rows = rows.length === PAGE_SIZE ? page(rows.at(-1)!.rowid) : [];
      }
    } finally {
      await file.close();
    }
    return { path, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
