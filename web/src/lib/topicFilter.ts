import { isCompanionDailyTopic, type Topic } from "./api/topicsTypes.ts";
import { isSocialChatTopic } from "./friendPrivacy.ts";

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

export function isHiddenSubtopic(t: Topic, pending?: ReadonlyMap<string, number>): boolean {
  return Boolean(t.isSubtopic && !t.pinned && !pending?.has(t.id));
}

export function isAttentionTopic(t: Topic, pending?: ReadonlyMap<string, number>): boolean {
  return (
    !t.archived &&
    !t.muted &&
    !isSocialChatTopic(t) &&
    !isHiddenSubtopic(t, pending) &&
    (t.status === "needs_reply" || t.status === "error")
  );
}

export function pickDefaultWorkspaceTopicId(
  topics: readonly Topic[],
  excludeId?: string,
): string | null {
  return (
    topics.find(
      (t) =>
        t.id !== excludeId &&
        !t.archived &&
        !isHiddenSubtopic(t) &&
        !isSocialChatTopic(t),
    )?.id ?? null
  );
}

export function selectionAfterDelete(
  topics: Topic[],
  id: string,
  preferSocial = false,
): string | null {
  const deleted = topics.find((t) => t.id === id);
  if (preferSocial || (deleted && isSocialChatTopic(deleted))) {
    return topics.find((t) => t.id !== id && !t.archived && isSocialChatTopic(t))?.id ?? null;
  }
  if (deleted && isHiddenSubtopic(deleted) && deleted.sourceTopicId) return deleted.sourceTopicId;
  return pickDefaultWorkspaceTopicId(topics, id);
}

