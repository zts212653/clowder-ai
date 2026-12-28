import type {
  MessageSearchHit,
  SearchResult,
  Topic,
  TopicSearchHit,
  WorkSearchHit,
} from "./api/topicsTypes";

export const SEARCH_GROUPED_LIMIT = 30;
export const SEARCH_DRILL_LIMIT = 50;
export const SEARCH_RECENT_LIMIT = 6;

export interface SearchDrillTopic {
  id: string;
  title: string;
  hitCount?: number;
  hitCountQuery?: string;
}

export function formatDrillCountLabel(
  drill: SearchDrillTopic,
  trimmedQuery: string,
  loadedCount: number,
  hasMore: boolean,
): string {
  if (drill.hitCount && drill.hitCountQuery === trimmedQuery && drill.hitCount > loadedCount) {
    return `${loadedCount}/${drill.hitCount}`;
  }
  return hasMore ? `${loadedCount}+` : String(loadedCount);
}

export type FlatSearchItem =
  | { kind: "topic"; key: string; hit: TopicSearchHit }
  | { kind: "message"; key: string; hit: MessageSearchHit }
  | { kind: "work"; key: string; hit: WorkSearchHit };

export function buildSearchScopeKey(
  query: string,
  projectId: string,
  archivedOnly: boolean,
  drillTopicId: string,
): string {
  return JSON.stringify([query.trim(), projectId, archivedOnly, drillTopicId]);
}

export function mergePaginatedMessages(
  prev: MessageSearchHit[],
  next: MessageSearchHit[],
): MessageSearchHit[] {
  if (next.length === 0) return prev;
  const seen = new Set<string>();
  const out: MessageSearchHit[] = [];
  for (const msg of prev) {
    if (seen.has(msg.messageId)) continue;
    seen.add(msg.messageId);
    out.push(msg);
  }
  for (const msg of next) {
    if (seen.has(msg.messageId)) continue;
    seen.add(msg.messageId);
    out.push(msg);
  }
  return out;
}

function topicToSearchHit(t: Topic): TopicSearchHit {
  return {
    topicId: t.id,
    title: t.title,
    status: t.status,
    archived: Boolean(t.archived),
    projects: t.projects,
    updatedAt: t.archived ? t.archivedAt || t.updatedAt : t.updatedAt,
  };
}

function sortTimestamp(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

export function buildSearchDisplayItems(
  query: string,
  archivedOnly: boolean,
  archivedTopics: Topic[],
  result: SearchResult,
  inDrillMode: boolean,
  recentTopics: readonly Topic[] = [],
  projectId = "",
) {
  const trimmed = query.trim();
  const displayTopics: TopicSearchHit[] = inDrillMode
    ? []
    : trimmed
      ? result.topics
      : archivedOnly
        ? archivedTopics.map(topicToSearchHit)
        : recentTopics
            .filter((t) => !t.archived && (!projectId || t.projects?.some((p) => p.id === projectId)))
            .slice()
            .sort((a, b) => sortTimestamp(b.updatedAt) - sortTimestamp(a.updatedAt))
            .slice(0, SEARCH_RECENT_LIMIT)
            .map(topicToSearchHit);
  const works: WorkSearchHit[] = inDrillMode || !trimmed ? [] : result.works ?? [];
  const messages: MessageSearchHit[] = trimmed ? result.messages : [];
  const items: FlatSearchItem[] = [
    ...displayTopics.map((hit): FlatSearchItem => ({ kind: "topic", key: `t-${hit.topicId}`, hit })),
    ...messages.map((hit): FlatSearchItem => ({ kind: "message", key: `m-${hit.messageId}`, hit })),
    ...works.map((hit): FlatSearchItem => ({ kind: "work", key: `w-${hit.workId}`, hit })),
  ];
  return { displayTopics, messages, works, items };
}

export function resolveSearchKeyAction(params: {
  key: string;
  composing: boolean;
  hasItems: boolean;
  inDrillMode: boolean;
  targetIsInteractive: boolean;
  queryEmpty?: boolean;
  targetIsInput?: boolean;
}): "ignore" | "drill_back" | "close" | "next" | "prev" | "open" {
  if (params.composing) return "ignore";
  if (params.key === "Escape") return params.inDrillMode ? "drill_back" : "close";
  if (params.key === "Backspace" && params.inDrillMode && params.queryEmpty && params.targetIsInput) {
    return "drill_back";
  }
  if (params.key === "ArrowDown" && params.hasItems) return "next";
  if (params.key === "ArrowUp" && params.hasItems) return "prev";
  if (params.key === "Enter" && params.hasItems && !params.targetIsInteractive) return "open";
  return "ignore";
}
