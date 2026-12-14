import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { IThreadStore } from '../domains/cats/services/stores/ports/ThreadStore.js';
import { canAccessThread } from '../domains/guides/guide-state-access.js';

export const recallPageQuery = z
  .object({
    days: z.enum(['0', '7', '14', '30']).default('7'),
    threadId: z.string().trim().min(1).max(4000).optional(),
    source: z.enum(['all', 'pull', 'push']).default('all'),
    catId: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(6000).optional(),
  })
  .strict();
export type RecallPageQuery = z.infer<typeof recallPageQuery>;
const cursorSchema = z
  .object({ to: z.number().int().nonnegative(), at: z.number().int().nonnegative(), key: z.string().min(1).max(4000) })
  .strict();
export type RecallPageCursor = z.infer<typeof cursorSchema>;

/** A cursor is bound to its owner and filters, and freezes the upper time boundary. */
export function recallPageCursors() {
  const secret = randomBytes(32);
  const signature = (body: string, owner: string, query: RecallPageQuery) =>
    createHmac('sha256', secret)
      .update(JSON.stringify([owner, query.days, query.source, query.catId ?? '', query.threadId ?? '', body]))
      .digest();
  return {
    encode(cursor: RecallPageCursor, owner: string, query: RecallPageQuery) {
      const body = Buffer.from(JSON.stringify(cursor)).toString('base64url');
      return `${body}.${signature(body, owner, query).toString('base64url')}`;
    },
    decode(owner: string, query: RecallPageQuery): RecallPageCursor | null | 'invalid' {
      if (!query.cursor) return null;
      try {
        const [body, mac, extra] = query.cursor.split('.');
        if (!body || !mac || extra) return 'invalid';
        const bytes = Buffer.from(mac, 'base64url');
        const expected = signature(body, owner, query);
        if (bytes.length !== expected.length || !timingSafeEqual(bytes, expected)) return 'invalid';
        const cursor = cursorSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString()));
        if (
          cursor.to > Date.now() ||
          cursor.at > cursor.to ||
          cursor.at < (query.days === '0' ? 0 : cursor.to - Number(query.days) * 86400000)
        )
          return 'invalid';
        return cursor;
      } catch {
        return 'invalid';
      }
    },
  };
}

/** Revalidate indexed IDs; foreign/deleted threads cannot contribute names, rows, or counts. */
export async function visibleRecallThreads(
  owner: string,
  store: Pick<IThreadStore, 'list' | 'get'> & Partial<Pick<IThreadStore, 'getMany'>>,
) {
  const ids = [...new Set((await store.list(owner)).map((thread) => thread.id))];
  const canonical = await store.getMany?.(ids, { recoverMissing: false });
  const threads = new Map<string, string>();
  for (let offset = 0; offset < ids.length; offset += 4) {
    const group = ids.slice(offset, offset + 4);
    const batch = canonical
      ? group.map((id) => canonical.get(id))
      : await Promise.all(group.map((id) => store.get(id)));
    for (const thread of batch) {
      if (thread && !thread.deletedAt && (canAccessThread(thread, owner) || thread.createdBy === 'system'))
        threads.set(thread.id, thread.title?.trim() || '未命名对话');
    }
  }
  return threads;
}
