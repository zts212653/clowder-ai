import { createHash } from 'node:crypto';
import type { IThreadStore, ThreadSystemKind } from '../../../cats/services/stores/ports/ThreadStore.js';

export function ownerSystemThreadId(ownerUserId: string, systemKind: ThreadSystemKind): string {
  const ownerScope = createHash('sha256').update(`${systemKind}\0${ownerUserId}`).digest('hex').slice(0, 24);
  return `thread_${systemKind}_${ownerScope}`;
}

/** Ensure a fixed system thread after the caller admits its owner and kind. */
export async function ensureOwnerSystemThread(
  threads: Pick<IThreadStore, 'get' | 'ensureThread' | 'updateTitle' | 'restore' | 'updateSystemKind' | 'indexForUser'>,
  ownerUserId: string,
  systemKind: ThreadSystemKind,
  title: string,
): Promise<string> {
  const threadId = ownerSystemThreadId(ownerUserId, systemKind);
  const existing = await threads.get(threadId);
  if (!existing) {
    await threads.ensureThread(threadId, title);
  } else {
    if (!existing.title?.trim()) await threads.updateTitle(threadId, title);
    if (existing.deletedAt != null) await threads.restore(threadId);
  }
  if (existing?.systemKind !== systemKind) await threads.updateSystemKind(threadId, systemKind);
  await threads.indexForUser(threadId, ownerUserId);
  return threadId;
}
