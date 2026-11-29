import type { Thread } from '../domains/cats/services/stores/ports/ThreadStore.js';
import type { SidebarPresence } from './sidebar-presence-projection.js';

export const DEFAULT_SIDEBAR_RECENT_LIMIT = 80;
export const DEFAULT_SIDEBAR_SEARCH_LIMIT = 200;
export const MAX_SIDEBAR_PAGE_LIMIT = 500;
export const MAX_SIDEBAR_IDS = 200;

export type HydratedSidebarThread = Thread & {
  unreadCount?: number;
  hasUserMention?: boolean;
};

export interface SidebarTabCounts {
  pinned: number;
  recent: number;
  project: number;
  system: number;
  favorites: number;
}

export interface SidebarMeta {
  totalCount: number;
  returnedCount: number;
  hasMore: boolean;
  nextOffset: number;
  tabCounts: SidebarTabCounts;
  uncategorizedCount: number;
  projectPaths: string[];
}

export interface SidebarProjectedRow {
  id: string;
  title: string | null;
  participants: Thread['participants'];
  pinned: boolean;
  favorited: boolean;
  labels?: string[];
  preferredCats?: Thread['preferredCats'];
  projectPath: string;
  lastActiveAt: number;
  systemKind?: Thread['systemKind'];
  isHubThread?: boolean;
  unreadCount: number;
  hasUserMention: boolean;
  presence: SidebarPresence;
  // Tiny legacy fields still read by non-sidebar Chat UI via chatStore.threads
  thinkingMode?: Thread['thinkingMode'];
  bubbleThinking?: Thread['bubbleThinking'];
  bubbleCli?: Thread['bubbleCli'];
  voiceMode?: Thread['voiceMode'];
  preferredWorkspaceMode?: Thread['preferredWorkspaceMode'];
  sessionImport?: Thread['sessionImport'];
  bootcampState?: Thread['bootcampState'];
  backlogItemId?: Thread['backlogItemId'];
  goal?: Thread['goal'];
  watcher?: Thread['watcher'];
  routingPolicy?: Thread['routingPolicy'];
  mentionActionabilityMode?: Thread['mentionActionabilityMode'];
  threadKind?: Thread['threadKind'];
  firstRunQuestState?: unknown;
}

export function isSystemSidebarThread(thread: Pick<Thread, 'id' | 'systemKind' | 'connectorHubState'>): boolean {
  return thread.id === 'default' || Boolean(thread.systemKind) || Boolean(thread.connectorHubState);
}

/** Deduplicated non-default project paths sorted by most recent thread activity descending. */
export function collectDistinctProjectPaths(
  threads: readonly Pick<Thread, 'projectPath' | 'lastActiveAt'>[],
): string[] {
  const activityByPath = new Map<string, number>();
  for (const thread of threads) {
    const path = thread.projectPath;
    if (!path || path === 'default') continue;
    const prev = activityByPath.get(path) ?? -1;
    if ((thread.lastActiveAt ?? 0) > prev) {
      activityByPath.set(path, thread.lastActiveAt ?? 0);
    }
  }
  return [...activityByPath.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([path]) => path);
}

/**
 * Exact server-side parity with frontend `matchesThreadSearch`:
 * complete feature numbers (`^f\d+$`) enforce word boundaries so `F311` does not match `F3110`.
 */
export function matchesSidebarSearchQuery(
  thread: Pick<Thread, 'id' | 'title' | 'projectPath'>,
  query: string,
): boolean {
  const trimmed = query.trim();
  const normalized = trimmed.toLowerCase();
  if (!normalized) return true;
  if (thread.id === trimmed || thread.id.toLowerCase() === normalized) return true;
  const fields = [thread.title ?? '', thread.projectPath ?? '', thread.id === 'default' ? '大厅' : '未命名对话'];
  if (/^f\d+$/.test(normalized)) {
    const featurePattern = new RegExp(`(^|[^a-z0-9])${normalized}(?![a-z0-9])`, 'i');
    return fields.some((field) => featurePattern.test(field));
  }
  return fields.some((field) => field.toLowerCase().includes(normalized));
}

const OPTIONAL_LEGACY_FIELDS = [
  'thinkingMode',
  'bubbleThinking',
  'bubbleCli',
  'voiceMode',
  'preferredWorkspaceMode',
  'sessionImport',
  'bootcampState',
  'backlogItemId',
  'goal',
  'watcher',
  'routingPolicy',
  'mentionActionabilityMode',
  'threadKind',
  'firstRunQuestState',
] as const;

/**
 * Narrow Sidebar DTO: keeps F297 C0-C10 + tiny legacy Chat UI fields while
 * stripping bulky audit/lineage/timestamp metadata not used by the Sidebar.
 */
