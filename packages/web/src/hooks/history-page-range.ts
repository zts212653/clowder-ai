import type { ChatMessage } from '@/stores/chat-types';
import { getMessageTimelineCursorTime, isBeforeHistoryPageCursor } from '@/stores/message-timeline';

/** One connected History-read range; realtime/IDB/cache writers never add coordinates here. */
export interface HistoryPageRange {
  cursor: string;
  hasMore: boolean;
  coordinates: ReadonlyMap<string, number>;
}

function retainsCoordinate(loaded: ReadonlyMap<string, ChatMessage>, id: string, time: number): boolean {
  const message = loaded.get(id);
  return message !== undefined && getMessageTimelineCursorTime(message) === time;
}

/**
 * Keep the older boundary only through actual History-read provenance. A latest window must
 * intersect the previous read window, and every older History-projected row must still be loaded.
 * A before-page joins through its requested boundary instead of relying on an overlapping row.
 */
export function historyRangeAfterRead(
  previous: HistoryPageRange | undefined,
  loadedBeforeMerge: readonly ChatMessage[],
  merged: readonly ChatMessage[],
  page: readonly ChatMessage[],
  { cursor: pageCursor, hasMore, before }: { cursor?: string; hasMore: boolean; before?: string },
): HistoryPageRange | undefined {
  const loaded = new Map(merged.map((message) => [message.id, message]));
  // Sparse publication recovery can include rows below the API's normal page boundary.
  const window = pageCursor
    ? page.filter((message) => !message.id.startsWith('draft-') && !isBeforeHistoryPageCursor(message, pageCursor))
    : [];
  const coordinates = new Map(window.map((message) => [message.id, getMessageTimelineCursorTime(message)]));
  const connects =
    previous !== undefined &&
    (before
      ? before === previous.cursor
      : window.some((message) => previous.coordinates.get(message.id) === getMessageTimelineCursorTime(message)));
  // Any observed older row can invalidate retention when unloaded, including an import before
  // the previous lower bound. These rows never establish the History-read connection.
  const older =
    previous && pageCursor
      ? [
          ...previous.coordinates,
          ...loadedBeforeMerge
            .filter((message) => !message.id.startsWith('draft-'))
            .map((message): [string, number] => [message.id, getMessageTimelineCursorTime(message)]),
        ].filter(([id, time]) => isBeforeHistoryPageCursor({ id, timestamp: time }, pageCursor))
      : [];
  const required = before && previous ? [...previous.coordinates] : older;
  // The API lower bound can be older even when every row in that page was suppressed by Web.
  const retainsPrevious =
    connects &&
    (before !== undefined ||
      (previous !== undefined &&
        pageCursor !== undefined &&
        isBeforeHistoryPageCursor(
          {
            id: previous.cursor.slice(previous.cursor.indexOf(':') + 1),
            timestamp: Number(previous.cursor.slice(0, previous.cursor.indexOf(':'))),
          },
          pageCursor,
        ))) &&
    required.every(([id, time]) => retainsCoordinate(loaded, id, time));
  if (retainsPrevious && previous) {
    for (const [id, time] of previous.coordinates) {
      if (!coordinates.has(id)) coordinates.set(id, time);
    }
  }
  // Content edits may survive a response, and deleted/suppressed rows may disappear. Neither
  // the cache nor the extra merge-only records become proof of another API-read coordinate.
  for (const [id, time] of coordinates) {
    if (!retainsCoordinate(loaded, id, time)) coordinates.delete(id);
  }
  const cursor = retainsPrevious && previous && !before ? previous.cursor : pageCursor;
  if (cursor)
    return { cursor, hasMore: retainsPrevious && previous && !before ? previous.hasMore : hasMore, coordinates };
  // An exhausted before-read may have no rows; it still decides the existing boundary.
  return retainsPrevious && previous ? { ...previous, hasMore, coordinates } : undefined;
}
