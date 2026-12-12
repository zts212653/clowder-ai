import type { MemoryRecallStatsRequest, MemoryRecallStatsResult } from '@clowder-ai/plugin-memory-contract/recall';
import { visibleRecallThreads } from './memory-recall-query.js';

export type RecallStatsReader = (input: MemoryRecallStatsRequest['input']) => Promise<MemoryRecallStatsResult>;

/** Same recall_events ledger units, bounded by canonical owner visibility and both time boundaries. */
export async function readMemoryRecallStats(
  owner: string,
  store: Parameters<typeof visibleRecallThreads>[1],
  days: number,
  readStats: RecallStatsReader,
) {
  const threads = await visibleRecallThreads(owner, store);
  const to = Date.now();
  const from = to - days * 86400000;
  const threadIds = [...threads.keys()];
  return { days, from, to, rows: await readStats({ threadIds, from, to }) };
}
