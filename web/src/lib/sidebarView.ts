import type { Project, Topic } from "./api";
import { formatLocaleTag, tr } from "./i18n.ts";
import {
  compareActivityTimestampsDesc,
  compareTopicsBySort,
  getTopicActivityTimestamp,
  type TopicSortBy,
} from "./topicFilter.ts";
import {
  appendAttachedHiddenSubtopics,
  buildSidebarTreeRows,
  indexHiddenSubtopics,
  sidebarAnchorId,
  type BuildSidebarTreeOptions,
  type BuiltSidebarTree,
  type SidebarTopUnit,
} from "./topicTree.ts";
import {
  projectFolderLimitKey,
  sectionFolderLimitKey,
} from "./sidebarFolderWindow.ts";

export {
  clearFolderDisplayLimitsForKey,
  computeFolderVisibleWindow,
  computeNextFolderDisplayLimit,
  FOLDER_TOPIC_EXPAND_STEP,
  FOLDER_TOPIC_INITIAL_LIMIT,
  FOLDER_TOPIC_TAIL_GRACE,
  projectFolderLimitKey,
  sectionFolderLimitKey,
  type FolderVisibleWindow,
} from "./sidebarFolderWindow.ts";

export type TopicGroupBy = "none" | "project";

export interface SidebarViewPrefs {
  groupBy: TopicGroupBy;
  sortBy: TopicSortBy;
  showHiddenSubtopics: boolean;
}

export const DEFAULT_SIDEBAR_VIEW_PREFS: SidebarViewPrefs = {
  groupBy: "none",
  sortBy: "activity",
  showHiddenSubtopics: false,
};

export const NO_PROJECT_GROUP_ID = "__none__";
export const PROJECT_GROUP_MAX_NEST_DEPTH = 1;

export const SIDEBAR_VIEW_MENU_WIDTH = 244;
export const SIDEBAR_VIEW_SUBMENU_WIDTH = 152;
const SIDEBAR_VIEW_SUBMENU_GAP = 6;
const SIDEBAR_VIEW_POPOVER_GAP = 6;
const SIDEBAR_VIEW_MARGIN_X = 8;
const SIDEBAR_VIEW_MARGIN_Y = 12;

export interface SidebarViewMenuAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface SidebarViewMenuPosition {
  left: number;
  top: number;
  flipSubLeft: boolean;
  subBelow: boolean;
}

/**
 * Anchors the sidebar view/filter popover directly beneath its trigger button
 * (right-aligned to the trigger so downward pointer motion lands on the
 * right-hand controls and cascading submenus). On sidebars narrower than the
 * popover, keeps the left edge aligned to the sidebar so it stays beneath the
 * trigger without covering the left NavRail.
 */
export function computeSidebarViewMenuPosition(
  anchor: SidebarViewMenuAnchorRect,
  opts: {
    menuWidth?: number;
    menuHeight?: number;
    sidebarLeft?: number | null;
    viewportWidth: number;
    viewportHeight: number;
  },
): SidebarViewMenuPosition {
  const vw = Math.max(1, Math.round(opts.viewportWidth));
  const vh = Math.max(1, Math.round(opts.viewportHeight));
  const menuWidth =
    opts.menuWidth && opts.menuWidth > 0 ? opts.menuWidth : SIDEBAR_VIEW_MENU_WIDTH;
  const menuHeight =
    opts.menuHeight && opts.menuHeight > 0 ? opts.menuHeight : 180;

  const maxLeft = Math.max(SIDEBAR_VIEW_MARGIN_X, vw - menuWidth - SIDEBAR_VIEW_MARGIN_X);
  const minLeft =
    typeof opts.sidebarLeft === "number" && Number.isFinite(opts.sidebarLeft)
      ? Math.max(SIDEBAR_VIEW_MARGIN_X, Math.min(Math.round(opts.sidebarLeft), maxLeft))
      : SIDEBAR_VIEW_MARGIN_X;

  const preferredLeft = Math.round(anchor.right - menuWidth);
  const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft));

  const maxTop = Math.max(SIDEBAR_VIEW_MARGIN_Y, vh - menuHeight - SIDEBAR_VIEW_MARGIN_Y);
  const preferredTop = Math.round(anchor.bottom + SIDEBAR_VIEW_POPOVER_GAP);
  const top = Math.max(SIDEBAR_VIEW_MARGIN_Y, Math.min(preferredTop, maxTop));

  const submenuFootprint = SIDEBAR_VIEW_SUBMENU_GAP + SIDEBAR_VIEW_SUBMENU_WIDTH;
  const rightSpace = vw - SIDEBAR_VIEW_MARGIN_X - (left + menuWidth);
  const leftSpace = left - SIDEBAR_VIEW_MARGIN_X;
  const flipSubLeft = rightSpace < submenuFootprint && leftSpace >= submenuFootprint;

  const subBelow = rightSpace < submenuFootprint && !flipSubLeft;
  return { left, top, flipSubLeft, subBelow };
}

