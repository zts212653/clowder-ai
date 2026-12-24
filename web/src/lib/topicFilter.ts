import { isCompanionDailyTopic, type Topic } from "./api/topicsTypes.ts";

export type TopicStatusFilter =
  | ""
  | "working"
  | "unread"
  | "needs_reply"
  | "pinned"
  | "archived";

export const NO_PROJECT_FILTER = "__none__";

export interface TopicFilterState {
  status: TopicStatusFilter;
  projectIds: string[];
  agentIds: string[];
}

export const EMPTY_TOPIC_FILTER: TopicFilterState = {
  status: "",
  projectIds: [],
  agentIds: [],
};

export interface FilterProjectOption {
  id: string;
  name: string;
  count: number;
}

export function hasActiveTopicFilter(filter: TopicFilterState): boolean {
  return (
    filter.status !== "" ||
    filter.projectIds.length > 0 ||
    filter.agentIds.length > 0
  );
}

export function getTopicAgentIds(topic: Topic): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (id?: string) => {
    const trimmed = (id ?? "").trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(topic.participantAgentIds)) {
    for (const id of topic.participantAgentIds) add(id);
  }
  add(topic.leadAgentId);
  if (Array.isArray(topic.preferredAgentIds)) {
    for (const id of topic.preferredAgentIds) add(id);
  }
  return out;
}

export function matchesTopicQuery(topic: Topic, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (topic.groupName?.toLowerCase().includes(q) || topic.title.toLowerCase().includes(q)) return true;
  if ((topic.statusNote ?? "").toLowerCase().includes(q)) return true;
  if ((topic.needsReplyNote ?? "").toLowerCase().includes(q)) return true;
  return topic.projects.some((p) => p.name.toLowerCase().includes(q));
}

export function filterTopics(
  activeTopics: Topic[],
  archivedTopics: Topic[],
  query: string,
  filter: TopicFilterState,
  companionTopicId = "",
): { pool: Topic[]; items: Topic[] } {
  const scope = filter.status === "archived" ? archivedTopics : activeTopics;
  const pool = scope.filter((t) => !isCompanionDailyTopic(t, companionTopicId));
  const items = pool.filter((t) => {
    if (!matchesTopicQuery(t, query)) return false;

    if (filter.status === "working" && t.status !== "working") return false;
    if (filter.status === "unread" && (t.unreadCount ?? 0) <= 0) return false;
    if (
      filter.status === "needs_reply" &&
      t.status !== "needs_reply" &&
      t.status !== "error"
    ) {
      return false;
    }
    if (filter.status === "pinned" && !t.pinned) return false;

    if (filter.projectIds.length > 0) {
      const matchedProject = filter.projectIds.some((pid) =>
        pid === NO_PROJECT_FILTER
          ? t.projects.length === 0
          : t.projects.some((p) => p.id === pid),
      );
      if (!matchedProject) return false;
    }

    if (filter.agentIds.length > 0) {
      const topicAgents = getTopicAgentIds(t);
      const matchedAgent = filter.agentIds.some((aid) =>
        topicAgents.includes(aid),
      );
      if (!matchedAgent) return false;
    }

    return true;
  });

  return { pool, items };
}

export function collectFilterProjects(pool: Topic[]): {
  projects: FilterProjectOption[];
  unassignedCount: number;
} {
  const counts = new Map<string, FilterProjectOption>();
  let unassignedCount = 0;

  for (const t of pool) {
    if (t.projects.length === 0) {
      unassignedCount++;
      continue;
    }
    const seenInTopic = new Set<string>();
    for (const p of t.projects) {
      if (seenInTopic.has(p.id)) continue;
      seenInTopic.add(p.id);
      const existing = counts.get(p.id);
      if (existing) {
        existing.count++;
      } else {
        counts.set(p.id, { id: p.id, name: p.name, count: 1 });
      }
    }
  }

  const projects = Array.from(counts.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.name.localeCompare(b.name);
  });

  return { projects, unassignedCount };
}

