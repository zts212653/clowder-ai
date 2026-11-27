import type { GlobalArtifactDTO } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import { workspaceDeliveryLinks } from '../../../../workspace/workspace-link-artifacts.js';
import type { BoundedOwnerMessagePage, IMessageStore, StoredMessage } from '../../stores/ports/MessageStore.js';
import { getTimelineOrderTime, isThreadMessageVisibleToViewer } from '../../stores/visibility.js';
import { projectRecentMessageArtifactPage } from './thread-artifacts-aggregator.js';

const SCAN_PAGE_SIZE = 64;
const SCAN_MESSAGE_LIMIT = 512;
const SCAN_ARTIFACT_LIMIT = 512;
const PROJECT_THREAD_LIMIT = 32;

/** Invalidate on material publications, not streamed prose or thinking. Admission stays in the original projector. */
export function hasRecentWorkPublication(message: StoredMessage): boolean {
  return (
    projectRecentMessageArtifactPage(message, 1).artifacts.length > 0 || workspaceDeliveryLinks(message).length > 0
  );
}

export interface RecentGlobalWorkScanResult {
  artifacts: GlobalArtifactDTO[];
  messages: readonly StoredMessage[];
  complete: boolean;
  scannedMessages: number;
  nextScan?: RecentWorkPosition | RecentProjectWorkPosition;
}

export type RecentWorkPosition = { timestamp: number; id?: string };
export type RecentProjectWorkPosition = {
  afterThread?: string;
  pending: [threadId: string, before: number][];
};

function projectPage(
  messages: readonly StoredMessage[],
  threadTitles: ReadonlyMap<string, string>,
  limit: number,
): { artifacts: GlobalArtifactDTO[]; complete: boolean } {
  let artifacts: GlobalArtifactDTO[] = [];
  let total = 0;
  for (const message of messages) {
    const threadTitle = threadTitles.get(message.threadId);
    if (!threadTitle) continue;
    const page = projectRecentMessageArtifactPage(message, limit);
    total += page.total;
    artifacts = projectRecentWorks(
      [...artifacts, ...page.artifacts.map((artifact) => ({ ...artifact, threadId: message.threadId, threadTitle }))],
      'unavailable',
      limit,
    );
  }
  return { artifacts, complete: total <= limit };
}

function canonicalMessagesAtBoundary(
  messages: readonly StoredMessage[],
  page: BoundedOwnerMessagePage,
): readonly StoredMessage[] {
  if (page.oldestTimelineGroupComplete || !page.nextCursor) return messages;
  const unsafeTimestamp = page.nextCursor.timestamp;
  return messages.filter((message) => getTimelineOrderTime(message) !== unsafeTimestamp);
}

function isValidBoundedPage(page: BoundedOwnerMessagePage, readLimit: number): boolean {
  if (page.scannedCount < 0 || page.scannedCount > readLimit) return false;
  if (page.exhausted) return page.oldestTimelineGroupComplete;
  return page.nextCursor !== undefined;
}

function cursorAdvanced(
  page: BoundedOwnerMessagePage,
  cursorTime: number,
  cursorId: string | undefined,
): page is BoundedOwnerMessagePage & { nextCursor: { timestamp: number; id: string } } {
  if (!page.nextCursor) return false;
  return page.nextCursor.timestamp !== cursorTime || page.nextCursor.id !== cursorId;
}

function finishScan(input: {
  messages: readonly StoredMessage[];
  boundaryPage: BoundedOwnerMessagePage | undefined;
  threadTitles: ReadonlyMap<string, string>;
  artifactLimit: number;
  messageComplete: boolean;
  scannedMessages: number;
}): RecentGlobalWorkScanResult {
  const canonicalMessages = input.boundaryPage
    ? canonicalMessagesAtBoundary(input.messages, input.boundaryPage)
    : input.messages;
  const projection = projectPage(canonicalMessages, input.threadTitles, input.artifactLimit);
  return {
    artifacts: projection.artifacts,
    messages: canonicalMessages,
    complete: input.messageComplete && projection.complete,
    scannedMessages: input.scannedMessages,
  };
}

/**
 * F232 KD-9: scan the owner-global timeline newest-first, never every thread's
 * complete history. Because work families are only known after one F309 batch,
 * the reader scans to exhaustion or the raw ceiling before applying an
 * independent artifact ceiling. No N×overscan can prove N distinct families.
 */
