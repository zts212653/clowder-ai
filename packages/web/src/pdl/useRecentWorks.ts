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
  readonly sourceMessageId?: string;
}

interface RawWorksCard {
  readonly kind: 'thread-work' | 'topic-delivery' | 'merged';
  readonly artifact?: { readonly name?: string; readonly sourceMessageId?: string | null } & Record<string, unknown>;
  readonly delivery?: {
    readonly deliveryId: string;
    readonly title?: string;
    readonly sourceThreadId?: string;
    readonly sourceMessageId?: string;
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
};

const EMPTY_READ: ReadState = { projectId: null, load: 'loading', artifacts: [], cards: [], complete: true };

/** The Host returns `cards` (works + saved deliveries); `artifacts` may be empty. */
function deliveryCard(delivery: NonNullable<RawWorksCard['delivery']>): RecentWorksCard[] {
  return [
    {
      id: `delivery:${delivery.deliveryId}`,
      name: delivery.title ?? '已保存交付',
      kind: 'delivery',
      ...(delivery.sourceThreadId ? { threadId: delivery.sourceThreadId } : {}),
      ...(delivery.sourceMessageId ? { sourceMessageId: delivery.sourceMessageId } : {}),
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
      ...(artifact.sourceMessageId ? { sourceMessageId: artifact.sourceMessageId } : {}),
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
        : { projectId: scopeKey, load: 'loading', artifacts: [], cards: [], complete: true },
    );
    const url = topicId
      ? workTopicWorksPageRequest(topicId)
      : `/api/artifacts?view=recent-works&limit=3${scope === null ? '' : `&projectId=${encodeURIComponent(scope)}`}`;
    void request<GlobalArtifactsResponse & WorksPageResponse>(url, { signal: abort.signal }).then(
      (result) => {
        if (abort.signal.aborted) return;
        const artifacts = result.artifacts.map((work) => ({ ...work, navigationId: workKey(work) }));
        const cards = projectCards(result.cards);
        setRead({
          projectId: scopeKey,
          // A bounded read that stopped early still shows what it found; only an empty one cannot claim "none".
          load:
            artifacts.length || cards.length || result.nextCursor ? '' : result.complete === true ? 'empty' : 'error',
          artifacts,
          cards,
          ...(result.nextCursor ? { cursor: result.nextCursor } : {}),
          complete: result.complete === true,
        });
      },
      () => {
        if (!abort.signal.aborted)
          setRead({ projectId: scopeKey, load: 'error', artifacts: [], cards: [], complete: true });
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
        setRetryTick((tick) => tick + 1);
        return true;
      }
      if (name === 'cafeRwMore') {
        if (!topicId || !read.cursor) return false;
        const next = await request<WorksPageResponse>(workTopicWorksPageRequest(topicId, read.cursor));
        setRead((current) => ({
          ...current,
          artifacts: [
            ...current.artifacts,
            ...next.artifacts.map((work) => ({ ...work, navigationId: workKey(work) })),
          ],
          cards: [...current.cards, ...projectCards(next.cards)],
          ...(next.nextCursor ? { cursor: next.nextCursor } : { cursor: undefined }),
          complete: next.nextCursor === undefined,
        }));
        return true;
      }
      return false;
    },
  };
}