export function computeTopicStatusCounts(
  activeTopics: Topic[],
  archivedTopics: Topic[],
  archivedCountOverride?: number,
) {
  let working = 0;
  let unread = 0;
  let needsReply = 0;
  let pinned = 0;

  for (const t of activeTopics) {
    if (t.status === "working") working++;
    if ((t.unreadCount ?? 0) > 0) unread++;
    if (t.status === "needs_reply" || t.status === "error") needsReply++;
    if (t.pinned) pinned++;
  }

  return {
    working,
    unread,
    needsReply,
    pinned,
    archived:
      typeof archivedCountOverride === "number"
        ? Math.max(0, archivedCountOverride)
        : archivedTopics.length,
  };
}

export interface ArchivedTopicsCacheState {
  archivedTopics: Topic[];
  archivedCount: number;
  archivedLoaded: boolean;
}

export function applyArchivedTopicUpdated(
  state: ArchivedTopicsCacheState,
  prevTopic: Topic | undefined,
  updated: Topic,
): ArchivedTopicsCacheState {
  if (updated.archived) {
    if (state.archivedLoaded) {
      const exists = state.archivedTopics.some((t) => t.id === updated.id);
      const archivedTopics = exists
        ? state.archivedTopics.map((t) => (t.id === updated.id ? updated : t))
        : [updated, ...state.archivedTopics];
      return {
        archivedTopics,
        archivedCount: archivedTopics.length,
        archivedLoaded: true,
      };
    }
    const wasArchived = Boolean(prevTopic?.archived);
    return {
      archivedTopics: state.archivedTopics,
      archivedCount: wasArchived ? state.archivedCount : state.archivedCount + 1,
      archivedLoaded: false,
    };
  }

  if (state.archivedLoaded) {
    const archivedTopics = state.archivedTopics.filter((t) => t.id !== updated.id);
    return {
      archivedTopics,
      archivedCount: archivedTopics.length,
      archivedLoaded: true,
    };
  }
  const wasArchived = Boolean(prevTopic?.archived);
  return {
    archivedTopics: state.archivedTopics,
    archivedCount: wasArchived ? Math.max(0, state.archivedCount - 1) : state.archivedCount,
    archivedLoaded: false,
  };
}

export function applyArchivedTopicDeleted(
  state: ArchivedTopicsCacheState,
  prevTopic: Topic | undefined,
  topicId: string,
): ArchivedTopicsCacheState {
  if (state.archivedLoaded) {
    const archivedTopics = state.archivedTopics.filter((t) => t.id !== topicId);
    return {
      archivedTopics,
      archivedCount: archivedTopics.length,
      archivedLoaded: true,
    };
  }
  const wasArchived = Boolean(prevTopic?.archived);
  return {
    archivedTopics: state.archivedTopics,
    archivedCount: wasArchived ? Math.max(0, state.archivedCount - 1) : state.archivedCount,
    archivedLoaded: false,
  };
}

/**
 * Canonical activity timestamp string for sorting unpinned topics:
 * prefers real public interaction time (`lastActivityAt`), falling back to `updatedAt`.
 */
export function getTopicActivityTimestamp(t: Topic): string {
  return t.lastActivityAt || t.updatedAt || t.createdAt || "";
}

/**
 * Descending comparator for ISO-8601 / RFC3339Nano activity timestamps.
 * Uses epoch milliseconds first and falls back to string comparison for sub-millisecond ties.
 */
export function compareActivityTimestampsDesc(aRaw: string, bRaw: string): number {
  const at = Date.parse(aRaw) || 0;
  const bt = Date.parse(bRaw) || 0;
  if (bt !== at) return bt - at;
  if (bRaw === aRaw) return 0;
  return bRaw > aRaw ? 1 : -1;
}

export type TopicSortBy = "activity" | "created" | "manual";

/**
 * Deterministic topic comparator parameterized by sidebar sort mode:
 * - Pinned topics always stay anchored above unpinned topics in `sortOrder ASC`.
 * - In `manual` mode, unpinned topics also obey `sortOrder ASC` (new/unpinned topics with 0 land first).
 * - In `created` mode, unpinned topics sort by `createdAt DESC`.
 * - In `activity` mode (default), unpinned topics float by `lastActivityAt DESC`.
 */
