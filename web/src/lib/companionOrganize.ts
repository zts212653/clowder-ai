import type { CompanionOrganizeRun } from "./api/systemTypes.ts";
import type { Locale } from "./api/topicsTypes.ts";
import { tr } from "./i18n.ts";
import type { TimelineItem } from "./messagePresentation.ts";

function itemStartMs(item: TimelineItem): number {
  return Date.parse((item.kind === "dm_group" ? item.messages[0] : item.message)?.createdAt ?? "");
}

/**
 * Slots organize runs (oldest first) between timeline items by time. The key is the index of
 * the item a batch follows; -1 means before the first one. While older messages are still on
 * the server, that first batch is withheld: part of it belongs further up.
 */
export function placeOrganizeRuns(
  items: readonly TimelineItem[],
  runs: readonly CompanionOrganizeRun[],
  hasOlder: boolean,
): Map<number, CompanionOrganizeRun[]> {
  const slots = new Map<number, CompanionOrganizeRun[]>();
  let next = 0;
  const takeUntil = (limitMs: number, slot: number) => {
    const start = next;
    while (next < runs.length && Date.parse(runs[next].at) < limitMs) next += 1;
    if (next > start) slots.set(slot, runs.slice(start, next));
  };
  items.forEach((item, i) => takeUntil(itemStartMs(item), i - 1));
  takeUntil(Infinity, items.length - 1);
  if (hasOlder) slots.delete(-1);
  return slots;
}

export interface OrganizeRunDetail {
  /** What was updated. `memoryId` is set when that memory still exists and can be opened. */
  names: { key: string; label: string; memoryId?: string }[];
  /** Other results, already worded. */
  extras: string[];
}

export function describeOrganizeRun(
  run: CompanionOrganizeRun,
  memoryTitles: ReadonlyMap<string, string>,
  agentNames: ReadonlyMap<string, string>,
  locale: Locale,
): OrganizeRunDetail {
  const names: OrganizeRunDetail["names"] = [];
  for (const id of run.memoryIds ?? []) {
    const title = memoryTitles.get(id);
    names.push(
      title
        ? { key: id, label: title, memoryId: id }
        : { key: id, label: tr("已删除的记忆", "a deleted memory", locale) },
    );
  }
  for (const id of run.profileIds ?? []) {
    const name = agentNames.get(id) ?? id;
    names.push({ key: `profile:${id}`, label: tr(`${name}的画像`, `${name}'s profile`, locale) });
  }
  const { loopsAdded = 0, loopsUpdated = 0, loopsClosed = 0, captures = 0 } = run;
  const s = (n: number) => (n === 1 ? "" : "s");
  const extras = [
    loopsAdded > 0 && tr(`新增 ${loopsAdded} 条挂念`, `added ${loopsAdded} follow-up${s(loopsAdded)}`, locale),
    loopsUpdated > 0 && tr(`更新 ${loopsUpdated} 条挂念`, `updated ${loopsUpdated} follow-up${s(loopsUpdated)}`, locale),
    loopsClosed > 0 && tr(`了结 ${loopsClosed} 条挂念`, `closed ${loopsClosed} follow-up${s(loopsClosed)}`, locale),
    captures > 0 && tr(`消化 ${captures} 条见闻`, `digested ${captures} clip${s(captures)}`, locale),
  ].filter((part) => part !== false);
  return { names, extras };
}