const VIEW_PREFS_STORAGE_KEY = "clowder.sidebarViewPrefs.v1";
const PROJECT_ORDER_STORAGE_KEY = "clowder.sidebarProjectOrder.v1";
const COLLAPSED_PROJECTS_STORAGE_KEY = "clowder.collapsedProjectIds.v1";

export function readSidebarViewPrefs(): SidebarViewPrefs {
  try {
    const raw = window.localStorage.getItem(VIEW_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_VIEW_PREFS;
    const parsed = JSON.parse(raw) as Partial<SidebarViewPrefs>;
    const groupBy: TopicGroupBy = parsed.groupBy === "project" ? "project" : "none";
    const sortBy: TopicSortBy =
      parsed.sortBy === "created" || parsed.sortBy === "manual" ? parsed.sortBy : "activity";
    return { groupBy, sortBy, showHiddenSubtopics: Boolean(parsed.showHiddenSubtopics) };
  } catch {
    return DEFAULT_SIDEBAR_VIEW_PREFS;
  }
}

export function writeSidebarViewPrefs(prefs: SidebarViewPrefs): void {
  try {
    window.localStorage.setItem(VIEW_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export function readSidebarProjectOrder(): string[] {
  try {
    const raw = window.localStorage.getItem(PROJECT_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && x.trim() !== "")
      : [];
  } catch {
    return [];
  }
}

export function writeSidebarProjectOrder(order: string[]): void {
  try {
    window.localStorage.setItem(PROJECT_ORDER_STORAGE_KEY, JSON.stringify(order));
  } catch {
    // ignore
  }
}

export function readCollapsedProjectIds(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function writeCollapsedProjectIds(map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

/**
 * Every topic belongs to at most one primary project group (its first attached project),
 * preventing duplicate rows when a topic spans multiple repositories.
 */
export function getPrimaryProjectId(topic: Topic): string {
  return topic.projects.length > 0 && topic.projects[0]?.id
    ? topic.projects[0].id
    : NO_PROJECT_GROUP_ID;
}

export function freeTopicProject(topicGroups: string[] = []): Project {
  return { id: NO_PROJECT_GROUP_ID, name: tr("自由话题", "Free Topics"), path: "", createdAt: "", topicGroups };
}

export function applyProjectGroupToTopics(
  list: Topic[],
  project: Project,
  changes: Map<string, string | undefined>,
): Topic[] {
  return list.map((t) =>
    getPrimaryProjectId(t) === project.id
      ? { ...t, projects: project.id === NO_PROJECT_GROUP_ID ? t.projects : [project, ...t.projects.slice(1)], groupName: changes.get(t.id) ?? t.groupName }
      : t,
  );
}

export interface FolderTopicIndicators {
  hasWorking: boolean;
  hasUrgent: boolean;
  unreadCount: number;
  unreadTopicCount: number;
  unreadTopicIds: string[];
}

export interface FolderUnreadSummary {
  unreadCount: number;
  unreadTopicCount: number;
  unreadTopicIds: string[];
}

export interface SidebarProjectSection extends FolderTopicIndicators {
  name: string;
  topics: Topic[];
  tree: BuiltSidebarTree;
  pinnedCount: number;
  firstPinnedTopicId?: string;
}

export interface SidebarProjectGroup extends FolderTopicIndicators {
  id: string;
  name: string;
  count: number;
  pinnedCount: number;
  ungroupedPinnedCount: number;
  firstPinnedTopicId?: string;
  firstUngroupedPinnedTopicId?: string;
  hasActiveTopic: boolean;
  latestActivity: string;
  latestCreatedAt: string;
  collapsed: boolean;
  project?: Topic["projects"][number];
  sections: SidebarProjectSection[];
  tree: BuiltSidebarTree;
}

export interface BuildProjectGroupsOptions
  extends Pick<BuildSidebarTreeOptions, "hiddenSubtopics" | "defaultCollapsedHidden" | "expandedHiddenParentIds"> {
  sortBy: TopicSortBy;
  projectOrder: string[];
  projects?: Topic["projects"];
  pinnedTopics?: Topic[];
  hideEmpty?: boolean;
  collapsedProjectIds: Record<string, boolean>;
  collapsedParentIds: Record<string, boolean>;
  activeTopicId?: string | null;
  unreadExcludeTopicId?: string | null;
}

function summarizeFolderTopicIndicators(
  topics: Topic[],
  unreadExcludeTopicId?: string | null,
): FolderTopicIndicators {
  let hasWorking = false;
  let hasUrgent = false;
  let unreadCount = 0;
  let unreadTopicCount = 0;
  const unreadTopicIds: string[] = [];
  for (const t of topics) {
    if (t.status === "working") hasWorking = true;
    if (!t.muted && (t.status === "needs_reply" || t.status === "error")) hasUrgent = true;
    const count = !t.archived && t.id !== unreadExcludeTopicId ? (t.unreadCount ?? 0) : 0;
    if (count > 0) {
      unreadTopicIds.push(t.id);
      if (!t.muted) {
        unreadCount += count;
        unreadTopicCount++;
      }
    }
  }
  return { hasWorking, hasUrgent, unreadCount, unreadTopicCount, unreadTopicIds };
}

export function findFolderUnreadSummary(
  projectGroups: readonly SidebarProjectGroup[],
  projectId: string | null | undefined,
  groupName?: string,
): FolderUnreadSummary {
  const targetId = projectId || NO_PROJECT_GROUP_ID;
  const group = projectGroups.find((g) => g.id === targetId);
  if (!group) {
    return { unreadCount: 0, unreadTopicCount: 0, unreadTopicIds: [] };
  }
  if (groupName) {
    const section = group.sections.find((s) => s.name === groupName);
    if (!section) {
      return { unreadCount: 0, unreadTopicCount: 0, unreadTopicIds: [] };
    }
    return {
      unreadCount: section.unreadCount,
      unreadTopicCount: section.unreadTopicCount,
      unreadTopicIds: section.unreadTopicIds,
    };
  }
  return {
    unreadCount: group.unreadCount,
    unreadTopicCount: group.unreadTopicCount,
    unreadTopicIds: group.unreadTopicIds,
  };
}

/**
 * Splits a topic list into globally pinned (non-archived, ordered by sortOrder ASC)
 * and remaining topics without mutating the input array.
 */
export function splitPinnedTopics(
  topics: Topic[],
  sortBy: TopicSortBy = "activity",
  opts?: { alreadySorted?: boolean },
): { pinnedItems: Topic[]; regularItems: Topic[] } {
  const pinnedItems: Topic[] = [];
  const regularItems: Topic[] = [];
  for (const t of topics) {
    if (t.pinned && !t.archived) pinnedItems.push(t);
    else regularItems.push(t);
  }
  if (!opts?.alreadySorted) {
    pinnedItems.sort((a, b) => compareTopicsBySort(a, b, sortBy));
  }
  return { pinnedItems, regularItems };
}

/**
 * Restores only `sortOrder` from a prior snapshot while preserving concurrent SSE updates
 * to title, status, unread counts, and other fields.
 */
export function restoreTopicSortOrders(
  topics: Topic[],
  prevSortOrderById: Map<string, number>,
): Topic[] {
  return [...topics]
    .map((t) =>
      prevSortOrderById.has(t.id) ? { ...t, sortOrder: prevSortOrderById.get(t.id)! } : t,
    )
    .sort((a, b) => compareTopicsBySort(a, b, "activity"));
}

export interface ReorderRollbackTracker {
  latestSeq: number;
  confirmedSeq: number;
  baseline: Map<string, number> | null;
}

export function createReorderRollbackTracker(): ReorderRollbackTracker {
  return { latestSeq: 0, confirmedSeq: 0, baseline: null };
}

export function beginReorderAttempt(
  tracker: ReorderRollbackTracker,
  currentTopics: Topic[],
): number {
  const seq = ++tracker.latestSeq;
  if (!tracker.baseline) {
    tracker.baseline = new Map(currentTopics.map((t) => [t.id, t.sortOrder ?? 0]));
  } else {
    for (const t of currentTopics) {
      if (!tracker.baseline.has(t.id)) {
        tracker.baseline.set(t.id, t.sortOrder ?? 0);
      }
    }
  }
  return seq;
}

export function settleReorderSuccess(
  tracker: ReorderRollbackTracker,
  seq: number,
  savedTopics: Topic[],
): boolean {
  if (seq <= tracker.confirmedSeq) {
    return false;
  }
  tracker.confirmedSeq = seq;
  if (seq === tracker.latestSeq) {
    tracker.baseline = null;
    return true;
  }
  if (tracker.baseline) {
    for (const t of savedTopics) {
      tracker.baseline.set(t.id, t.sortOrder ?? 0);
    }
  }
  return false;
}

export function settleReorderFailure(
  tracker: ReorderRollbackTracker,
  seq: number,
): Map<string, number> | null {
  if (seq !== tracker.latestSeq) {
    return null;
  }
  const rollback = tracker.baseline;
  tracker.baseline = null;
  return rollback;
}

/**
 * Identifies pinned topics whose trimmed case-insensitive title collides with
 * another pinned topic so only colliding rows show an inline project disambiguator.
 */
export function collectDuplicatePinnedTitleIds(pinnedTopics: Topic[]): Set<string> {
  const byTitle = new Map<string, string[]>();
  for (const t of pinnedTopics) {
    const normTitle = t.title.trim().toLowerCase();
    if (!normTitle) continue;
    const list = byTitle.get(normTitle);
    if (list) list.push(t.id);
    else byTitle.set(normTitle, [t.id]);
  }
  const dupIds = new Set<string>();
  for (const ids of byTitle.values()) {
    if (ids.length > 1) {
      for (const id of ids) dupIds.add(id);
    }
  }
  return dupIds;
}

export function formatPinnedOriginInfo(topic: Topic): {
  shortLabel: string;
  label: string;
  extraCount: number;
  tooltip: string;
} {
  const hasProject = topic.projects.length > 0 && Boolean(topic.projects[0]?.id);
  const baseName = hasProject
    ? topic.projects[0].name || topic.projects[0].id
    : tr("自由话题", "Free Topics");
  const extraCount = hasProject ? Math.max(0, topic.projects.length - 1) : 0;
  const groupName = topic.groupName?.trim() || "";
  const label = groupName ? `${baseName} · ${groupName}` : baseName;
  const fullProjects = hasProject
    ? topic.projects.map((p) => p.name || p.id).join(" + ")
    : tr("自由话题", "Free Topics");
  const tooltip = groupName ? `${fullProjects} · ${groupName}` : fullProjects;
  return { shortLabel: baseName, label, extraCount, tooltip };
}

/**
 * Pure pipeline stage: Group -> Bucket 1-level Tree -> Sort.
 * - Topics are placed strictly under their primary project (projects[0]).
 * - Pinned topics are passed separately via `opts.pinnedTopics` so counts reflect
 *   only remaining unpinned topics while keeping all-pinned projects/groups reachable.
 * - Within each project group, tag/subtopic trees remain enabled with visual depth capped at 1.
 */
export function buildSidebarProjectGroups(
  topics: Topic[],
  opts: BuildProjectGroupsOptions,
): SidebarProjectGroup[] {
  const buckets = new Map<string, { name: string; topics: Topic[] }>();
  const pinnedByProjectList = new Map<string, Topic[]>();
  const pinnedBySectionList = new Map<string, Topic[]>();

  for (const t of opts.pinnedTopics ?? []) {
    if (t.archived) continue;
    const pid = getPrimaryProjectId(t);
    const pList = pinnedByProjectList.get(pid);
    if (pList) pList.push(t);
    else pinnedByProjectList.set(pid, [t]);
    const gname = t.groupName?.trim() || "";
    if (gname) {
      const skey = `${pid}::${gname}`;
      const sList = pinnedBySectionList.get(skey);
      if (sList) sList.push(t);
      else pinnedBySectionList.set(skey, [t]);
    }
  }

  for (const t of topics) {
    const pid = getPrimaryProjectId(t);
    const existing = buckets.get(pid);
    if (existing) {
      existing.topics.push(t);
    } else {
      const name =
        pid === NO_PROJECT_GROUP_ID
          ? tr("自由话题", "Free Topics")
          : (t.projects[0]?.name || pid);
      buckets.set(pid, { name, topics: [t] });
    }
  }

  if (!opts.hideEmpty) {
    for (const p of opts.projects ?? []) {
      const hasPinned = (pinnedByProjectList.get(p.id)?.length ?? 0) > 0;
      if ((p.topicGroups?.length || hasPinned) && !buckets.has(p.id)) {
        buckets.set(p.id, { name: p.name, topics: [] });
      }
    }
  }
  const orderRank = new Map<string, number>();
  opts.projectOrder.forEach((id, idx) => {
    if (!orderRank.has(id)) orderRank.set(id, idx);
  });

  const unreadExcludeTopicId =
    opts.unreadExcludeTopicId !== undefined ? opts.unreadExcludeTopicId : opts.activeTopicId;
  const hiddenIndex = indexHiddenSubtopics(opts.hiddenSubtopics);
  const shownHidden = opts.defaultCollapsedHidden === false && hiddenIndex.size > 0 ? hiddenIndex : undefined;

  const groups: SidebarProjectGroup[] = [];
  for (const [id, bucket] of buckets.entries()) {
    const project = opts.projects?.find((p) => p.id === id) ?? bucket.topics[0]?.projects[0];
    const names = project?.topicGroups ?? [];
    const projPinned = pinnedByProjectList.get(id) ?? [];
    const ungroupedPinned = projPinned.filter((t) => !t.groupName || !names.includes(t.groupName));
    const allGroupTopics = appendAttachedHiddenSubtopics(bucket.topics, shownHidden);
    const indicators = summarizeFolderTopicIndicators(allGroupTopics, unreadExcludeTopicId);
    let hasActiveTopic = false;
    let latestActivity = "";
    let latestCreatedAt = "";

    for (const t of allGroupTopics) {
      if (opts.activeTopicId && t.id === opts.activeTopicId) hasActiveTopic = true;
      const act = getTopicActivityTimestamp(t);
      if (!latestActivity || compareActivityTimestampsDesc(act, latestActivity) < 0) latestActivity = act;
      const cr = t.createdAt || "";
      if (!latestCreatedAt || compareActivityTimestampsDesc(cr, latestCreatedAt) < 0) latestCreatedAt = cr;
    }

    const treeOpts: BuildSidebarTreeOptions = {
      sortBy: opts.sortBy,
      maxVisualDepth: PROJECT_GROUP_MAX_NEST_DEPTH,
      unreadExcludeTopicId,
      hiddenSubtopics: hiddenIndex.size > 0 ? hiddenIndex : undefined,
      defaultCollapsedHidden: opts.defaultCollapsedHidden,
      expandedHiddenParentIds: opts.expandedHiddenParentIds,
    };
    const sections = names
      .map((name) => {
        const sPinned = pinnedBySectionList.get(`${id}::${name}`) ?? [];
        const sectionRoots = bucket.topics
          .filter((t) => t.groupName === name)
          .sort((a, b) => compareTopicsBySort(a, b, opts.sortBy));
        const sectionTopics = appendAttachedHiddenSubtopics(sectionRoots, shownHidden);
        const sectionTree = buildSidebarTreeRows(sectionRoots, opts.collapsedParentIds, opts.activeTopicId, treeOpts);
        return {
          name,
          topics: sectionTopics,
          tree: sectionTree,
          pinnedCount: sPinned.length,
          firstPinnedTopicId: sPinned[0]?.id,
          ...summarizeFolderTopicIndicators(sectionTopics, unreadExcludeTopicId),
        };
      })
      .filter((section) => !opts.hideEmpty || section.topics.length);
    const tree = buildSidebarTreeRows(
      bucket.topics.filter((t) => !t.groupName || !names.includes(t.groupName)),
      opts.collapsedParentIds,
      opts.activeTopicId,
      treeOpts,
    );
    hasActiveTopic ||=
      tree.rows.some((r) => r.descendantActive) ||
      sections.some((s) => s.tree.rows.some((r) => r.descendantActive));

    groups.push({
      id,
      name: bucket.name,
      project,
      sections,
      count: allGroupTopics.length,
      pinnedCount: projPinned.length,
      ungroupedPinnedCount: ungroupedPinned.length,
      firstPinnedTopicId: projPinned[0]?.id,
      firstUngroupedPinnedTopicId: ungroupedPinned[0]?.id,
      ...indicators,
      hasActiveTopic,
      latestActivity,
      latestCreatedAt,
      collapsed: Boolean(opts.collapsedProjectIds[id]),
      tree,
    });
  }

  groups.sort((a, b) => {
    const ra = orderRank.get(a.id);
    const rb = orderRank.get(b.id);
    if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
    if (ra !== undefined && rb === undefined) return -1;
    if (ra === undefined && rb !== undefined) return 1;

    if (opts.sortBy === "created") {
      const crCmp = compareActivityTimestampsDesc(a.latestCreatedAt, b.latestCreatedAt);
      if (crCmp !== 0) return crCmp;
    }

    const actCmp = compareActivityTimestampsDesc(a.latestActivity, b.latestActivity);
    if (actCmp !== 0) return actCmp;
    return a.name.localeCompare(b.name, formatLocaleTag());
  });

  return groups;
}

export function canDragProjectGroups(
  view: Pick<SidebarViewPrefs, "groupBy">,
  opts: { filterActive: boolean; query: string; archivedOnly: boolean },
): boolean {
  if (opts.filterActive || opts.archivedOnly || opts.query.trim() !== "") return false;
  return view.groupBy === "project";
}

export const canDragCrossGroupInProject = canDragProjectGroups;

export function canDragUnitInZone(
  pinned: boolean,
  view: Pick<SidebarViewPrefs, "sortBy">,
  opts: { filterActive: boolean; query: string; archivedOnly: boolean },
): boolean {
  if (opts.filterActive || opts.archivedOnly || opts.query.trim() !== "") return false;
  if (view.sortBy === "manual") return true;
  return pinned;
}

/**
 * Flatten topic IDs from a reordered zone of SidebarTopUnits.
 * Pinned zones reorder `pinTopicIds`; unpinned zones reorder `allTopicIds`
 * (deduplicated so first-mounted branch anchors multi-tagged topics deterministically).
 */
export function collectReorderedTopicIdsForZone(
  reorderedUnits: SidebarTopUnit[],
  pinnedZone: boolean,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const unit of reorderedUnits) {
    const ids = pinnedZone ? unit.pinTopicIds : unit.allTopicIds;
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/**
 * Merge a reordered slice of visible project IDs into the persisted projectOrder array,
 * retaining any temporarily hidden/archived projects at their relative positions.
 */
export function mergeReorderedProjectOrder(
  prevOrder: string[],
  visibleReorderedIds: string[],
): string[] {
  const visibleSet = new Set(visibleReorderedIds);
  const out: string[] = [];
  let cursor = 0;
  for (const id of prevOrder) {
    if (visibleSet.has(id)) {
      if (cursor < visibleReorderedIds.length) {
        out.push(visibleReorderedIds[cursor++]);
      }
    } else {
      out.push(id);
    }
  }
  while (cursor < visibleReorderedIds.length) {
    out.push(visibleReorderedIds[cursor++]);
  }
  return out;
}

export function selectedGroupTopics(
  pool: Topic[],
  projectId: string,
  ids: string[] | Set<string>,
  targetGroup?: string,
) {
  const idSet = ids instanceof Set ? ids : new Set(ids);
  return pool.filter(
    (t) =>
      getPrimaryProjectId(t) === projectId &&
      idSet.has(t.id) &&
      (targetGroup === undefined || t.groupName !== targetGroup),
  );
}

export interface BatchTopicSection {
  key: string;
  label: string;
  isUngrouped: boolean;
  topics: Topic[];
}

/**
 * Single-pass bucketing for the Organize Topics batch list.
 * Matches `buildSidebarProjectGroups`: topics with empty or unknown `groupName`
 * fall into the leading ungrouped section; remaining topics follow `groupOrder`.
 */
export function buildBatchTopicSections(
  rows: Topic[],
  groupOrder: string[],
  ungroupedLabel: string,
): { sections: BatchTopicSection[]; hasMixed: boolean; ungroupedCount: number; groupedCount: number } {
  const validGroups = new Set(groupOrder);
  const ungrouped: Topic[] = [];
  const byGroup = new Map<string, Topic[]>();
  for (const name of groupOrder) byGroup.set(name, []);

  for (const t of rows) {
    const g = t.groupName;
    if (!g || !validGroups.has(g)) {
      ungrouped.push(t);
    } else {
      byGroup.get(g)!.push(t);
    }
  }

  const sections: BatchTopicSection[] = [];
  if (ungrouped.length > 0) {
    sections.push({ key: "", label: ungroupedLabel, isUngrouped: true, topics: ungrouped });
  }
  let groupedCount = 0;
  for (const name of groupOrder) {
    const list = byGroup.get(name)!;
    if (list.length > 0) {
      groupedCount += list.length;
      sections.push({ key: name, label: name, isUngrouped: false, topics: list });
    }
  }
  return {
    sections,
    hasMixed: ungrouped.length > 0 && groupedCount > 0,
    ungroupedCount: ungrouped.length,
    groupedCount,
  };
}

export type LocateSidebarTopic = (topic: Topic, mode?: "anchor" | "exact") => void;

export interface SidebarSelectionKey {
  selectedId: string | null;
  useProjectGroups: boolean;
}

export function sidebarLocateTarget(
  id: string,
  topics: Topic[],
  pending?: ReadonlyMap<string, number>,
  opts?: { showHiddenSubtopics?: boolean; expandedHiddenParentIds?: Readonly<Record<string, boolean>> },
) {
  const targetId = sidebarAnchorId(id, topics, pending, opts);
  return topics.find((topic) => topic.id === targetId && !topic.archived);
}

export function shouldAutoRevealSelection(
  prev: SidebarSelectionKey | null,
  next: SidebarSelectionKey,
): boolean {
  if (!next.selectedId) return false;
  if (!prev) return true;
  return prev.selectedId !== next.selectedId || prev.useProjectGroups !== next.useProjectGroups;
}

export function revealSelection(prev: Record<string, boolean>, pid: string, group: string) {
  const key = group ? `${pid}::${group}` : "";
  if (!prev[pid] && (!key || !prev[key])) return prev;
  return key ? { ...prev, [pid]: false, [key]: false } : { ...prev, [pid]: false };
}

/**
 * Locates `activeTopicId` inside grouped project folders (manual sections or ungrouped tree units)
 * so navigating to an older topic can expand its folder window just far enough to reveal it.
 */
export function findActiveFolderEntry(
  projectGroups: readonly SidebarProjectGroup[],
  activeTopicId: string | null | undefined,
): { folderKey: string; index: number } | null {
  if (!activeTopicId) return null;
  const matchesUnit = (u: SidebarTopUnit) =>
    u.allTopicIds.includes(activeTopicId) ||
    u.rows.some((r) => r.topic.id === activeTopicId || r.descendantActive);
  for (const group of projectGroups) {
    for (const section of group.sections) {
      const idx = section.tree.units.findIndex(matchesUnit);
      if (idx >= 0) {
        return { folderKey: sectionFolderLimitKey(group.id, section.name), index: idx };
      }
    }
    const unitIdx = group.tree.units.findIndex(matchesUnit);
    if (unitIdx >= 0) {
      return { folderKey: projectFolderLimitKey(group.id), index: unitIdx };
    }
  }
  return null;
}
