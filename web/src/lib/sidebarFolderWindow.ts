export const FOLDER_TOPIC_INITIAL_LIMIT = 10;
export const FOLDER_TOPIC_EXPAND_STEP = 20;
export const FOLDER_TOPIC_TAIL_GRACE = 2;
export const FLAT_TOPIC_INITIAL_LIMIT = 40;
export const FLAT_TOPIC_EXPAND_STEP = 60;

export interface FolderVisibleWindow<T> {
  items: T[];
  hiddenItemCount: number;
  hiddenTopicCount: number;
  nextStepCount: number;
  canCollapse: boolean;
}

export interface FlatVisibleWindow<T> extends FolderVisibleWindow<T> {
  effectiveBaseLimit: number;
}

export function flatListLimitKey(archivedOnly: boolean): string {
  return archivedOnly ? "flat:archived" : "flat:active";
}

export function findFlatListTopicIndex(
  units: readonly { allTopicIds: readonly string[] }[],
  regularItems: readonly { id: string }[],
  useTopicTree: boolean,
  targetId: string,
): number {
  if (useTopicTree) {
    return units.findIndex((u) => u.allTopicIds.includes(targetId));
  }
  return regularItems.findIndex((t) => t.id === targetId);
}

/**
 * Computes a bounded flat/tree sidebar window while always keeping `activeIndex` visible
 * via pure derivation instead of mutating manual expand state. Switching back to a recent
 * topic immediately releases any temporary auto-expansion.
 */
export function computeFlatSidebarWindow<T>(
  items: readonly T[],
  opts: {
    disabled?: boolean;
    manualLimit?: number;
    activeIndex?: number;
    countItem?: (item: T) => number;
    initialLimit?: number;
    expandStep?: number;
    tailGrace?: number;
  } = {},
): FlatVisibleWindow<T> {
  const initialLimit = Math.max(1, opts.initialLimit ?? FLAT_TOPIC_INITIAL_LIMIT);
  const activeMinLimit =
    opts.activeIndex !== undefined && opts.activeIndex >= initialLimit
      ? opts.activeIndex + 1
      : initialLimit;
  const effectiveLimit = Math.max(opts.manualLimit ?? initialLimit, activeMinLimit);
  const win = computeFolderVisibleWindow(items, {
    disabled: opts.disabled,
    expandedLimit: effectiveLimit,
    countItem: opts.countItem,
    initialLimit,
    expandStep: opts.expandStep ?? FLAT_TOPIC_EXPAND_STEP,
    tailGrace: opts.tailGrace,
  });
  return {
    ...win,
    effectiveBaseLimit: activeMinLimit,
    canCollapse: win.canCollapse && Boolean(opts.manualLimit && opts.manualLimit > activeMinLimit),
  };
}

export function projectFolderLimitKey(projectId: string): string {
  return `project:${projectId}`;
}

export function sectionFolderLimitKey(projectId: string, sectionName: string): string {
  return `section:${projectId}::${sectionName}`;
}

/**
 * Clears in-memory folder display limits when a project or section folder is collapsed
 * so re-expanding starts fresh from the default initial window.
 */
export function clearFolderDisplayLimitsForKey(
  prev: Record<string, number>,
  collapsedKey: string,
): Record<string, number> {
  const projKey = projectFolderLimitKey(collapsedKey);
  const exactSectionKey = `section:${collapsedKey}`;
  const childSectionPrefix = `section:${collapsedKey}::`;
  let changed = false;
  const next: Record<string, number> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (k === projKey || k === exactSectionKey || k.startsWith(childSectionPrefix)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : prev;
}

export function computeNextFolderDisplayLimit(
  currentLimit: number | undefined,
  initialLimit = FOLDER_TOPIC_INITIAL_LIMIT,
  expandStep = FOLDER_TOPIC_EXPAND_STEP,
): number {
  const base = Math.max(initialLimit, currentLimit ?? initialLimit);
  return base + Math.max(1, expandStep);
}

/**
 * Slices a folder's topic list (project ungrouped units or manual section topics)
 * to a bounded visible window. Disabled during search/filter, and absorbs tiny tails
 * (<= tailGrace) so a single extra topic never gets hidden behind a "Show more" row.
 */
export function computeFolderVisibleWindow<T>(
  items: readonly T[],
  opts?: {
    disabled?: boolean;
    expandedLimit?: number;
    countItem?: (item: T) => number;
    initialLimit?: number;
    expandStep?: number;
    tailGrace?: number;
  },
): FolderVisibleWindow<T> {
  const initialLimit = Math.max(1, opts?.initialLimit ?? FOLDER_TOPIC_INITIAL_LIMIT);
  const expandStep = Math.max(1, opts?.expandStep ?? FOLDER_TOPIC_EXPAND_STEP);
  const tailGrace = Math.max(0, opts?.tailGrace ?? FOLDER_TOPIC_TAIL_GRACE);

  if (opts?.disabled || items.length <= initialLimit + tailGrace) {
    return {
      items: [...items],
      hiddenItemCount: 0,
      hiddenTopicCount: 0,
      nextStepCount: 0,
      canCollapse: false,
    };
  }

  const requested = Math.max(initialLimit, opts?.expandedLimit ?? initialLimit);
  const visibleCount =
    items.length - requested <= tailGrace ? items.length : Math.min(items.length, requested);
  const visibleItems = items.slice(0, visibleCount);
  const hiddenItems = items.slice(visibleCount);
  const hiddenItemCount = hiddenItems.length;
  const countItem = opts?.countItem;
  const hiddenTopicCount = countItem
    ? hiddenItems.reduce((sum, item) => sum + countItem(item), 0)
    : hiddenItemCount;
  const nextVisibleCount =
    hiddenItemCount === 0
      ? visibleCount
      : hiddenItemCount - expandStep <= tailGrace
        ? items.length
        : Math.min(items.length, visibleCount + expandStep);
  const nextStepItems = items.slice(visibleCount, nextVisibleCount);
  const nextStepCount = countItem
    ? nextStepItems.reduce((sum, item) => sum + countItem(item), 0)
    : nextStepItems.length;

  return {
    items: visibleItems,
    hiddenItemCount,
    hiddenTopicCount,
    nextStepCount,
    canCollapse: visibleCount > initialLimit,
  };
}
