import { tr } from "./i18n.ts";
import { toast } from "./toast.ts";

export const HISTORY_WINDOW_INITIAL = 16;
export const HISTORY_WINDOW_STEP = 40;
export const HISTORY_WINDOW_CONTEXT = 10;
export const HISTORY_WINDOW_AFTER_CONTEXT = 30;
export const HISTORY_WINDOW_MAX_JUMP_SPAN = 120;
export const HISTORY_WINDOW_TRIM_LIMIT = 240;
export const DESKTOP_MESSAGES_PAGE_LIMIT = 60;
const SEQ_JUMP_CONTEXT = 20;
const SEQ_JUMP_PAGE_LIMIT = 200;
const SEQ_JUMP_MAX_PAGES = 10;
const CHAT_JUMP_TOAST_ID = "chat-jump-seq";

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

export function maxPositiveSeq(items: readonly SeqMessageLike[]): number {
  let max = 0;
  for (const m of items) {
    if (m.seq > max) max = m.seq;
  }
  return max;
}

export async function fetchMessagesToSeq<T extends SeqMessageLike>(opts: {
  targetSeq: number;
  oldestSeq: number;
  hasMore: boolean;
  fetchPage: (params: { afterSeq: number; beforeSeq: number; limit: number }) => Promise<{ messages: T[]; hasMore?: boolean }>;
  isStale: () => boolean;
}): Promise<{ status: SeqLoadResult; messages: T[]; hasMore: boolean; oldestSeq: number }> {
  const { targetSeq, oldestSeq, hasMore, fetchPage, isStale } = opts;
  if (!hasMore || oldestSeq <= targetSeq) return { status: "missing", messages: [], hasMore, oldestSeq };
  const afterSeq = Math.max(0, targetSeq - SEQ_JUMP_CONTEXT);
  let beforeSeq = oldestSeq;
  const pages: T[][] = [];
  let more = true;
  try {
    while (pages.length < SEQ_JUMP_MAX_PAGES && more && beforeSeq > targetSeq) {
      const res = await fetchPage({ afterSeq, beforeSeq, limit: SEQ_JUMP_PAGE_LIMIT });
      if (isStale()) return { status: "stale", messages: [], hasMore, oldestSeq };
      more = Boolean(res.hasMore);
      const firstSeq = minPositiveSeq(res.messages);
      if (!res.messages.length || firstSeq <= 0 || firstSeq >= beforeSeq) break;
      pages.push(res.messages);
      beforeSeq = firstSeq;
    }
    const messages = pages.reverse().flat();
    const nextHasMore = afterSeq > 0 || more;
    const status: SeqLoadResult = messages.some((m) => m.seq === targetSeq)
      ? "found"
      : pages.length >= SEQ_JUMP_MAX_PAGES && more && beforeSeq > targetSeq
        ? "capped"
        : "missing";
    return { status, messages, hasMore: nextHasMore, oldestSeq: beforeSeq };
  } catch {
    return { status: isStale() ? "stale" : "error", messages: [], hasMore, oldestSeq };
  }
}

export function dismissSeqJumpToast(): void {
  toast.dismiss(CHAT_JUMP_TOAST_ID);
}

export function showSeqJumpFeedback(
  result: SeqLoadResult,
  targetSeq: number,
  maxLoadedSeq: number,
  onRetry?: () => void,
): void {
  if (result === "found" || result === "stale") return;
  const newerMissing = result === "missing" && targetSeq > maxLoadedSeq;
  if (result === "missing" && !newerMissing) {
    toast.warning(tr("未找到目标消息，可能已被删除", "Target message not found; it may have been deleted"), { id: CHAT_JUMP_TOAST_ID });
    return;
  }
  const title = newerMissing
    ? tr("目标消息尚未同步到当前视图，请稍后重试", "Target message hasn't synced to this view yet; please try again")
    : result === "error"
      ? tr("加载历史消息失败", "Failed to load history")
      : tr("单次最多补齐 2,000 条，目标仍在更早历史", "Loaded 2,000 messages; target is further back");
  toast.show({
    id: CHAT_JUMP_TOAST_ID,
    tone: result === "error" ? "error" : newerMissing ? "warning" : "info",
    title,
    ...(onRetry ? { action: { label: result === "capped" ? tr("继续定位", "Continue") : tr("重试", "Retry"), onClick: onRetry } } : {}),
  });
}

