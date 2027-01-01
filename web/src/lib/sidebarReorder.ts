import type { Topic } from "./api";
import type { SidebarViewPrefs } from "./sidebarPrefs.ts";
import { compareTopicsBySort } from "./topicFilter.ts";
import type { SidebarTopUnit } from "./topicTree.ts";

/**
 * Restores only `sortOrder` from a prior snapshot while preserving concurrent SSE updates
 * to title, status, unread counts, and other fields.
 */
export function restoreTopicSortOrders(
  topics: Topic[],
  prevSortOrderById: Map<string, number>,
): Topic[] {
  return [...topics]
    .map((t) =>
      prevSortOrderById.has(t.id) ? { ...t, sortOrder: prevSortOrderById.get(t.id)! } : t,
    )
    .sort((a, b) => compareTopicsBySort(a, b, "activity"));
}

export interface ReorderRollbackTracker {
  latestSeq: number;
  confirmedSeq: number;
  baseline: Map<string, number> | null;
}

export function createReorderRollbackTracker(): ReorderRollbackTracker {
  return { latestSeq: 0, confirmedSeq: 0, baseline: null };
}

export function beginReorderAttempt(
  tracker: ReorderRollbackTracker,
  currentTopics: Topic[],
): number {
  const seq = ++tracker.latestSeq;
  if (!tracker.baseline) {
    tracker.baseline = new Map(currentTopics.map((t) => [t.id, t.sortOrder ?? 0]));
  } else {
    for (const t of currentTopics) {
      if (!tracker.baseline.has(t.id)) {
        tracker.baseline.set(t.id, t.sortOrder ?? 0);
      }
    }
  }
  return seq;
}

export function settleReorderSuccess(
  tracker: ReorderRollbackTracker,
  seq: number,
  savedTopics: Topic[],
): boolean {
  if (seq <= tracker.confirmedSeq) {
    return false;
  }
  tracker.confirmedSeq = seq;
  if (seq === tracker.latestSeq) {
    tracker.baseline = null;
    return true;
  }
  if (tracker.baseline) {
    for (const t of savedTopics) {
      tracker.baseline.set(t.id, t.sortOrder ?? 0);
    }
  }
  return false;
}

export function settleReorderFailure(
  tracker: ReorderRollbackTracker,
  seq: number,
): Map<string, number> | null {
  if (seq !== tracker.latestSeq) {
    return null;
  }
  const rollback = tracker.baseline;
  tracker.baseline = null;
  return rollback;
}

export function canDragProjectGroups(
  view: Pick<SidebarViewPrefs, "groupBy">,
  opts: { filterActive: boolean; query: string; archivedOnly: boolean },
): boolean {
  if (opts.filterActive || opts.archivedOnly || opts.query.trim() !== "") return false;
  return view.groupBy === "project";
}

export const canDragCrossGroupInProject = canDragProjectGroups;

export function canDragUnitInZone(
  pinned: boolean,
  view: Pick<SidebarViewPrefs, "sortBy">,
  opts: { filterActive: boolean; query: string; archivedOnly: boolean },
): boolean {
  if (opts.filterActive || opts.archivedOnly || opts.query.trim() !== "") return false;
  if (view.sortBy === "manual") return true;
  return pinned;
}

/**
 * Flatten topic IDs from a reordered zone of SidebarTopUnits.
 * Pinned zones reorder `pinTopicIds`; unpinned zones reorder `allTopicIds`
 * (deduplicated so first-mounted branch anchors multi-tagged topics deterministically).
 */
export function collectReorderedTopicIdsForZone(
  reorderedUnits: SidebarTopUnit[],
  pinnedZone: boolean,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const unit of reorderedUnits) {
    const ids = pinnedZone ? unit.pinTopicIds : unit.allTopicIds;
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/**
 * Merge a reordered slice of visible project IDs into the persisted projectOrder array,
 * retaining any temporarily hidden/archived projects at their relative positions.
 */
export function mergeReorderedProjectOrder(
  prevOrder: string[],
  visibleReorderedIds: string[],
): string[] {
  const visibleSet = new Set(visibleReorderedIds);
  const out: string[] = [];
  let cursor = 0;
  for (const id of prevOrder) {
    if (visibleSet.has(id)) {
      if (cursor < visibleReorderedIds.length) {
        out.push(visibleReorderedIds[cursor++]);
      }
    } else {
      out.push(id);
    }
  }
  while (cursor < visibleReorderedIds.length) {
    out.push(visibleReorderedIds[cursor++]);
  }
  return out;
}
