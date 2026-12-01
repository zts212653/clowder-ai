import { createHash } from 'node:crypto';
import {
  type GlobalArtifactDTO,
  isWorksCatalogueArtifact,
  matchesWorkType,
  resolveWorksPanelPolicy,
  type ThreadArtifactDTO,
  type WorksPanelPolicy,
  type WorkTypeFilter,
} from '@cat-cafe/shared';
import { z } from 'zod';
import type { IMessageStore, StoredMessage } from '../../stores/ports/MessageStore.js';
import { getTimelineOrderTime, isThreadMessageVisibleToViewer } from '../../stores/visibility.js';
import { WorksPageError } from './global-works-page.js';
import { projectMessageArtifactSlice } from './thread-artifacts-aggregator.js';

export const positionSchema = z.object({
  timestamp: z.number().finite().nonnegative(),
  id: z.string().min(1).max(512),
});
export const messagePositionSchema = z.object({
  before: positionSchema.optional(),
  resume: z
    .object({
      id: z.string().min(1).max(512),
      offset: z.number().int().positive(),
      fingerprint: z.string().length(64),
      timestamp: positionSchema.shape.timestamp.optional(),
    })
    .optional(),
});
export const messageReadFloorSchema = positionSchema.partial({ id: true }).extend({
  prefix: messagePositionSchema.shape.resume,
});
export type Position = z.infer<typeof positionSchema>;
export type MessagePosition = z.infer<typeof messagePositionSchema>;
type MessageReadFloor = z.infer<typeof messageReadFloorSchema>;

export type WorkRow<T> = { artifact: GlobalArtifactDTO; timestamp: number; after: T };
export type WorkChunk<T> = {
  rows: readonly WorkRow<T>[];
  tail: T | null;
  /** Unread rows may match this timestamp, but cannot be newer. */
  unreadAt?: number;
};

function olderThanFloor(at: Position, floor?: MessageReadFloor): boolean {
  if (!floor) return false;
  return at.timestamp < floor.timestamp || (at.timestamp === floor.timestamp && !!floor.id && at.id < floor.id);
}

const messageDigest = (message: StoredMessage) =>
  createHash('sha256')
    .update(JSON.stringify([message.id, message.timestamp, message.extra, message.contentBlocks]))
    .digest('hex');

/** Project the owner time index without materializing unrelated history or splitting a publication blindly. */
export async function readWorksMessageChunk(input: {
  store: IMessageStore;
  indexOwner: string;
  viewer: string;
  startedAt: number;
  position: MessagePosition;
  floor?: MessageReadFloor;
  threads: ReadonlyMap<string, string>;
  filter: WorkTypeFilter;
  home: boolean;
  policy?: WorksPanelPolicy;
  limit: number;
  rawBudget: number;
  accepted(threadId: string, messages: readonly StoredMessage[]): Promise<ThreadArtifactDTO[]>;
}): Promise<WorkChunk<MessagePosition>> {
  let { before, resume } = input.position;
  let remaining = input.rawBudget;
  const rows: WorkRow<MessagePosition>[] = [];
  const policy = input.policy ?? resolveWorksPanelPolicy();
  const matches = (item: ThreadArtifactDTO) =>
    isWorksCatalogueArtifact(item, input.home, policy) && matchesWorkType(item, input.filter);
  while (remaining > 0) {
    const rawLimit = Math.min(128, remaining);
    const page = await input.store.getOwnerBeforeBounded(
      input.indexOwner,
      before?.timestamp ?? input.startedAt + 1,
      rawLimit,
      before?.id,
      rawLimit,
      { includeQueuedCatMessages: true, artifactProjection: true },
    );
    if (page.scannedCount > rawLimit || page.scannedCount < 0)
      throw new WorksPageError('Invalid Works message window', 503);
    if (!page.exhausted && (!page.nextCursor || page.nextCursor.id === before?.id))
      throw new WorksPageError('Works publication changed; reload catalogue', 409);
    remaining -= page.scannedCount;
    const descending = [...page.messages].reverse();
    if (resume && descending[0]?.id !== resume.id)
      throw new WorksPageError('Works publication changed; reload catalogue', 409);
    for (const message of descending) {
      const digest = resume || message.id === input.floor?.prefix?.id ? messageDigest(message) : undefined;
      if (resume && digest !== resume.fingerprint)
        throw new WorksPageError('Works publication changed; reload catalogue', 409);
      const timestamp = getTimelineOrderTime(message);
      const at = { timestamp, id: message.id };
      if (olderThanFloor(at, input.floor)) return { rows, tail: null };
      const label = input.threads.get(message.threadId);
      if (label === undefined || !isThreadMessageVisibleToViewer(message, input.viewer)) {
        if (resume) throw new WorksPageError('Works publication revoked; reload catalogue', 409);
        before = at;
        continue;
      }
      const receipt = message.extra?.systemKind === 'content_modification_receipt';
      const accepted = receipt ? (await input.accepted(message.threadId, [message])).filter(matches) : [];
      const offset = resume?.offset ?? 0;
      const atFloor = input.floor?.id === at.id && input.floor.timestamp === timestamp;
      const prefix = atFloor ? input.floor?.prefix : undefined;
      const through = prefix && digest === prefix.fingerprint ? prefix.offset : Infinity;
      const room = Math.min(input.limit - rows.length, through - offset);
      if (room <= 0) return { rows, tail: null };
      const acceptedSlice = accepted.slice(offset, offset + room);
      const publications = projectMessageArtifactSlice(
        message,
        Math.max(0, offset - accepted.length),
        room - acceptedSlice.length,
        matches,
      );
      const total = Math.min(through, accepted.length + publications.total);
      const articles = [...acceptedSlice, ...publications.artifacts];
      const fingerprint = articles.length && offset + 1 < total ? (digest ?? messageDigest(message)) : undefined;
      for (const [index, item] of articles.entries()) {
        const consumed = offset + index + 1;
        const after =
          consumed < total
            ? { before, resume: { id: message.id, offset: consumed, fingerprint: fingerprint!, timestamp } }
            : { before: at };
        rows.push({
          artifact: { ...item, threadId: message.threadId, threadTitle: label, catalogueTime: timestamp },
          timestamp,
          after,
        });
      }
      if (atFloor && offset + articles.length >= total) return { rows, tail: null };
      if (rows.length === input.limit) return { rows, tail: rows[rows.length - 1]!.after, unreadAt: timestamp };
      before = at;
      resume = undefined;
    }
    if (page.exhausted || (page.nextCursor && olderThanFloor(page.nextCursor, input.floor)))
      return { rows, tail: null };
    before = page.nextCursor;
  }
  return { rows, tail: { before }, unreadAt: before?.timestamp };
}
