import {
  isWatcherProfileCardMessage,
  mayContainLegacyWatcherPrimerText,
  sanitizeWatcherPrimerEvidenceSummary,
  sanitizeWatcherPrimerPassageText,
  sanitizeWatcherProfileCardMessage,
  type WatcherEvidenceItemLike,
} from '../approval-hub/watcher-profile-card-redaction.js';
import type { MessageEvidenceProjection } from '../cats/services/stores/message-evidence-projection.js';
import type { IMessageStore, StoredMessage } from '../cats/services/stores/ports/MessageStore.js';
import { isDeliveredMessage } from '../cats/services/stores/thread-publication-predicates.js';
import { isSystemUserMessage, passesManagedHoldViewerBoundary } from '../cats/services/stores/visibility.js';
import type { IEvidenceStore } from './interfaces.js';
import { buildSearchableMessageContent } from './message-search-content.js';
import { projectThreadMessageSummary } from './thread-summary-projection.js';

export interface ThreadEvidenceMessageReader {
  getById: IMessageStore['getById'];
  getThreadEvidenceProjection?: (
    threadId: string,
    limit?: number,
    userId?: string,
  ) => MessageEvidenceProjection[] | Promise<MessageEvidenceProjection[]>;
}

interface RecallSuppressionDb {
  prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] };
}

export type ThreadEvidenceSuppressionReader = Pick<IEvidenceStore, 'search'> & {
  getDb?: () => unknown;
};

export interface ReconcileThreadEvidenceOptions {
  evidenceStore?: ThreadEvidenceSuppressionReader;
  messageStore?: ThreadEvidenceMessageReader;
  userId?: string;
}

type ReconcilablePassageEntry = {
  docAnchor?: string;
  passageId?: string;
  messageId?: string;
  content: string;
  speaker?: string;
};

type ReconcilablePassage = ReconcilablePassageEntry & {
  context?: ReconcilablePassageEntry[];
};

/** Single authorization + recall-suppression gate shared by summary, passages, and adjacent context. */
interface VerifiedStoreContext {
  threadId: string;
  userId: string;
  messageStore: ThreadEvidenceMessageReader;
  suppressed: ReadonlySet<string>;
}

function threadIdFromAnchor(anchor: string | undefined): string | undefined {
  return anchor?.startsWith('thread-') ? anchor.slice('thread-'.length) : undefined;
}

function messageIdFromPassage(passage: { messageId?: string; passageId?: string }): string | undefined {
  if (passage.messageId) return passage.messageId;
  return passage.passageId?.startsWith('msg-') ? passage.passageId.slice('msg-'.length) : undefined;
}

function readSuppressedMessageIds(
  evidenceStore: ThreadEvidenceSuppressionReader | undefined,
  threadId: string,
): Set<string> | null {
  if (!evidenceStore?.getDb) return null;
  try {
    const db = evidenceStore.getDb() as RecallSuppressionDb | undefined;
    if (!db || typeof db.prepare !== 'function') return null;
    const rows = db
      .prepare('SELECT passage_id AS passageId FROM message_recall_index_suppressions WHERE doc_anchor = ?')
      .all(`thread-${threadId}`) as Array<{ passageId: string }>;
    return new Set(rows.map((row) => row.passageId.replace(/^msg-/, '')));
  } catch {
    return null;
  }
}

function resolveVerifiedStoreContext(
  threadId: string | undefined,
  options: ReconcileThreadEvidenceOptions,
): VerifiedStoreContext | null {
  if (!threadId || !options.messageStore || !options.userId) return null;
  const suppressed = readSuppressedMessageIds(options.evidenceStore, threadId);
  if (suppressed === null) return null;
  return {
    threadId,
    userId: options.userId,
    messageStore: options.messageStore,
    suppressed,
  };
}

function isPubliclySearchableMessage(stored: StoredMessage, ctx: VerifiedStoreContext): boolean {
  if (stored.threadId !== ctx.threadId) return false;
  if (stored.userId !== ctx.userId && !isSystemUserMessage(stored)) return false;
  if (ctx.suppressed.has(stored.id)) return false;
  if (stored.deletedAt || stored._tombstone || stored.recall) return false;
  if (stored.origin === 'briefing') return false;
  if (!isDeliveredMessage(stored)) return false;
  if (!passesManagedHoldViewerBoundary(stored, ctx.userId)) return false;
  if (stored.visibility === 'whisper' && !stored.revealedAt) return false;
  return true;
}

function searchableContentForStored(stored: StoredMessage): string {
  if (isWatcherProfileCardMessage(stored)) {
    const sanitized = sanitizeWatcherProfileCardMessage(stored);
    return buildSearchableMessageContent({
      content: sanitized.content,
      contentBlocks: stored.contentBlocks,
      richBlocks: sanitized.richBlocks,
    });
  }
  return buildSearchableMessageContent({
    content: stored.content,
    contentBlocks: stored.contentBlocks,
    richBlocks: stored.extra?.rich?.blocks,
  });
}