export function runSeqJumpBackfill(opts: {
  targetSeq: number;
  hasSeqLoaded: boolean;
  loadToSeq?: (seq: number) => Promise<SeqLoadResult>;
  isCurrent: () => boolean;
  onStale: () => void;
  onHandled: () => void;
  getMaxLoadedSeq: () => number;
  onRetry?: () => void;
}): void {
  dismissSeqJumpToast();
  const finish = (result: SeqLoadResult) => {
    if (!opts.isCurrent()) return;
    if (result === "stale") return opts.onStale();
    if (result === "found") return;
    opts.onHandled();
    showSeqJumpFeedback(result, opts.targetSeq, opts.getMaxLoadedSeq(), opts.onRetry);
  };
  if (!opts.loadToSeq || opts.hasSeqLoaded) finish("missing");
  else void opts.loadToSeq(opts.targetSeq).then(finish);
}

export function mergePrependedMessages<T extends SeqMessageLike>(
  older: readonly T[],
  current: readonly T[],
): T[] {
  if (older.length === 0) return current as T[];
  if (current.length === 0) return [...older];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const m of current) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  for (const m of older) {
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
  /** Exclusive upper-bound ID (first hidden newer item); null/undefined means attached to live tail. */
  endId?: string | null;
  /** Fallback sequence boundary if endId is removed from the timeline. */
  endSeq?: number;
}

