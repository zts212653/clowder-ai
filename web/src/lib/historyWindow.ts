export const HISTORY_WINDOW_INITIAL = 16;
export const HISTORY_WINDOW_STEP = 40;
export const HISTORY_WINDOW_CONTEXT = 10;
export const DESKTOP_MESSAGES_PAGE_LIMIT = 60;

export type SeqLoadResult = "found" | "capped" | "error" | "missing" | "stale";

export interface SeqMessageLike {
  id: string;
  seq: number;
  status?: string;
}

export interface ReconcilePagedSnapshotOptions<T extends SeqMessageLike> {
  rawSnapshot?: readonly T[];
  latestOldestSeq?: number;
  preserveOlder?: boolean;
}

export function minPositiveSeq(items: readonly SeqMessageLike[]): number {
  let min = 0;
  for (const m of items) {
    if (m.seq > 0 && (min === 0 || m.seq < min)) min = m.seq;
  }
  return min;
}

export function mergePrependedMessages<T extends SeqMessageLike>(
  older: readonly T[],
  current: readonly T[],
): T[] {
  if (older.length === 0) return current as T[];
  if (current.length === 0) return [...older];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of older) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  for (const m of current) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

export function reconcilePagedSnapshot<T extends SeqMessageLike>(
  prevItems: readonly T[],
  prevHasMore: boolean,
  latestItems: readonly T[],
  latestHasMore: boolean,
  opts?: ReconcilePagedSnapshotOptions<T>,
): { items: T[]; hasMore: boolean; oldestSeq: number; keptOlder: boolean } {
  if (latestItems.length === 0) {
    return { items: [], hasMore: false, oldestSeq: 0, keptOlder: false };
  }
  const rawWindow = opts?.rawSnapshot ?? latestItems;
  const rawOldestSeq =
    opts?.latestOldestSeq && opts.latestOldestSeq > 0
      ? opts.latestOldestSeq
      : minPositiveSeq(rawWindow);
  const fallbackOldest = rawOldestSeq || minPositiveSeq(latestItems);
  const replaceResult = {
    items: latestItems as T[],
    hasMore: latestHasMore,
    oldestSeq: fallbackOldest,
    keptOlder: false,
  };
  if (
    opts?.preserveOlder === false ||
    !latestHasMore ||
    rawWindow.length === 0 ||
    rawOldestSeq <= 1 ||
    prevItems.length === 0
  ) {
    return replaceResult;
  }

  // Require an exact (id, seq) anchor match between baseline and raw server tail page
  // so page gaps or mid-sync SSE arrivals cannot fabricate false continuity.
  const rawAnchors = new Map<string, number>();
  for (const m of rawWindow) {
    if (m.seq > 0) rawAnchors.set(m.id, m.seq);
  }
  if (!prevItems.some((m) => m.seq > 0 && rawAnchors.get(m.id) === m.seq)) {
    return replaceResult;
  }

  const latestIds = new Set(latestItems.map((m) => m.id));
  const retainedOlder = prevItems.filter(
    (m) => m.seq > 0 && m.seq < rawOldestSeq && !latestIds.has(m.id),
  );
  if (retainedOlder.length === 0 || retainedOlder.some((m) => m.status === "streaming")) {
    return replaceResult;
  }
  const sortedOlder = [...retainedOlder].sort((a, b) => a.seq - b.seq);
  const merged = [...sortedOlder, ...latestItems];
  return {
    items: merged,
    hasMore: prevHasMore,
    oldestSeq: minPositiveSeq(merged) || fallbackOldest,
    keptOlder: true,
  };
}

export interface WindowableItem {
  kind: "message" | "dm_group";
  id?: string;
  message?: { id: string; seq?: number };
  messages?: readonly { id: string; seq?: number }[];
}

export interface TimelineWindowAnchor {
  topicId: string;
  /** ID of the oldest currently visible timeline item; null means initial tail window. */
  startId: string | null;
  /** Fallback sequence boundary if startId is removed from the timeline. */
  startSeq?: number;
  /** Number of newly prepended older items to reveal once a server page arrives before startId. */
  revealOlderStep?: number;
}

export function getTimelineItemId(item: WindowableItem | undefined): string | null {
  if (!item) return null;
  return item.kind === "message" ? (item.message?.id ?? null) : (item.id ?? null);
}

export function getTimelineItemSeq(item: WindowableItem | undefined): number | undefined {
  if (!item) return undefined;
  return item.kind === "message" ? item.message?.seq : item.messages?.[0]?.seq;
}

export function createInitialWindowAnchor(topicId: string): TimelineWindowAnchor {
  return { topicId, startId: null };
}

export function makeWindowAnchorAtIndex(
  topicId: string,
  items: readonly WindowableItem[],
  startIndex: number,
  revealOlderStep?: number,
): TimelineWindowAnchor {
  const clamped = Math.max(0, Math.min(startIndex, items.length - 1));
  const item = items[clamped];
  return {
    topicId,
    startId: getTimelineItemId(item),
    startSeq: getTimelineItemSeq(item),
    ...(revealOlderStep ? { revealOlderStep } : {}),
  };
}

export function findTimelineItemIndex(
  items: readonly WindowableItem[],
  targetId: string,
): number {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === "message") {
      if (item.message?.id === targetId) return i;
    } else if (
      item.id === targetId ||
      Boolean(item.messages?.some((dm) => dm.id === targetId))
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Resolves the first visible index from a top-boundary anchor so tail appends and
 * background front prepends never shift or evict currently mounted top rows.
 */
export function resolveWindowStartIndex(
  anchor: TimelineWindowAnchor,
  topicId: string,
  items: readonly WindowableItem[],
): number {
  if (items.length === 0) return 0;
  const defaultStart = Math.max(0, items.length - HISTORY_WINDOW_INITIAL);
  if (anchor.topicId !== topicId || anchor.startId === null) return defaultStart;

  let idx = findTimelineItemIndex(items, anchor.startId);
  if (idx < 0 && anchor.startSeq !== undefined) {
    idx = items.findIndex((item) => {
      const seq = getTimelineItemSeq(item);
      return seq !== undefined && seq >= anchor.startSeq!;
    });
  }
  if (idx < 0) return defaultStart;
  if (anchor.revealOlderStep && idx > 0) {
    return Math.max(0, idx - anchor.revealOlderStep);
  }
  return idx;
}

export function expandStartIndexForTarget(
  currentStartIndex: number,
  targetIndex: number,
): number | null {
  if (targetIndex < 0 || targetIndex >= currentStartIndex) return null;
  return Math.max(0, targetIndex - HISTORY_WINDOW_CONTEXT);
}

export function focusWindowStartIndex(
  items: readonly WindowableItem[],
  currentStartIndex: number,
  id: string,
  redirects: ReadonlyMap<string, string>,
): { target: string; nextStartIndex: number | null } {
  const target = redirects.get(id) ?? id;
  const index = findTimelineItemIndex(items, target);
  return {
    target,
    nextStartIndex: expandStartIndexForTarget(currentStartIndex, index),
  };
}