export function projectSidebarThreadRow(
  thread: HydratedSidebarThread,
  presence?: SidebarPresence,
): SidebarProjectedRow {
  const isHubThread = thread.systemKind === 'connector_hub' || Boolean(thread.connectorHubState);
  const row: SidebarProjectedRow = {
    id: thread.id,
    title: thread.title ?? null,
    participants: thread.participants,
    pinned: thread.pinned === true,
    favorited: thread.favorited === true,
    projectPath: thread.projectPath,
    lastActiveAt: thread.lastActiveAt,
    unreadCount: thread.unreadCount ?? 0,
    hasUserMention: thread.hasUserMention === true,
    presence: presence ?? { status: 'idle' },
  };
  if (thread.labels && thread.labels.length > 0) row.labels = thread.labels;
  if (thread.preferredCats && thread.preferredCats.length > 0) row.preferredCats = thread.preferredCats;
  if (thread.systemKind) row.systemKind = thread.systemKind;
  if (isHubThread) row.isHubThread = true;
  const source = thread as unknown as Record<string, unknown>;
  const target = row as unknown as Record<string, unknown>;
  for (const field of OPTIONAL_LEGACY_FIELDS) {
    if (source[field] !== undefined) target[field] = source[field];
  }
  return row;
}

function computeSidebarTabCounts(threads: readonly HydratedSidebarThread[]): {
  tabCounts: SidebarTabCounts;
  uncategorizedCount: number;
} {
  let pinned = 0;
  let recent = 0;
  let project = 0;
  let system = 0;
  let favorites = 0;
  let uncategorizedCount = 0;

  for (const thread of threads) {
    const isSystem = isSystemSidebarThread(thread);
    if (isSystem) system += 1;
    if (thread.id === 'default') continue;

    if (thread.pinned === true) pinned += 1;
    if (thread.favorited === true) favorites += 1;
    if (thread.pinned === true || !isSystem) recent += 1;
    if (!isSystem) project += 1;
    if (!thread.labels || thread.labels.length === 0) uncategorizedCount += 1;
  }

  return {
    tabCounts: { pinned, recent, project, system, favorites },
    uncategorizedCount,
  };
}

export interface SelectSidebarWindowOptions {
  scope?: 'initial' | 'all';
  limit?: number;
  offset?: number;
  includeThreadId?: string;
  includeIds?: ReadonlySet<string>;
}

export function selectSidebarWindow(
  threads: readonly HydratedSidebarThread[],
  presenceByThread: ReadonlyMap<string, SidebarPresence> | undefined,
  options: SelectSidebarWindowOptions = {},
): { threads: SidebarProjectedRow[]; sidebarMeta: SidebarMeta } {
  const { tabCounts, uncategorizedCount } = computeSidebarTabCounts(threads);
  const projectPaths = collectDistinctProjectPaths(threads);
  const scope = options.scope ?? 'initial';
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.min(MAX_SIDEBAR_PAGE_LIMIT, Math.max(1, options.limit ?? DEFAULT_SIDEBAR_RECENT_LIMIT));

  if (scope === 'all') {
    const allProjected = threads.map((thread) => projectSidebarThreadRow(thread, presenceByThread?.get(thread.id)));
    return {
      threads: allProjected,
      sidebarMeta: {
        totalCount: threads.length,
        returnedCount: allProjected.length,
        hasMore: false,
        nextOffset: allProjected.length,
        tabCounts,
        uncategorizedCount,
        projectPaths,
      },
    };
  }

  const priority: HydratedSidebarThread[] = [];
  const regular: HydratedSidebarThread[] = [];

  for (const thread of threads) {
    const presence = presenceByThread?.get(thread.id);
    const isPriority =
      thread.pinned === true ||
      (thread.unreadCount ?? 0) > 0 ||
      thread.hasUserMention === true ||
      (presence !== undefined && presence.status !== 'idle') ||
      isSystemSidebarThread(thread) ||
      thread.favorited === true ||
      (options.includeThreadId !== undefined && thread.id === options.includeThreadId) ||
      Boolean(options.includeIds?.has(thread.id));

    if (isPriority) {
      priority.push(thread);
    } else {
      regular.push(thread);
    }
  }

  regular.sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || a.id.localeCompare(b.id));

  const pageSlice = regular.slice(offset, offset + limit);
  const selected = offset > 0 ? pageSlice : [...priority, ...pageSlice];
  const nextOffset = offset + pageSlice.length;
  const hasMore = nextOffset < regular.length;

  return {
    threads: selected.map((thread) => projectSidebarThreadRow(thread, presenceByThread?.get(thread.id))),
    sidebarMeta: {
      totalCount: threads.length,
      returnedCount: selected.length,
      hasMore,
      nextOffset,
      tabCounts,
      uncategorizedCount,
      projectPaths,
    },
  };
}
