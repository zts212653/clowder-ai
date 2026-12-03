import type { GlobalArtifactDTO } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import type { BoundedOwnerMessagePage, IMessageStore, StoredMessage } from '../../stores/ports/MessageStore.js';
import { getTimelineOrderTime, isThreadMessageVisibleToViewer } from '../../stores/visibility.js';
import { projectRecentMessageArtifactPage } from './thread-artifacts-aggregator.js';

const SCAN_PAGE_SIZE = 64;
const SCAN_MESSAGE_LIMIT = 512;
const SCAN_ARTIFACT_LIMIT = 512;
const PROJECT_THREAD_LIMIT = 32;
const HISTORY_PAGE_SIZE = 256;
const HISTORY_ROW_LIMIT = 16384;
const HISTORY_CANDIDATE_LIMIT = 256;

/** Invalidate on material publications, not streamed prose or thinking. Admission stays in the original projector. */
export function hasRecentWorkPublication(message: StoredMessage): boolean {
  return projectRecentMessageArtifactPage(message, 1).artifacts.length > 0;
}

export interface RecentGlobalWorkScanResult {
  artifacts: GlobalArtifactDTO[];
  messages: readonly StoredMessage[];
  complete: boolean;
  scannedMessages: number;
}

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
  store: Pick<IMessageStore, 'getOwnerBeforeBounded' | 'getOwnerWorkCandidatesBeforeBounded'>;
  userId: string;
  threadTitles: ReadonlyMap<string, string>;
  limit: number;
  pageSize?: number;
  messageLimit?: number;
  artifactLimit?: number;
  afterWindow?: RecentGlobalWorkScanResult;
}): Promise<RecentGlobalWorkScanResult> {
  const readHistory = input.afterWindow && input.store.getOwnerWorkCandidatesBeforeBounded?.bind(input.store);
  const threadIds = readHistory ? [...input.threadTitles.keys()] : [];
  const pageSize = Math.max(1, Math.floor(input.pageSize ?? (readHistory ? HISTORY_PAGE_SIZE : SCAN_PAGE_SIZE)));
  const messageLimit = Math.max(
    1,
    Math.floor(input.messageLimit ?? (readHistory ? HISTORY_ROW_LIMIT : SCAN_MESSAGE_LIMIT)),
  );
  const artifactLimit = Math.min(
    SCAN_ARTIFACT_LIMIT,
    Math.max(input.limit, Math.floor(input.artifactLimit ?? SCAN_ARTIFACT_LIMIT)),
  );
  const scannedVisibleMessages: StoredMessage[] = [];
  let scannedMessages = 0;
  let hydratedCandidates = 0;
  let cursorTime = Number.MAX_SAFE_INTEGER;
  let cursorId: string | undefined;
  let boundaryPage: BoundedOwnerMessagePage | undefined;
  let messageComplete = false;

  while (scannedMessages < messageLimit && (!readHistory || hydratedCandidates < HISTORY_CANDIDATE_LIMIT)) {
    const readLimit = Math.min(
      pageSize,
      messageLimit - scannedMessages,
      readHistory ? HISTORY_CANDIDATE_LIMIT - hydratedCandidates : pageSize,
    );
    const page: BoundedOwnerMessagePage & { candidateCount?: number } = readHistory
      ? await readHistory(input.userId, cursorTime, readLimit, cursorId, threadIds)
      : await input.store.getOwnerBeforeBounded(input.userId, cursorTime, readLimit, cursorId, readLimit, {
          includeQueuedCatMessages: true,
          artifactProjection: true,
        });
    if (!isValidBoundedPage(page, readLimit)) {
      break;
    }
    scannedMessages += page.scannedCount;
    hydratedCandidates += page.candidateCount ?? 0;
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

  const messages = input.afterWindow
    ? [...new Map([...input.afterWindow.messages, ...scannedVisibleMessages].map((m) => [m.id, m])).values()]
    : scannedVisibleMessages;
  return finishScan({
    messages,
    boundaryPage,
    threadTitles: input.threadTitles,
    artifactLimit,
    messageComplete,
    scannedMessages: scannedMessages + (input.afterWindow?.scannedMessages ?? 0),
  });
}

/** Share the raw-message budget across the most active authorized project threads. */
export async function collectRecentProjectWorkCandidates(input: {
  store: Pick<IMessageStore, 'getByThreadBeforeBounded'>;
  userId: string;
  threadTitles: ReadonlyMap<string, string>;
}): Promise<RecentGlobalWorkScanResult> {
  const threadIds = [...input.threadTitles.keys()].slice(0, PROJECT_THREAD_LIMIT);
  const perThreadLimit = Math.floor(SCAN_MESSAGE_LIMIT / threadIds.length);
  const messages: StoredMessage[] = [];
  const cutTimestamps = new Set<number>();
  let scannedMessages = 0;
  let messageComplete = threadIds.length === input.threadTitles.size;

  for (const threadId of threadIds) {
    const page = await input.store.getByThreadBeforeBounded(
      threadId,
      Number.MAX_SAFE_INTEGER,
      perThreadLimit,
      undefined,
      input.userId,
      perThreadLimit,
      { includeQueuedCatMessages: true, artifactProjection: true },
    );
    messages.push(...page.messages);
    scannedMessages += page.scannedCount;
    messageComplete &&= page.exhausted;
    if (!page.exhausted && page.nextCursor) cutTimestamps.add(page.nextCursor.timestamp);
  }

  // Preserve the owner-global visibility boundary and withhold any timestamp group cut by a thread budget.
  return finishScan({
    messages: messages.filter(
      (message) => message.userId === input.userId && !cutTimestamps.has(getTimelineOrderTime(message)),
    ),
    boundaryPage: undefined,
    artifactLimit: SCAN_ARTIFACT_LIMIT,
    messageComplete,
    scannedMessages,
    threadTitles: input.threadTitles,
  });
}
