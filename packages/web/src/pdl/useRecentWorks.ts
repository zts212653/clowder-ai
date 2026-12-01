import type { GlobalArtifactsResponse } from '@cat-cafe/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorksSourceRefresh } from '@/hooks/useThreadArtifacts';
import type { ChatData } from './chat-models';
import { request } from './owner-api';
import { workKey } from './useReviewBindings';
import { workTopicWorksPageRequest } from './work-topic-models';

export interface RecentWorksOptions {
  /** WorkTopic (v1): read the topic's dual-track works instead of a project's. */
  readonly workTopicId?: string | null;
}

/** One rendered card of a topic works page (work, saved delivery, or merged). */
export interface RecentWorksCard {
  readonly id: string;
  readonly name: string;
  readonly kind: 'work' | 'delivery' | 'merged';
  readonly threadId?: string;
  readonly threadTitle?: string;
  readonly sourceProjectPath?: string;
  readonly sourceMessageId?: string;
  readonly sourceWorkContentRef?: string;
  /** Original artifact URL, when the Host exposes one. */
  readonly url?: string;
  /** Dedupe/ref key (`org/repo#123`, file path, …) that tells same-name works apart. */
  readonly ref?: string;
  /** Topic-relative path of an explicitly saved delivery. */
  readonly deliveryPath?: string;
  readonly createdAt?: number;
}

interface RawWorksCard {
  readonly kind: 'thread-work' | 'topic-delivery' | 'merged';
  readonly artifact?: {
    readonly name?: string;
    readonly sourceMessageId?: string | null;
    readonly threadId?: string;
    readonly threadTitle?: string;
    readonly sourceProjectPath?: string;
    readonly work?: { readonly contentRef: string };
    readonly url?: string;
    readonly ref?: string;
    readonly createdAt?: number;
  } & Record<string, unknown>;
  readonly delivery?: {
    readonly deliveryId: string;
    readonly title?: string;
    readonly mime?: string;
    readonly sourceThreadId?: string;
    readonly sourceMessageId?: string;
    readonly createdAt?: number;
    readonly target?: { readonly kind?: string; readonly relativePath?: string };
  };
}

interface WorksPageResponse {
  readonly artifacts: GlobalArtifactsResponse['artifacts'];
  readonly cards?: readonly RawWorksCard[];
  readonly nextCursor?: string;
}

type Artifacts = (GlobalArtifactsResponse['artifacts'][number] & { navigationId: string })[];

type ReadState = {
  /** Kept as `projectId` for the existing default-UI model contract. */
  projectId: string | null;
  load: string;
  artifacts: Artifacts;
  cards: RecentWorksCard[];
  cursor?: string;
  complete: boolean;
  /** Last user-visible recovery hint (e.g. a refreshed cursor). */
  notice: string;
};

const EMPTY_READ: ReadState = {
  projectId: null,
  load: 'loading',
  artifacts: [],
  cards: [],
  complete: true,
  notice: '',
};

/** The Host returns `cards` (works + saved deliveries); `artifacts` may be empty. */
function deliveryCard(delivery: NonNullable<RawWorksCard['delivery']>): RecentWorksCard[] {
  return [
    {
      id: `delivery:${delivery.deliveryId}`,
      name: delivery.title ?? '已保存交付',
      kind: 'delivery',
      ...(delivery.sourceThreadId ? { threadId: delivery.sourceThreadId } : {}),
      ...(delivery.sourceMessageId ? { sourceMessageId: delivery.sourceMessageId } : {}),
      ...(delivery.target?.relativePath ? { deliveryPath: delivery.target.relativePath } : {}),
      ...(delivery.createdAt ? { createdAt: delivery.createdAt } : {}),
    },
  ];
}

function artifactCard(
  kind: 'thread-work' | 'merged',
  artifact: NonNullable<RawWorksCard['artifact']>,
): RecentWorksCard[] {
  return [
    {
      id: workKey(artifact as never),
      name: artifact.name ?? '未命名作品',
      kind: kind === 'merged' ? 'merged' : 'work',
      ...(artifact.threadId ? { threadId: artifact.threadId } : {}),
      ...(artifact.threadTitle ? { threadTitle: artifact.threadTitle } : {}),
      ...(artifact.sourceProjectPath ? { sourceProjectPath: artifact.sourceProjectPath } : {}),
      ...(artifact.work?.contentRef ? { sourceWorkContentRef: artifact.work.contentRef } : {}),
      ...(artifact.sourceMessageId ? { sourceMessageId: artifact.sourceMessageId } : {}),
      ...(artifact.url ? { url: artifact.url } : {}),
      ...(artifact.ref ? { ref: artifact.ref } : {}),
      ...(artifact.createdAt ? { createdAt: artifact.createdAt } : {}),
    },
  ];
}

function projectCards(cards: readonly RawWorksCard[] | undefined): RecentWorksCard[] {
  if (!cards) return [];
  return cards.flatMap((card): RecentWorksCard[] => {
    if (card.kind === 'topic-delivery') return card.delivery ? deliveryCard(card.delivery) : [];
    return card.artifact ? artifactCard(card.kind, card.artifact) : [];
  });
}

const STALE_CURSOR_NOTICE = '主题成员或交付已变化，已刷新第一页，请重新加载更多。';