export async function collectRecentGlobalWorkCandidates(input: {
  store: Pick<IMessageStore, 'getOwnerBeforeBounded'>;
  userId: string;
  threadTitles: ReadonlyMap<string, string>;
  limit: number;
  pageSize?: number;
  messageLimit?: number;
  artifactLimit?: number;
  before?: RecentWorkPosition;
  includeWorkLinks?: boolean;
}): Promise<RecentGlobalWorkScanResult> {
  const pageSize = Math.max(1, Math.floor(input.pageSize ?? SCAN_PAGE_SIZE));
  const messageLimit = Math.max(1, Math.floor(input.messageLimit ?? SCAN_MESSAGE_LIMIT));
  const artifactLimit = Math.min(
    SCAN_ARTIFACT_LIMIT,
    Math.max(input.limit, Math.floor(input.artifactLimit ?? SCAN_ARTIFACT_LIMIT)),
  );
  const scannedVisibleMessages: StoredMessage[] = [];
  let scannedMessages = 0;
  let cursorTime = input.before?.timestamp ?? Number.MAX_SAFE_INTEGER;
  let cursorId = input.before?.id;
  let boundaryPage: BoundedOwnerMessagePage | undefined;
  let messageComplete = false;

  while (scannedMessages < messageLimit) {
    const readLimit = Math.min(pageSize, messageLimit - scannedMessages);
    const page = await input.store.getOwnerBeforeBounded(input.userId, cursorTime, readLimit, cursorId, readLimit, {
      includeQueuedCatMessages: true,
      artifactProjection: input.includeWorkLinks ? 'with-content' : true,
    });
    if (!isValidBoundedPage(page, readLimit)) {
      break;
    }
    scannedMessages += page.scannedCount;
    scannedVisibleMessages.push(
      ...page.messages.filter(
        (message) => input.threadTitles.has(message.threadId) && isThreadMessageVisibleToViewer(message, input.userId),
      ),
    );
    boundaryPage = page;
    if (page.exhausted) {
      messageComplete = true;
      break;
    }

    if (!cursorAdvanced(page, cursorTime, cursorId)) {
      break;
    }
    cursorTime = page.nextCursor.timestamp;
    cursorId = page.nextCursor.id;
  }

  const scan = finishScan({
    messages: scannedVisibleMessages,
    boundaryPage,
    threadTitles: input.threadTitles,
    artifactLimit,
    messageComplete,
    scannedMessages,
  });
  if (messageComplete || scannedMessages !== messageLimit || !boundaryPage?.nextCursor) return scan;
  const boundary = boundaryPage.nextCursor;
  // Restart before a split timestamp group so its newer half can join the rest on the next read.
  const nextScan: RecentWorkPosition = boundaryPage.oldestTimelineGroupComplete
    ? boundary
    : { timestamp: boundary.timestamp + 1 };
  if (nextScan.timestamp === input.before?.timestamp && nextScan.id === input.before?.id) return scan;
  return { ...scan, nextScan };
}

/** Share the raw-message budget across the most active authorized project threads. */
export async function collectRecentProjectWorkCandidates(input: {
  store: Pick<IMessageStore, 'getByThreadBeforeBounded'>;
  userId: string;
  threadTitles: ReadonlyMap<string, string>;
  includeWorkLinks?: boolean;
  before?: RecentProjectWorkPosition;
}): Promise<RecentGlobalWorkScanResult> {
  const allThreads = [...input.threadTitles.keys()];
  const afterIndex = input.before?.afterThread ? allThreads.indexOf(input.before.afterThread) : -1;
  if (input.before?.afterThread && afterIndex === -1) {
    return { artifacts: [], messages: [], scannedMessages: 0, complete: false };
  }
  const pending = input.before?.pending.filter(([id]) => input.threadTitles.has(id));
  const continuing = !!pending?.length;
  const batch = allThreads.slice(afterIndex + 1, afterIndex + 1 + PROJECT_THREAD_LIMIT);
  const reads = continuing ? pending : batch.map((id): [string, number] => [id, Number.MAX_SAFE_INTEGER]);
  const afterThread = continuing
    ? input.before?.afterThread
    : afterIndex + 1 + batch.length < allThreads.length
      ? batch.at(-1)
      : undefined;
  const perThreadLimit = Math.floor(SCAN_MESSAGE_LIMIT / Math.max(reads.length, 1));
  const messages: StoredMessage[] = [];
  const cutTimestamps = new Set<number>();
  const unfinished = new Map<string, number>();
  let scannedMessages = 0;
  let sourceComplete = true;

  for (const [threadId, before] of reads) {
    const page = await input.store.getByThreadBeforeBounded(
      threadId,
      before,
      perThreadLimit,
      undefined,
      input.userId,
      perThreadLimit,
      { includeQueuedCatMessages: true, artifactProjection: input.includeWorkLinks ? 'with-content' : true },
    );
    messages.push(...page.messages);
    scannedMessages += page.scannedCount;
    if (!page.exhausted) {
      if (!page.nextCursor) {
        sourceComplete = false;
        continue;
      }
      cutTimestamps.add(page.nextCursor.timestamp);
      unfinished.set(threadId, page.nextCursor.timestamp + 1);
    }
  }

  for (const message of messages) {
    const timestamp = getTimelineOrderTime(message);
    if (cutTimestamps.has(timestamp)) {
      unfinished.set(message.threadId, Math.max(unfinished.get(message.threadId) ?? 0, timestamp + 1));
    }
  }
  const messageComplete = sourceComplete && !afterThread && unfinished.size === 0;
  // Preserve the owner-global visibility boundary and withhold any timestamp group cut by a thread budget.
  const scan = finishScan({
    messages: messages.filter(
      (message) => message.userId === input.userId && !cutTimestamps.has(getTimelineOrderTime(message)),
    ),
    boundaryPage: undefined,
    artifactLimit: SCAN_ARTIFACT_LIMIT,
    messageComplete,
    scannedMessages,
    threadTitles: input.threadTitles,
  });
  if (!sourceComplete || messageComplete) return scan;
  const nextScan = { afterThread, pending: [...unfinished] };
  const previous = input.before;
  if (
    previous &&
    previous.afterThread === afterThread &&
    previous.pending.length === unfinished.size &&
    previous.pending.every(([id, time]) => unfinished.get(id) === time)
  )
    return scan;
  return { ...scan, nextScan };
}
