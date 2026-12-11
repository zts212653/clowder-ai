import { randomUUID } from 'node:crypto';
import { link, lstat, realpath, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import type { IThreadStore } from '../../../cats/services/stores/ports/ThreadStore.js';

/** Transfer the retired Redis hashes before the verified Memory package opens its private SQLite. */
export async function attachLegacyThreadKv(
  redis: Pick<Redis, 'options' | 'scan' | 'hgetall'>,
  readThreads: NonNullable<IThreadStore['getMany']>,
  dataPath: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (!(await lstat(dataPath)).isDirectory()) throw new Error('Invalid private thread KV directory');
  const directory = await realpath(dataPath);
  const attachment = join(directory, 'legacy-thread-kv.json');
  const alreadyAttached = async () => {
    const existing = await lstat(attachment).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (existing && !existing.isFile()) throw new Error('Invalid legacy thread KV attachment');
    return existing !== undefined;
  };
  if (await alreadyAttached()) return;

  // SCAN takes physical keys. HGETALL receives the logical key so ioredis applies
  // the same deployment namespace as the old store, exactly once.
  const namespace = redis.options.keyPrefix ?? '';
  const prefix = namespace + 'cat-cafe:memory:';
  const pattern = prefix.replace(/[\\*?[\]]/g, '\\$&') + '*';
  const threadIds = new Set<string>();
  let cursor = '0';
  do {
    signal.throwIfAborted();
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = nextCursor;
    for (const key of keys) {
      if (key.startsWith(prefix) && key.length > prefix.length) threadIds.add(key.slice(prefix.length));
    }
  } while (cursor !== '0');

  // The ordinary single-thread get can recover missing rows by writing to Redis.
  const ordered = [...threadIds].sort();
  const retained = await readThreads(
    ordered.filter((id) => id !== 'default'),
    { recoverMissing: false, signal },
  );
  const snapshot: [string, [string, string][]][] = [];
  for (const threadId of ordered) {
    signal.throwIfAborted();
    if (threadId !== 'default' && !retained.get(threadId)) continue;
    const raw = Object.entries(await redis.hgetall('cat-cafe:memory:' + threadId));
    if (raw.length) snapshot.push([threadId, raw]);
  }

  signal.throwIfAborted();
  if (!(await lstat(dataPath)).isDirectory() || (await realpath(dataPath)) !== directory) {
    throw new Error('Private thread KV directory changed during import');
  }

  const temporary = join(directory, '.legacy-thread-kv-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, threads: snapshot }), {
      flag: 'wx',
      mode: 0o600,
      signal,
    });
    signal.throwIfAborted();
    // Atomic, no replacement: a completed export or an existing offline attachment wins.
    await link(temporary, attachment).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST' || !(await alreadyAttached())) throw error;
    });
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
