import type { TurnExecutionRecord } from '@cat-cafe/shared';
import type { IMessageStore } from '../../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore, Thread } from '../../../cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import { wokenByWatcher } from '../panel/watcher-panel-facts.js';
import { WATCHER_SHADOW_WINDOW_MS } from './watcher-shadow-policy.js';
import type { ShadowQualification } from './watcher-shadow-study.js';

export interface ShadowSourceOwners {
  threads: Pick<IThreadStore, 'get' | 'list'>;
  executions: Pick<ITurnExecutionStore, 'settledHead' | 'listSettled'>;
  messages: IMessageStore;
}

function qualification(thread: Thread, count: number, commands: readonly string[]): ShadowQualification {
  const command = commands.includes(thread.id) || /指挥|统筹|主控|总控/u.test(thread.title ?? '');
  return {
    threadId: thread.id,
    preWorkRounds: count,
    preWorkRoundsAtLeast: count >= 6,
    stratum: count <= 5 ? 'short' : command ? 'command_long' : 'other_long',
    classification: commands.includes(thread.id)
      ? 'owner_command_list'
      : command
        ? 'title_command_words'
        : 'ordinary_title',
  };
}

/** Freeze the count before drawing. Watcher-caused replies are never work-round exposure. */
export async function qualifyShadowThreads(
  owners: ShadowSourceOwners,
  userId: string,
  now: number,
  commands: readonly string[],
  threadId?: string,
): Promise<ShadowQualification[]> {
  const threads = (threadId ? [await owners.threads.get(threadId)] : await owners.threads.list(userId)).filter(
    (thread): thread is Thread =>
      Boolean(
        thread &&
          thread.createdBy === userId &&
          !thread.deletedAt &&
          (threadId || thread.lastActiveAt >= now - WATCHER_SHADOW_WINDOW_MS),
      ),
  );
  const counts = new Map(threads.map((thread) => [thread.id, 0]));
  if (threads.length === 0) return [];
  const invocationIds = new Map(threads.map((thread) => [thread.id, [] as string[]]));
  const head = await owners.executions.settledHead(userId, threadId);
  let cursor = 0;
  for (;;) {
    const page = await owners.executions.listSettled({
      userId,
      ...(threadId ? { threadId } : {}),
      afterSequence: cursor,
      limit: 200,
    });
    for (const row of page.records) {
      const at = row.responseSettlement?.settledAt;
      if (
        row.settledSequence! > head ||
        !counts.has(row.threadId) ||
        counts.get(row.threadId)! >= 6 ||
        row.executionKind !== 'ordinary' ||
        at === undefined ||
        at > now ||
        at < now - WATCHER_SHADOW_WINDOW_MS ||
        (row.status === 'canceled' && row.terminalReason === 'user_cancel') ||
        (await wokenByWatcher(owners.messages, row))
      )
        continue;
      counts.set(row.threadId, counts.get(row.threadId)! + 1);
      invocationIds.get(row.threadId)!.push(row.invocationId);
    }
    if (!page.hasMore || page.nextCursor >= head) break;
    if (page.nextCursor <= cursor) throw new Error('Shadow qualification cursor did not advance');
    cursor = page.nextCursor;
  }
  return threads.map((thread) => ({
    ...qualification(thread, counts.get(thread.id)!, commands),
    preWorkInvocationIds: invocationIds.get(thread.id),
    preWorkWindow: { since: now - WATCHER_SHADOW_WINDOW_MS, until: now, throughSequence: head },
  }));
}

export { freezeShadowOriginals, shadowIntentMaterial } from './watcher-shadow-originals.js';