async function rebuildThreadSummaryFromStore(ctx: VerifiedStoreContext): Promise<string | null> {
  if (!ctx.messageStore.getThreadEvidenceProjection) return null;
  try {
    const projected = await ctx.messageStore.getThreadEvidenceProjection(ctx.threadId, 100, ctx.userId);
    if (projected.length === 0) return null;
    const allowed: MessageEvidenceProjection[] = [];
    for (const msg of projected) {
      if (ctx.suppressed.has(msg.id)) continue;
      const stored = await ctx.messageStore.getById(msg.id);
      if (stored && isPubliclySearchableMessage(stored, ctx)) {
        allowed.push(msg);
      }
    }
    return projectThreadMessageSummary(allowed, ctx.suppressed);
  } catch {
    return null;
  }
}

async function reconcileSinglePassageEntry(
  entry: ReconcilablePassageEntry,
  ctx: VerifiedStoreContext | null,
): Promise<string | null> {
  const msgId = messageIdFromPassage(entry);
  if (ctx && msgId && ctx.suppressed.has(msgId)) return null;
  if (!mayContainLegacyWatcherPrimerText(entry.content)) return entry.content;
  if (ctx && msgId) {
    try {
      const stored = await ctx.messageStore.getById(msgId);
      if (stored) {
        if (!isPubliclySearchableMessage(stored, ctx)) return null;
        return searchableContentForStored(stored);
      }
    } catch {
      // Fall through to fail-closed redaction while keeping coordinates intact.
    }
  }
  return sanitizeWatcherPrimerPassageText(entry.content, entry.speaker);
}

async function reconcilePassages(
  passages: ReconcilablePassage[],
  ctx: VerifiedStoreContext | null,
): Promise<ReconcilablePassage[]> {
  const results = await Promise.all(
    passages.map(async (passage): Promise<ReconcilablePassage | null> => {
      const nextContent = await reconcileSinglePassageEntry(passage, ctx);
      if (nextContent === null) return null;
      if (!passage.context) {
        return nextContent !== passage.content ? { ...passage, content: nextContent } : passage;
      }
      const nextContext = (
        await Promise.all(
          passage.context.map(async (ctxEntry): Promise<ReconcilablePassageEntry | null> => {
            const nextCtxContent = await reconcileSinglePassageEntry(ctxEntry, ctx);
            if (nextCtxContent === null) return null;
            return nextCtxContent !== ctxEntry.content ? { ...ctxEntry, content: nextCtxContent } : ctxEntry;
          }),
        )
      ).filter((ctxEntry): ctxEntry is ReconcilablePassageEntry => ctxEntry !== null);
      return { ...passage, content: nextContent, context: nextContext };
    }),
  );
  return results.filter((p): p is ReconcilablePassage => p !== null);
}

function hasSuspectPassageEntries(passages: ReconcilablePassage[] | undefined): boolean {
  if (!passages) return false;
  return passages.some(
    (p) =>
      mayContainLegacyWatcherPrimerText(p.content) ||
      Boolean(p.context?.some((c) => mayContainLegacyWatcherPrimerText(c.content))),
  );
}

async function reconcileSummaryText(
  rawSummary: string | undefined,
  ctx: VerifiedStoreContext | null,
): Promise<string | undefined> {
  if (typeof rawSummary !== 'string') return rawSummary;
  if (ctx) {
    const rebuilt = await rebuildThreadSummaryFromStore(ctx);
    if (rebuilt !== null) return rebuilt;
  }
  return sanitizeWatcherPrimerEvidenceSummary(rawSummary);
}

/**
 * Reconcile a thread evidence search hit against the canonical message store only when
 * BOTH caller identity AND recall-suppression state are verified:
 * - Summary, primary passages, and adjacent context passages share one VerifiedStoreContext gate.
 * - Verified reads exclude unrevealed whispers, deleted/recalled rows, and recall-suppressed rows.
 * - Without verified caller identity or readable suppression state, messageStore is never queried;
 *   result coordinates remain intact with fail-closed watcher primer redaction.
 */
export async function reconcileThreadEvidenceForRead<
  T extends WatcherEvidenceItemLike & {
    passages?: ReconcilablePassage[];
  },
>(rawItem: T, options: ReconcileThreadEvidenceOptions = {}): Promise<T> {
  const threadId = threadIdFromAnchor(rawItem.anchor);
  if (rawItem.kind !== 'thread' && !threadId) return rawItem;

  const hasSuspectSummary = mayContainLegacyWatcherPrimerText(rawItem.summary);
  const hasSuspectPassages = hasSuspectPassageEntries(rawItem.passages);
  if (!hasSuspectSummary && !hasSuspectPassages) return rawItem;

  const verifiedStore = resolveVerifiedStoreContext(threadId, options);
  const nextSummary = hasSuspectSummary ? await reconcileSummaryText(rawItem.summary, verifiedStore) : rawItem.summary;
  const nextPassages =
    hasSuspectPassages && rawItem.passages
      ? await reconcilePassages(rawItem.passages, verifiedStore)
      : rawItem.passages;

  if (nextSummary === rawItem.summary && nextPassages === rawItem.passages) return rawItem;
  return {
    ...rawItem,
    ...(nextSummary !== rawItem.summary ? { summary: nextSummary } : {}),
    ...(nextPassages !== rawItem.passages ? { passages: nextPassages } : {}),
  };
}