function appendWorksPage(current: ReadState, next: WorksPageResponse): ReadState {
  return {
    ...current,
    artifacts: [...current.artifacts, ...next.artifacts.map((work) => ({ ...work, navigationId: workKey(work) }))],
    cards: [...current.cards, ...projectCards(next.cards)],
    ...(next.nextCursor ? { cursor: next.nextCursor } : { cursor: undefined }),
    complete: next.nextCursor === undefined,
    notice: '',
  };
}

function staleCursorRecovery(current: ReadState): ReadState {
  return { ...current, cursor: undefined, notice: STALE_CURSOR_NOTICE };
}

function loadMoreErrorNotice(current: ReadState, error: unknown): ReadState {
  return { ...current, notice: error instanceof Error ? error.message : '加载更多失败' };
}
async function loadMore(input: {
  topicId: string | null;
  cursor?: string;
  setRead: (update: (current: ReadState) => ReadState) => void;
  refresh: () => void;
}): Promise<boolean> {
  if (!input.topicId || !input.cursor) return false;
  input.setRead((current) => ({ ...current, notice: '' }));
  try {
    const next = await request<WorksPageResponse>(workTopicWorksPageRequest(input.topicId, input.cursor));
    input.setRead((current) => appendWorksPage(current, next));
    return true;
  } catch (error) {
    // A stale cursor (membership or delivery ledger changed) is recoverable:
    // refresh the first page instead of leaving the user on a dead cursor.
    const stale = error && typeof error === 'object' && 'code' in error && error.code === 'CURSOR_SCOPE_CHANGED';
    input.setRead((current) => (stale ? staleCursorRecovery(current) : loadMoreErrorNotice(current, error)));
    if (stale) input.refresh();
    return false;
  }
}
/** The same recent-works reader feeds the new-conversation page and workbench home. */
export function useRecentWorks(
  data: ChatData | null,
  needed: boolean | number = false,
  options: RecentWorksOptions = {},
) {
  const topicId = options.workTopicId ?? null;
  // One scope key covers both modes so a topic switch never shows the previous
  // project's cards while the new read is in flight.
  const scopeKey = topicId
    ? `topic:${topicId}`
    : data === null
      ? null
      : data.threadId === 'default'
        ? data.newProjectId || null
        : data.threads.find((thread) => thread.id === data.threadId)?.projectPath;
  const [retryTick, setRetryTick] = useState(0);
  const readRef = useRef<() => void>(() => {});
  const sourceChanged = useCallback(() => readRef.current(), []);
  useWorksSourceRefresh(undefined, Boolean(needed), sourceChanged);
  const [read, setRead] = useState<ReadState>(EMPTY_READ);

  const runRead = useCallback((): (() => void) => {
    if (!needed || scopeKey === undefined) return () => {};
    const abort = new AbortController();
    const scope = topicId ?? scopeKey;
    setRead((current) =>
      current.projectId === scopeKey
        ? retryTick > 0
          ? { ...current, load: 'loading' }
          : current
        : { projectId: scopeKey, load: 'loading', artifacts: [], cards: [], complete: true, notice: '' },
    );
    const url = topicId
      ? workTopicWorksPageRequest(topicId)
      : `/api/artifacts?view=recent-works&limit=3${scope === null ? '' : `&projectId=${encodeURIComponent(scope)}`}`;
    void request<GlobalArtifactsResponse & WorksPageResponse>(url, { signal: abort.signal }).then(
      (result) => {
        if (abort.signal.aborted) return;
        const artifacts = result.artifacts.map((work) => ({ ...work, navigationId: workKey(work) }));
        const cards = projectCards(result.cards);
        setRead((current) => ({
          projectId: scopeKey,
          // A bounded read that stopped early still shows what it found; only an empty one cannot claim "none".
          load:
            artifacts.length || cards.length || result.nextCursor ? '' : result.complete === true ? 'empty' : 'error',
          artifacts,
          cards,
          ...(result.nextCursor ? { cursor: result.nextCursor } : {}),
          complete: result.complete === true,
          // A recovery notice survives this automatic refresh; the next user
          // action clears it, so the reason for the reset stays visible.
          notice: current.notice,
        }));
      },
      () => {
        if (!abort.signal.aborted)
          setRead((current) => ({
            projectId: scopeKey,
            load: 'error',
            artifacts: [],
            cards: [],
            complete: true,
            notice: current.notice,
          }));
      },
    );
    return () => abort.abort();
  }, [needed, scopeKey, topicId, retryTick]);

  readRef.current = () => {
    runRead();
  };
  useEffect(() => runRead(), [runRead]);

  const owners = useMemo(
    () => (read.projectId === scopeKey && read.load === '' ? read.artifacts : []),
    [read, scopeKey],
  );
  return {
    data: read,
    owners,
    action: async (name: string) => {
      if (name === 'cafeRwRetry') {
        // A state bump re-renders first, so the retry sees the CURRENT project or
        // topic even when the caller mutated its data object in place.
        setRead((current) => ({ ...current, notice: '' }));
        setRetryTick((tick) => tick + 1);
        return true;
      }
      if (name === 'cafeRwMore') {
        return loadMore({
          topicId,
          ...(read.cursor ? { cursor: read.cursor } : {}),
          setRead,
          refresh: () => {
            runRead();
          },
        });
      }
      return false;
    },
  };
}