export function compareTopicsBySort(a: Topic, b: Topic, sortBy: TopicSortBy = "activity"): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned || sortBy === "manual") {
    const ao = a.sortOrder ?? 0;
    const bo = b.sortOrder ?? 0;
    if (ao !== bo) return ao - bo;
  }
  if (!a.pinned && sortBy === "created") {
    const createdCmp = compareActivityTimestampsDesc(a.createdAt || "", b.createdAt || "");
    if (createdCmp !== 0) return createdCmp;
  }
  const actCmp = compareActivityTimestampsDesc(
    getTopicActivityTimestamp(a),
    getTopicActivityTimestamp(b),
  );
  if (actCmp !== 0) return actCmp;
  return a.id.localeCompare(b.id);
}

/**
 * Deterministic topic comparator matching backend SQL:
 * pinned DESC, (pinned ? sort_order : 0) ASC, COALESCE(last_activity_at, updated_at) DESC, id ASC.
 */
export function compareTopics(a: Topic, b: Topic): number {
  return compareTopicsBySort(a, b, "activity");
}

/**
 * Move a pinned item in `items` from `fromIndex` to gap `dropSlot` (0..pinnedCount).
 * Unpinned items automatically float by recent interaction and cannot be manually dragged.
 * Returns null on no-op or when dragging an unpinned item.
 */
export function moveTopicInMainList(
  mainList: Topic[],
  fromIndex: number,
  dropSlot: number,
): Topic[] | null {
  if (fromIndex < 0 || fromIndex >= mainList.length) return null;
  const dragged = mainList[fromIndex];
  if (!dragged.pinned) return null;
  let groupEnd = mainList.length - 1;
  while (groupEnd >= 0 && !mainList[groupEnd].pinned) groupEnd--;
  if (groupEnd <= 0) return null;
  const clampedSlot = Math.max(0, Math.min(groupEnd + 1, dropSlot));
  if (clampedSlot === fromIndex || clampedSlot === fromIndex + 1) return null;

  const next = [...mainList];
  const [moved] = next.splice(fromIndex, 1);
  const insertAt = clampedSlot > fromIndex ? clampedSlot - 1 : clampedSlot;
  next.splice(insertAt, 0, moved);
  return next;
}

/**
 * Reorder any homogeneous list of draggable pinned units from `fromIndex` to gap `dropSlot`.
 * Returns null on no-op.
 */
export function movePinnedUnit<T>(
  pinnedUnits: T[],
  fromIndex: number,
  dropSlot: number,
): T[] | null {
  if (fromIndex < 0 || fromIndex >= pinnedUnits.length || pinnedUnits.length <= 1) {
    return null;
  }
  const clampedSlot = Math.max(0, Math.min(pinnedUnits.length, dropSlot));
  if (clampedSlot === fromIndex || clampedSlot === fromIndex + 1) return null;
  const next = [...pinnedUnits];
  const [moved] = next.splice(fromIndex, 1);
  const insertAt = clampedSlot > fromIndex ? clampedSlot - 1 : clampedSlot;
  next.splice(insertAt, 0, moved);
  return next;
}

/**
 * Merge a reordered `mainList` order back into the full active topic ID list,
 * keeping urgent ("待我回复") topics in their relative slots.
 */
export function applyMainTopicOrder(
  allTopics: Topic[],
  reorderedMainIds: string[],
): string[] {
  const mainSet = new Set(reorderedMainIds);
  let cursor = 0;
  return allTopics.map((t) => {
    if (!mainSet.has(t.id)) return t.id;
    const nextId = reorderedMainIds[cursor];
    cursor++;
    return nextId ?? t.id;
  });
}

/**
 * Merge a reordered subset of topic IDs into the full active list ordered by manual sortOrder first,
 * so reordering inside one project group or one pin zone never clobbers manual order elsewhere.
 */
export function applyManualTopicOrder(
  allTopics: Topic[],
  reorderedSubsetIds: string[],
): string[] {
  const manualBase = [...allTopics].sort((a, b) => compareTopicsBySort(a, b, "manual"));
  return applyMainTopicOrder(manualBase, reorderedSubsetIds);
}

export function upsertActiveTopic(list: Topic[], updated: Topic): Topic[] {
  const exists = list.some((t) => t.id === updated.id);
  const next = exists
    ? list.map((t) => (t.id === updated.id ? updated : t))
    : [updated, ...list];
  return next.sort(compareTopics);
}