export interface TimelineWindowRange {
  startIndex: number;
  endIndex: number;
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

export function makeWindowAnchorAtRange(
  topicId: string,
  items: readonly WindowableItem[],
  startIndex: number,
  endIndex?: number,
  revealOlderStep?: number,
): TimelineWindowAnchor {
  const clampedStart = Math.max(0, Math.min(startIndex, items.length - 1));
  const startItem = items[clampedStart];
  const hasTailBound =
    endIndex !== undefined && endIndex > clampedStart && endIndex < items.length;
  const endItem = hasTailBound ? items[endIndex] : undefined;
  return {
    topicId,
    startId: getTimelineItemId(startItem),
    startSeq: getTimelineItemSeq(startItem),
    ...(revealOlderStep ? { revealOlderStep } : {}),
    ...(endItem
      ? { endId: getTimelineItemId(endItem), endSeq: getTimelineItemSeq(endItem) }
      : {}),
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

function resolveAnchorIndex(
  items: readonly WindowableItem[],
  id: string | null | undefined,
  seq?: number,
): number {
  if (!id) return -1;
  const idx = findTimelineItemIndex(items, id);
  if (idx >= 0) return idx;
  if (seq !== undefined) {
    return items.findIndex((item) => {
      const itemSeq = getTimelineItemSeq(item);
      return itemSeq !== undefined && itemSeq >= seq;
    });
  }
  return -1;
}

/**
 * Resolves the visible [startIndex, endIndex) window from top/bottom anchors so
 * tail appends and background prepends never shift or evict currently mounted rows.
 */
export function resolveWindowRange(
  anchor: TimelineWindowAnchor,
  topicId: string,
  items: readonly WindowableItem[],
): TimelineWindowRange {
  const total = items.length;
  if (total === 0) return { startIndex: 0, endIndex: 0 };
  const defaultRange = { startIndex: Math.max(0, total - HISTORY_WINDOW_INITIAL), endIndex: total };
  if (anchor.topicId !== topicId || anchor.startId === null) return defaultRange;

  let startIndex = resolveAnchorIndex(items, anchor.startId, anchor.startSeq);
  if (startIndex < 0) return defaultRange;
  if (anchor.revealOlderStep && startIndex > 0) {
    startIndex = Math.max(0, startIndex - anchor.revealOlderStep);
  }

  let endIndex = total;
  if (anchor.endId) {
    const resolvedEnd = resolveAnchorIndex(items, anchor.endId, anchor.endSeq);
    if (resolvedEnd >= 0 && resolvedEnd < total) {
      endIndex =
        resolvedEnd > startIndex
          ? resolvedEnd
          : Math.min(total, startIndex + HISTORY_WINDOW_INITIAL);
    }
  }
  return { startIndex, endIndex };
}

function snapNearTailEnd(endIndex: number, totalLength: number): number {
  return totalLength - endIndex <= HISTORY_WINDOW_INITIAL ? totalLength : endIndex;
}

/**
 * Computes the next mounted [startIndex, endIndex) window for jumping to `targetIndex`.
 * Returns null if `targetIndex` is already inside `current`; expands in-place for nearby
 * jumps (<= HISTORY_WINDOW_MAX_JUMP_SPAN) and recenters a bounded slice for deep jumps.
 */
export function resolveJumpWindowRange(
  current: TimelineWindowRange,
  targetIndex: number,
  totalLength: number,
): TimelineWindowRange | null {
  if (targetIndex < 0 || targetIndex >= totalLength) return null;
  if (targetIndex >= current.startIndex && targetIndex < current.endIndex) return null;

  const expandedStart =
    targetIndex < current.startIndex
      ? Math.max(0, targetIndex - HISTORY_WINDOW_CONTEXT)
      : current.startIndex;
  const expandedEnd = snapNearTailEnd(
    targetIndex >= current.endIndex
      ? Math.min(totalLength, targetIndex + HISTORY_WINDOW_AFTER_CONTEXT + 1)
      : current.endIndex,
    totalLength,
  );
  if (expandedEnd - expandedStart <= HISTORY_WINDOW_MAX_JUMP_SPAN) {
    return { startIndex: expandedStart, endIndex: expandedEnd };
  }

  const endIndex = snapNearTailEnd(
    Math.min(totalLength, targetIndex + HISTORY_WINDOW_AFTER_CONTEXT + 1),
    totalLength,
  );
  let startIndex = Math.max(0, targetIndex - HISTORY_WINDOW_CONTEXT);
  if (endIndex === totalLength && endIndex - startIndex < HISTORY_WINDOW_INITIAL) {
    startIndex = Math.max(0, totalLength - HISTORY_WINDOW_INITIAL);
  }
  return { startIndex, endIndex };
}

export function focusWindowRange(
  items: readonly WindowableItem[],
  current: TimelineWindowRange,
  id: string,
  redirects: ReadonlyMap<string, string>,
): { target: string; nextRange: TimelineWindowRange | null } {
  const target = redirects.get(id) ?? id;
  const index = findTimelineItemIndex(items, target);
  return {
    target,
    nextRange: resolveJumpWindowRange(current, index, items.length),
  };
}

export function stepWindowEarlier(
  current: TimelineWindowRange,
  totalLength: number,
  allowTrimTail: boolean,
): TimelineWindowRange {
  const startIndex = Math.max(0, current.startIndex - HISTORY_WINDOW_STEP);
  let endIndex = Math.min(totalLength, current.endIndex);
  if (allowTrimTail && endIndex - startIndex > HISTORY_WINDOW_TRIM_LIMIT) {
    endIndex = startIndex + HISTORY_WINDOW_TRIM_LIMIT;
  }
  return { startIndex, endIndex: snapNearTailEnd(endIndex, totalLength) };
}

export function stepWindowNewer(
  current: TimelineWindowRange,
  totalLength: number,
  allowTrimHead: boolean,
): TimelineWindowRange {
  const endIndex = snapNearTailEnd(
    Math.min(totalLength, current.endIndex + HISTORY_WINDOW_STEP),
    totalLength,
  );
  let startIndex = current.startIndex;
  if (allowTrimHead && endIndex - startIndex > HISTORY_WINDOW_TRIM_LIMIT) {
    startIndex = endIndex - HISTORY_WINDOW_TRIM_LIMIT;
  }
  return { startIndex, endIndex };
}
