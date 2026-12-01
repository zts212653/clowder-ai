import { createHash } from 'node:crypto';
import { lstat, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

export function createManagedTranscriptTrash(dataDir: string, owner: string) {
  const threads = join(dataDir, 'threads');
  const storage = join(dataDir, 'storage-trash');
  const vault = join(storage, createHash('sha256').update(owner).digest('hex'));
  const info = (path: string) =>
    lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  async function directory(path: string) {
    const stats = await info(path);
    if (!stats) return null;
    if (!stats.isDirectory() || stats.isSymbolicLink()) return false;
    return `${stats.dev}:${stats.ino}`;
  }
  function source(threadId: string) {
    return /^[a-z0-9][a-z0-9_-]{0,199}$/i.test(threadId) ? join(threads, threadId) : null;
  }
  return {
    quarantineRoot: vault,
    async lookup(archiveId: string, identity: string) {
      if (
        !/^[a-f0-9-]{36}$/i.test(archiveId) ||
        (await directory(storage)) === false ||
        (await directory(vault)) === false
      )
        return undefined;
      const path = join(vault, archiveId);
      return (await directory(path)) === identity ? path : undefined;
    },
    async inspect(threadId: string) {
      const path = source(threadId);
      if (!path || (await directory(threads)) === false) return false;
      return directory(path);
    },
    async move(
      threadId: string,
      item: { operationId: string; identity: string },
      direction: 'trash' | 'restore',
      assertCurrent: () => Promise<void>,
    ) {
      const original = source(threadId);
      if (!original || !/^[a-f0-9-]{36}$/i.test(item.operationId)) return 'transcript-unavailable';
      if (
        (await directory(threads)) === false ||
        (await directory(storage)) === false ||
        (await directory(vault)) === false
      )
        return 'transcript-unavailable';
      if (direction === 'trash') await mkdir(vault, { recursive: true });
      const saved = join(vault, item.operationId);
      const [from, to] = direction === 'trash' ? [original, saved] : [saved, original];
      const [located, target] = await Promise.all([directory(from), directory(to)]);
      if (located === null && target === item.identity) return undefined;
      if (target !== null) return 'restore-path-occupied';
      if (located !== item.identity) return 'transcript-changed';
      await assertCurrent();
      await rename(from, to);
      return undefined;
    },
  };
}

export type ManagedTranscriptTrash = ReturnType<typeof createManagedTranscriptTrash>;
