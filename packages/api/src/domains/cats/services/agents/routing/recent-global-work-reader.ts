import type { GlobalArtifactDTO } from '@cat-cafe/shared';
import { projectRecentWorks } from '@cat-cafe/shared/recent-works';
import { workspaceDeliveryLinks } from '../../../../workspace/workspace-link-artifacts.js';
import type { BoundedOwnerMessagePage, IMessageStore, StoredMessage } from '../../stores/ports/MessageStore.js';
import { getTimelineOrderTime, isThreadMessageVisibleToViewer } from '../../stores/visibility.js';
import { projectRecentMessageArtifactPage, type WorkspaceLinkArtifactReader } from './thread-artifacts-aggregator.js';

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

export interface RecentWorkHistoryBatch {
  messages: readonly StoredMessage[];
  oldestTime: number;
  endsTimelineGroup: boolean;
}

export interface RecentGlobalWorkScanResult {
  artifacts: GlobalArtifactDTO[];
  messages: readonly StoredMessage[];
  unprojectedSourceIds: string[];
  projectedSourceUrls: Map<string, string[]>;
  complete: boolean;
  scannedMessages: number;
}

async function projectPage(
  messages: readonly StoredMessage[],
  threadTitles: ReadonlyMap<string, string>,
  limit: number,
  readLinked?: WorkspaceLinkArtifactReader,
) {
  let artifacts: GlobalArtifactDTO[] = [];
  const unprojectedSourceIds: string[] = [];
  const projectedSourceUrls = new Map<string, string[]>();
  const linkedByMessage = new Map<
    StoredMessage,
    ReturnType<WorkspaceLinkArtifactReader> extends Promise<infer R> ? R : never
  >();
  if (readLinked) {
    const eligible = messages.filter((message) => threadTitles.has(message.threadId));
    for (let index = 0; index < eligible.length; index += 12) {
      const batch = eligible.slice(index, index + 12);
      const resolved = await Promise.all(batch.map((message) => readLinked(message)));
      batch.forEach((message, batchIndex) => {
        linkedByMessage.set(message, resolved[batchIndex]!);
      });
    }
  }
  let total = 0;
  for (const message of messages) {
    const threadTitle = threadTitles.get(message.threadId);
    if (!threadTitle) continue;
    const page = projectRecentMessageArtifactPage(message, limit);
    const linked = linkedByMessage.get(message) ?? [];
    const published = [...page.artifacts, ...linked];
    // Keep per-message evidence before the global projection can hide sibling works.
    const urls = published.flatMap(({ url }) => (url ? [url] : []));
    if (
      message.extra?.systemKind !== 'content_modification_receipt' &&
      page.total === page.artifacts.length &&
      urls.length === published.length
    ) {
      if (urls.length) projectedSourceUrls.set(message.id, urls);
      else unprojectedSourceIds.push(message.id);
    }
    total += page.total + linked.length;
    if (published.length) {
      artifacts = projectRecentWorks(
        [...artifacts, ...published.map((artifact) => ({ ...artifact, threadId: message.threadId, threadTitle }))],
        'unavailable',
        limit,
      );
    }
  }
  return { artifacts, unprojectedSourceIds, projectedSourceUrls, complete: total <= limit };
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

async function finishScan(input: {
  messages: readonly StoredMessage[];
  boundaryPage: BoundedOwnerMessagePage | undefined;
  threadTitles: ReadonlyMap<string, string>;
  readLinked?: WorkspaceLinkArtifactReader;
  artifactLimit: number;
  messageComplete: boolean;
  scannedMessages: number;
}): Promise<RecentGlobalWorkScanResult> {
  const canonicalMessages = input.boundaryPage
    ? canonicalMessagesAtBoundary(input.messages, input.boundaryPage)
    : input.messages;
  const projection = await projectPage(canonicalMessages, input.threadTitles, input.artifactLimit, input.readLinked);
  return {
    artifacts: projection.artifacts,
    unprojectedSourceIds: projection.unprojectedSourceIds,
    projectedSourceUrls: projection.projectedSourceUrls,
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
  readLinked?: WorkspaceLinkArtifactReader;
  limit: number;
  pageSize?: number;
  messageLimit?: number;
  artifactLimit?: number;
}): Promise<RecentGlobalWorkScanResult> {
  const pageSize = Math.max(1, Math.floor(input.pageSize ?? SCAN_PAGE_SIZE));
  const messageLimit = Math.max(1, Math.floor(input.messageLimit ?? SCAN_MESSAGE_LIMIT));
  const artifactLimit = Math.min(
    SCAN_ARTIFACT_LIMIT,
    Math.max(input.limit, Math.floor(input.artifactLimit ?? SCAN_ARTIFACT_LIMIT)),
  );
  const scannedVisibleMessages: StoredMessage[] = [];
  let scannedMessages = 0;
  let cursorTime = Number.MAX_SAFE_INTEGER;
  let cursorId: string | undefined;
  let boundaryPage: BoundedOwnerMessagePage | undefined;
  let messageComplete = false;
  // A caller that only needs a small window can stop at a complete timeline boundary once the
  // newest window already yields the requested number of families. Without this, a limit=3
  // homepage scan reads the whole 512-message budget (hundreds of ms of Redis + projection).
  const earlyStopBudget = artifactLimit < SCAN_ARTIFACT_LIMIT ? artifactLimit : 0;

  while (scannedMessages < messageLimit) {
    const readLimit = Math.min(pageSize, messageLimit - scannedMessages);
    const page = await input.store.getOwnerBeforeBounded(input.userId, cursorTime, readLimit, cursorId, readLimit, {
      includeQueuedCatMessages: true,
      artifactProjection: input.readLinked ? 'with-content' : true,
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
    if (earlyStopBudget > 0 && page.oldestTimelineGroupComplete) {
      const preview = await projectPage(
        scannedVisibleMessages,
        input.threadTitles,
        earlyStopBudget,
        input.readLinked,
      );
      if (preview.artifacts.length >= earlyStopBudget) break;
    }
  }

  return finishScan({
    messages: scannedVisibleMessages,
    boundaryPage,
    threadTitles: input.threadTitles,
    readLinked: input.readLinked,
    artifactLimit,
    messageComplete,
    scannedMessages,
  });
}

/** Reauthorize remembered candidate messages against the current thread and viewer snapshots. */
export async function mergeRecentWorkHistory(input: {
  recent: RecentGlobalWorkScanResult;
  history: { messages: readonly StoredMessage[]; complete: boolean };
  userId: string;
  threadTitles: ReadonlyMap<string, string>;
  readLinked?: WorkspaceLinkArtifactReader;
}) {
  const { recent, history, userId, threadTitles, readLinked } = input;
  const known = new Set(recent.messages.map((message) => message.id));
  const visible = history.messages.filter((message) => {
    if (
      known.has(message.id) ||
      !threadTitles.has(message.threadId) ||
      !isThreadMessageVisibleToViewer(message, userId)
    )
      return false;
    known.add(message.id);
    return true;
  });
  const projection = await projectPage(visible, threadTitles, SCAN_ARTIFACT_LIMIT, readLinked);
  return {
    artifacts: projectRecentWorks([...recent.artifacts, ...projection.artifacts], 'unavailable', SCAN_ARTIFACT_LIMIT),
    messages: [...recent.messages, ...visible],
    unprojectedSourceIds: [...recent.unprojectedSourceIds, ...projection.unprojectedSourceIds],
    projectedSourceUrls: new Map([...recent.projectedSourceUrls, ...projection.projectedSourceUrls]),
    complete:
      history.complete &&
      projection.complete &&
      recent.artifacts.length + projection.artifacts.length <= SCAN_ARTIFACT_LIMIT,
    scannedMessages: recent.scannedMessages,
  };
}

/** Share the raw-message budget across the most active authorized project threads. */
export async function collectRecentProjectWorkCandidates(input: {
  store: Pick<IMessageStore, 'getByThreadBeforeBounded'>;
  userId: string;
  threadTitles: ReadonlyMap<string, string>;
  readLinked?: WorkspaceLinkArtifactReader;
}): Promise<RecentGlobalWorkScanResult> {
  const threadIds = [...input.threadTitles.keys()].slice(0, PROJECT_THREAD_LIMIT);
  const perThreadLimit = Math.floor(SCAN_MESSAGE_LIMIT / Math.max(1, threadIds.length));
  const messages: StoredMessage[] = [];
  const cutTimestamps = new Set<number>();
  let scannedMessages = 0;
  let messageComplete = threadIds.length === input.threadTitles.size;

  // Read only the selected project's indexes; batch independent thread windows without flooding Redis.
  for (let index = 0; index < threadIds.length; index += 4) {
    const pages = await Promise.all(
      threadIds
        .slice(index, index + 4)
        .map((threadId) =>
          input.store.getByThreadBeforeBounded(
            threadId,
            Number.MAX_SAFE_INTEGER,
            perThreadLimit,
            undefined,
            input.userId,
            perThreadLimit,
            { includeQueuedCatMessages: true, artifactProjection: input.readLinked ? 'with-content' : true },
          ),
        ),
    );
    for (const page of pages) {
      messages.push(...page.messages);
      scannedMessages += page.scannedCount;
      messageComplete &&= page.exhausted;
      if (!page.exhausted && page.nextCursor) cutTimestamps.add(page.nextCursor.timestamp);
    }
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
    readLinked: input.readLinked,
  });
}