export function filterTopics(
  activeTopics: Topic[],
  archivedTopics: Topic[],
  query: string,
  filter: TopicFilterState,
  companionTopicId = "",
  pending?: ReadonlyMap<string, number>,
  showHiddenSubtopics = false,
): { pool: Topic[]; items: Topic[] } {
  const scope = filter.status === "archived" ? archivedTopics : activeTopics;
  const showAll = filter.status === "archived" || !!query.trim() || showHiddenSubtopics;
  const pool = scope.filter((t) => !isCompanionDailyTopic(t, companionTopicId) && (showAll || !isHiddenSubtopic(t, pending)));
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
  pending?: ReadonlyMap<string, number>,
  showHiddenSubtopics = false,
) {
  let working = 0;
  let unread = 0;
  let needsReply = 0;
  let pinned = 0;

  for (const t of activeTopics) {
    if (!showHiddenSubtopics && isHiddenSubtopic(t, pending)) continue;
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

const FRACTIONAL_SECONDS_RE = /\.(\d+)(?=(?:Z|[+-]\d{2}:\d{2})$)/i;

function extractNanoseconds(raw: string): number {
  const m = FRACTIONAL_SECONDS_RE.exec(raw);
  if (!m) return 0;
  return Number(m[1].slice(0, 9).padEnd(9, "0")) || 0;
}

/**
 * Ascending comparator for ISO-8601 / RFC3339Nano timestamps.
 * Compares epoch milliseconds first, then zero-padded 9-digit fractional nanoseconds
 * so variable fractional widths (whole seconds, short fractions, 9-digit nanos) compare accurately.
 */
export function compareActivityTimestampsAsc(aRaw: string, bRaw: string): number {
  const at = Date.parse(aRaw) || 0;
  const bt = Date.parse(bRaw) || 0;
  if (at !== bt) return at - bt;
  const an = extractNanoseconds(aRaw);
  const bn = extractNanoseconds(bRaw);
  if (an !== bn) return an - bn;
  return 0;
}

/**
 * Descending comparator for ISO-8601 / RFC3339Nano activity timestamps.
 */
export function compareActivityTimestampsDesc(aRaw: string, bRaw: string): number {
  return compareActivityTimestampsAsc(bRaw, aRaw);
}

/**
 * Returns true when `incoming` is strictly older than `existing`.
 * When both snapshots carry a monotonic backend `rev`, staleness is a single
 * integer comparison independent of `updatedAt` (covering content, status,
 * quiet read/unread/attention clears, and reorder mutations uniformly).
 * Falls back to `updatedAt` for legacy remote servers that omit `rev`.
 */
export function isTopicSnapshotStale(
  existing: Topic | undefined,
  incoming: Topic,
): boolean {
  if (!existing) return false;
  const prevRev = existing.rev ?? 0;
  const nextRev = incoming.rev ?? 0;
  if (prevRev > 0 && nextRev > 0) return nextRev < prevRev;
  return compareActivityTimestampsAsc(incoming.updatedAt || "", existing.updatedAt || "") < 0;
}

/**
 * Returns `existing` when `incoming` is strictly older, otherwise `incoming`.
 */
export function mergeTopicSnapshot(existing: Topic | undefined, incoming: Topic): Topic {
  return isTopicSnapshotStale(existing, incoming) ? existing! : incoming;
}

/**
 * Merges a read/unread HTTP response into an existing topic snapshot.
 * When both snapshots carry `rev`, delegates directly to monotonic rev ordering;
 * otherwise falls back to legacy equal-`updatedAt` read/attention field merge.
 */
export function mergeTopicReadSnapshot(existing: Topic, incoming: Topic): Topic {
  if ((existing.rev ?? 0) > 0 && (incoming.rev ?? 0) > 0) {
    return incoming.rev! < existing.rev! ? existing : incoming;
  }
  const cmp = compareActivityTimestampsAsc(incoming.updatedAt || "", existing.updatedAt || "");
  if (cmp < 0) return existing;
  if (cmp > 0) return incoming;
  return {
    ...existing,
    lastReadSeq: incoming.lastReadSeq,
    unreadCount: incoming.unreadCount,
    status: incoming.status,
    statusNote: incoming.statusNote,
    needsReplyNote: incoming.needsReplyNote,
    attentionMessageId: incoming.attentionMessageId,
    attentionAgentId: incoming.attentionAgentId,
    attentionAt: incoming.attentionAt,
  };
}

export function mergeTopicListByRead(list: Topic[], incoming: Topic | Topic[]): Topic[] {
  const items = Array.isArray(incoming) ? incoming : [incoming];
  if (items.length === 0) return list;
  const byId = new Map(items.map((t) => [t.id, t]));
  return list.map((item) => {
    const patch = byId.get(item.id);
    return patch ? mergeTopicReadSnapshot(item, patch) : item;
  });
}

/**
 * Merges a full topics list refresh with existing topics in O(N) using an ID Map,
 * preventing strictly older snapshots from overwriting newer local status/fields.
 */
export function mergeTopicsSnapshotList(existingList: Topic[], incomingList: Topic[]): Topic[] {
  if (existingList.length === 0) return incomingList;
  const existingById = new Map(existingList.map((t) => [t.id, t]));
  return incomingList.map((incoming) => mergeTopicSnapshot(existingById.get(incoming.id), incoming));
}

/**
 * Merges a reorder response by applying only `sortOrder` from incoming topics in O(N),
 * preserving existing status, timestamps, and metadata against stale reorder responses.
 */
export function mergeTopicsReorder(existingList: Topic[], reordered: Topic[]): Topic[] {
  if (reordered.length === 0) return existingList;
  const orderById = new Map(reordered.map((t, idx) => [t.id, t.sortOrder ?? idx + 1]));
  return existingList
    .map((item) => {
      const nextOrder = orderById.get(item.id);
      return nextOrder === undefined ? item : { ...item, sortOrder: nextOrder };
    })
    .sort(compareTopics);
}

/**
 * Updates only `sortOrder` in a known-topics cache map without overwriting newer status or metadata.
 */
export function syncKnownTopicsSortOrder(known: Map<string, Topic>, reordered: Topic[]): void {
  for (let idx = 0; idx < reordered.length; idx++) {
    const incoming = reordered[idx];
    const existing = known.get(incoming.id);
    if (!existing) continue;
    const nextOrder = incoming.sortOrder ?? idx + 1;
    if (existing.sortOrder !== nextOrder) {
      known.set(incoming.id, { ...existing, sortOrder: nextOrder });
    }
  }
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
  const existing = list.find((t) => t.id === updated.id);
  if (existing && isTopicSnapshotStale(existing, updated)) return list;
  const next = existing
    ? list.map((t) => (t.id === updated.id ? updated : t))
    : [updated, ...list];
  return next.sort(compareTopics);
}

/**
 * Reconciles a full list refresh (`active` or `archived`) against the `known` cache.
 * - Captures `before` at request start and compares against `current` on arrival.
 * - In-flight deletions (`before.has(id) && !current.has(id)`) are never re-inserted.
 * - Incoming entries merge via `mergeTopicSnapshot(current.get(id), incoming)`.
 * - Entries belonging to the opposite partition stay in `known` untouched.
 * - Same-partition entries missing from `incoming` are pruned only when unchanged since `before`.
 */
export function reconcileTopicList(
  before: ReadonlyMap<string, Topic>,
  current: ReadonlyMap<string, Topic>,
  incoming: readonly Topic[],
  scope: "active" | "archived",
): { known: Map<string, Topic>; items: Topic[] } {
  const wantArchived = scope === "archived";
  const incomingIds = new Set<string>();
  const known = new Map<string, Topic>(current);
  const items: Topic[] = [];

  for (const raw of incoming) {
    incomingIds.add(raw.id);
    if (before.has(raw.id) && !current.has(raw.id)) continue;
    const merged = mergeTopicSnapshot(current.get(raw.id), raw);
    known.set(raw.id, merged);
    if (Boolean(merged.archived) === wantArchived) items.push(merged);
  }

  for (const [id, existing] of current) {
    if (incomingIds.has(id)) continue;
    if (Boolean(existing.archived) !== wantArchived) continue;
    if (before.has(id) && current.get(id) === before.get(id)) {
      known.delete(id);
    } else {
      items.push(existing);
    }
  }

  return { known, items };
}

/**
 * Checks `incoming` against both `existing` (known cache) and matching `external` snapshot.
 * Returns `null` when strictly older than either baseline, otherwise returns `incoming`.
 */
export function resolveTopicUpdate(
  existing: Topic | undefined,
  incoming: Topic,
  external: Topic | null,
): Topic | null {
  if (isTopicSnapshotStale(existing, incoming)) return null;
  if (external && external.id === incoming.id && isTopicSnapshotStale(external, incoming)) return null;
  return incoming;
}

function removeTopicByIdPreservingRef(prev: Topic[], id: string): Topic[] {
  return prev.some((t) => t.id === id) ? prev.filter((t) => t.id !== id) : prev;
}

/**
 * Removes ping-note entries for topic IDs pruned from `known`.
 * When `activeMerged` is provided (active list refresh), also syncs active topics' `needsReplyNote`.
 */
export function syncPingNotesAfterRefresh(
  known: ReadonlyMap<string, Topic>,
  lastPingNoteByTopic: Map<string, string>,
  activeMerged?: readonly Topic[],
): void {
  for (const id of lastPingNoteByTopic.keys()) {
    if (!known.has(id)) lastPingNoteByTopic.delete(id);
  }
  if (!activeMerged) return;
  for (const t of activeMerged) {
    if (t.needsReplyNote) lastPingNoteByTopic.set(t.id, t.needsReplyNote.trim());
    else lastPingNoteByTopic.delete(t.id);
  }
}

/**
 * Syncs a read/unread HTTP response into the `known` cache map using `mergeTopicReadSnapshot`,
 * preserving equal-timestamp quiet attention clears without firing notifications.
 */
export function syncKnownTopicRead(
  known: Map<string, Topic>,
  incoming: Topic | Topic[],
  lastPingNoteByTopic?: Map<string, string>,
): void {
  const items = Array.isArray(incoming) ? incoming : [incoming];
  for (const item of items) {
    const existing = known.get(item.id);
    if (!existing) continue;
    const merged = mergeTopicReadSnapshot(existing, item);
    known.set(item.id, merged);
    if (lastPingNoteByTopic && !(merged.needsReplyNote ?? "").trim()) {
      lastPingNoteByTopic.delete(item.id);
    }
  }
}

export interface TopicCacheMutableState {
  knownTopicsRef: { current: Map<string, Topic> };
  lastPingNoteByTopicRef: { current: Map<string, string> };
  suppressedStopUntilRef: { current: Map<string, number> };
  externalTopicRef: { current: Topic | null };
  archivedTopicsLoadedRef: { current: boolean };
  setTopics: (updater: (prev: Topic[]) => Topic[]) => void;
  setExternalTopic: (updater: (prev: Topic | null) => Topic | null) => void;
  syncArchivedTopicUpdated: (prevTopic: Topic | undefined, updated: Topic) => void;
  syncArchivedTopicDeleted: (prevTopic: Topic | undefined, topicId: string) => void;
}

/**
 * Pure cache mutation for applying a live topic update across known cache, archived summary,
 * active list, and external topic view. Shared by production `useWorkspaceData` and tests.
 */
export function applyKnownTopicUpdate(
  state: Pick<
    TopicCacheMutableState,
    | "knownTopicsRef"
    | "lastPingNoteByTopicRef"
    | "externalTopicRef"
    | "setTopics"
    | "setExternalTopic"
    | "syncArchivedTopicUpdated"
  >,
  updated: Topic,
): Topic | null {
  const prevTopic = state.knownTopicsRef.current.get(updated.id);
  const resolved = resolveTopicUpdate(prevTopic, updated, state.externalTopicRef.current);
  if (!resolved) return null;
  state.knownTopicsRef.current.set(resolved.id, resolved);
  if (!(resolved.needsReplyNote ?? "").trim()) state.lastPingNoteByTopicRef.current.delete(resolved.id);
  state.syncArchivedTopicUpdated(prevTopic, resolved);
  if (resolved.archived) {
    state.setTopics((prev) => removeTopicByIdPreservingRef(prev, resolved.id));
    state.setExternalTopic((prev) => (prev?.id === resolved.id ? mergeTopicSnapshot(prev, resolved) : prev));
  } else {
    state.setTopics((prev) => upsertActiveTopic(prev, resolved));
    state.setExternalTopic((prev) =>
      prev?.id === resolved.id && !isTopicSnapshotStale(prev, resolved) ? null : prev,
    );
  }
  return resolved;
}

/**
 * Applies a fetched topic snapshot when directly opening an archived/external topic.
 * Always initializes or switches `externalTopic` using the freshest known snapshot when archived
 * without triggering spurious `topics` array changes or double-counting archivedCount.
 */
export function applyFetchedExternalTopic(
  state: Pick<
    TopicCacheMutableState,
    | "knownTopicsRef"
    | "lastPingNoteByTopicRef"
    | "externalTopicRef"
    | "archivedTopicsLoadedRef"
    | "setTopics"
    | "setExternalTopic"
    | "syncArchivedTopicUpdated"
  >,
  fetched: Topic,
): Topic | null {
  const existing = state.knownTopicsRef.current.get(fetched.id);
  const currentExt =
    state.externalTopicRef.current?.id === fetched.id ? state.externalTopicRef.current : null;
  const baseline = currentExt ? mergeTopicSnapshot(existing, currentExt) : existing;
  const effective = mergeTopicSnapshot(baseline, fetched);

  if (effective.archived) {
    state.knownTopicsRef.current.set(effective.id, effective);
    if (!(effective.needsReplyNote ?? "").trim()) {
      state.lastPingNoteByTopicRef.current.delete(effective.id);
    }
    if (existing !== undefined || state.archivedTopicsLoadedRef.current) {
      state.syncArchivedTopicUpdated(existing, effective);
    }
    state.setTopics((prev) => removeTopicByIdPreservingRef(prev, effective.id));
    state.setExternalTopic((prev) =>
      prev?.id === effective.id ? mergeTopicSnapshot(prev, effective) : effective,
    );
    return effective;
  }

  return applyKnownTopicUpdate(state, effective);
}

/**
 * Idempotent hard-delete cleanup shared across HTTP delete, global SSE, topic SSE, and tests.
 * Captures `prevTopic` before deletion so duplicate deletes never double-decrement archivedCount.
 */
export function removeKnownTopicFromCache(
  state: Pick<
    TopicCacheMutableState,
    | "knownTopicsRef"
    | "lastPingNoteByTopicRef"
    | "suppressedStopUntilRef"
    | "setTopics"
    | "setExternalTopic"
    | "syncArchivedTopicDeleted"
  >,
  topicId: string,
): Topic | undefined {
  const prevTopic = state.knownTopicsRef.current.get(topicId);
  state.knownTopicsRef.current.delete(topicId);
  state.lastPingNoteByTopicRef.current.delete(topicId);
  state.suppressedStopUntilRef.current.delete(topicId);
  state.syncArchivedTopicDeleted(prevTopic, topicId);
  state.setTopics((prev) => removeTopicByIdPreservingRef(prev, topicId));
  state.setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
  return prevTopic;
}
