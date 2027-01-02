import { isCompanionDailyTopic, type Topic, type TopicRelation } from "./api/topicsTypes.ts";
import {
  isHiddenSubtopic,
  compareActivityTimestampsDesc,
  compareTopicsBySort,
  getTopicActivityTimestamp,
  type TopicSortBy,
} from "./topicFilter.ts";

export const MAX_VISUAL_TREE_DEPTH = 3;

export interface SidebarTreeRow {
  key: string;
  depth: number;
  visualDepth: number;
  topic: Topic;
  hasChildren: boolean;
  collapsed: boolean;
  defaultCollapsed?: boolean;
  quiet?: boolean;
  descendantCount: number;
  descendantWorking: boolean;
  descendantWorkingCount: number;
  descendantUrgent: boolean;
  descendantActive: boolean;
  descendantUnread: number;
}

export interface SidebarTopUnit {
  key: string;
  kind: "topic" | "branch";
  pinned: boolean;
  pinSortOrder: number;
  pinTopicIds: string[];
  manualSortOrder: number;
  allTopicIds: string[];
  latestCreatedAt: string;
  latestActivity: string;
  tieBreakId: string;
  topic?: Topic;
  rows: SidebarTreeRow[];
}

export type HiddenSubtopicIndex = ReadonlyMap<string, Topic[]>;

export interface BuildSidebarTreeOptions {
  sortBy?: TopicSortBy;
  maxVisualDepth?: number;
  unreadExcludeTopicId?: string | null;
  hiddenSubtopics?: readonly Topic[] | HiddenSubtopicIndex;
  defaultCollapsedHidden?: boolean;
  expandedHiddenParentIds?: Readonly<Record<string, boolean>>;
  flatRoots?: boolean;
  rootPriority?: (topic: Topic) => number;
  prioritizeActiveChildren?: boolean;
}

export interface BuiltSidebarTree {
  hasTreeBranches: boolean;
  units: SidebarTopUnit[];
  rows: SidebarTreeRow[];
}

interface TreeNode {
  topic: Topic;
  hidden: boolean;
  hasVisibleChildren: boolean;
  children: TreeNode[];
  subtreeNodes: TreeNode[];
}

interface TreeSortMeta {
  pinned: boolean;
  pinSortOrder: number;
  pinTopicIds: string[];
  manualSortOrder: number;
  allTopicIds: string[];
  latestCreatedAt: string;
  latestActivity: string;
  tieBreakId: string;
}

function compareTreeSortMeta(
  a: Pick<TreeSortMeta, "pinned" | "pinSortOrder" | "manualSortOrder" | "latestCreatedAt" | "latestActivity" | "tieBreakId">,
  b: Pick<TreeSortMeta, "pinned" | "pinSortOrder" | "manualSortOrder" | "latestCreatedAt" | "latestActivity" | "tieBreakId">,
  sortBy: TopicSortBy,
): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && a.pinSortOrder !== b.pinSortOrder) return a.pinSortOrder - b.pinSortOrder;
  if (!a.pinned && sortBy === "manual" && a.manualSortOrder !== b.manualSortOrder) {
    return a.manualSortOrder - b.manualSortOrder;
  }
  if (!a.pinned && sortBy === "created") {
    const createdCmp = compareActivityTimestampsDesc(a.latestCreatedAt, b.latestCreatedAt);
    if (createdCmp !== 0) return createdCmp;
  }
  const actCmp = compareActivityTimestampsDesc(a.latestActivity, b.latestActivity);
  if (actCmp !== 0) return actCmp;
  return a.tieBreakId.localeCompare(b.tieBreakId);
}

function computeTreeNodeMeta(node: TreeNode, sortBy: TopicSortBy, quietHidden: boolean): TreeSortMeta {
  const pinnedTopics: Topic[] = [];
  const countedTopics: Topic[] = [];
  let latestActivity = "";
  let latestCreatedAt = "";
  for (const n of node.subtreeNodes) {
    if (quietHidden && !node.hidden && n.hidden) continue;
    const tp = n.topic;
    countedTopics.push(tp);
    if (tp.pinned) pinnedTopics.push(tp);
    const act = getTopicActivityTimestamp(tp);
    if (!latestActivity || compareActivityTimestampsDesc(act, latestActivity) < 0) latestActivity = act;
    const cr = tp.createdAt || "";
    if (!latestCreatedAt || compareActivityTimestampsDesc(cr, latestCreatedAt) < 0) latestCreatedAt = cr;
  }
  pinnedTopics.sort((a, b) => compareTopicsBySort(a, b, sortBy));
  const orderedAll = [...countedTopics].sort((a, b) => compareTopicsBySort(a, b, "manual"));
  const pinned = pinnedTopics.length > 0;
  return {
    pinned,
    pinSortOrder: pinned ? (pinnedTopics[0].sortOrder ?? 0) : 0,
    pinTopicIds: pinnedTopics.map((tp) => tp.id),
    manualSortOrder: node.topic.sortOrder ?? orderedAll[0]?.sortOrder ?? 0,
    allTopicIds: orderedAll.map((tp) => tp.id),
    latestCreatedAt,
    latestActivity,
    tieBreakId: node.topic.id,
  };
}

function computeDescendantAgg(
  node: TreeNode,
  activeTopicId?: string | null,
  unreadExcludeTopicId?: string | null,
  quietHidden = false,
) {
  let count = 0;
  let working = 0;
  let urgent = false;
  let active = false;
  let unread = 0;
  for (let i = 1; i < node.subtreeNodes.length; i++) {
    const child = node.subtreeNodes[i];
    const tp = child.topic;
    count++;
    if (tp.status === "working") working++;
    if (activeTopicId && tp.id === activeTopicId) active = true;
    if (quietHidden && child.hidden) continue;
    if (!tp.muted) {
      if (tp.status === "needs_reply" || tp.status === "error") urgent = true;
      if (!tp.archived && tp.id !== unreadExcludeTopicId) unread += tp.unreadCount ?? 0;
    }
  }
  return { count, working, urgent, active, unread };
}

export function indexHiddenSubtopics(
  hiddenSubtopics?: readonly Topic[] | HiddenSubtopicIndex,
): HiddenSubtopicIndex {
  if (!hiddenSubtopics) return new Map();
  if (!Array.isArray(hiddenSubtopics)) return hiddenSubtopics as HiddenSubtopicIndex;
  const map = new Map<string, Topic[]>();
  for (const t of hiddenSubtopics) {
    const pid = t.sourceTopicId?.trim() || "";
    if (!pid || pid === t.id) continue;
    const list = map.get(pid);
    if (list) list.push(t);
    else map.set(pid, [t]);
  }
  return map;
}

function collectAttachedHiddenSubtopics(
  anchors: readonly Topic[],
  hiddenSubtopics?: readonly Topic[] | HiddenSubtopicIndex,
): Topic[] {
  const byParent = indexHiddenSubtopics(hiddenSubtopics);
  if (!anchors.length || byParent.size === 0) return [];
  const seen = new Set(anchors.map((t) => t.id));
  const extra: Topic[] = [];
  const queue = anchors.map((t) => t.id);
  while (queue.length > 0) {
    const pid = queue.pop()!;
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      extra.push(child);
      queue.push(child.id);
    }
  }
  return extra;
}

export function collectAttachedHiddenSubtopicIds(
  anchors: readonly Topic[],
  hiddenSubtopics?: readonly Topic[] | HiddenSubtopicIndex,
): Set<string> {
  return new Set(collectAttachedHiddenSubtopics(anchors, hiddenSubtopics).map((t) => t.id));
}

export function appendAttachedHiddenSubtopics(
  roots: Topic[],
  hiddenSubtopics?: readonly Topic[] | HiddenSubtopicIndex,
): Topic[] {
  const extra = collectAttachedHiddenSubtopics(roots, hiddenSubtopics);
  return extra.length === 0 ? roots : [...roots, ...extra];
}

function buildTopicForest(
  topics: Topic[],
  keepSubtopicsRoot = false,
): { roots: Topic[]; childrenMap: Map<string, Topic[]> } {
  const byId = new Map<string, Topic>();
  for (const t of topics) byId.set(t.id, t);

  const resolvesToCycle = (id: string, parentId: string): boolean => {
    const seen = new Set<string>([id]);
    let cur: string | undefined = parentId;
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = byId.get(cur)?.sourceTopicId?.trim() || undefined;
    }
    return false;
  };

  const childrenMap = new Map<string, Topic[]>();
  const roots: Topic[] = [];
  for (const t of topics) {
    const parentId = keepSubtopicsRoot && t.isSubtopic ? "" : (t.sourceTopicId?.trim() || "");
    if (parentId && parentId !== t.id && byId.has(parentId) && !resolvesToCycle(t.id, parentId)) {
      const list = childrenMap.get(parentId);
      if (list) list.push(t);
      else childrenMap.set(parentId, [t]);
    } else {
      roots.push(t);
    }
  }
  return { roots, childrenMap };
}

/**
 * Pure native parent/child sidebar tree builder driven exclusively by `topic.sourceTopicId`.
 * - Zero virtual folders: every rendered row is a real topic.
 * - Topics whose parent is absent from `topics` (e.g. standalone, archived parent, or cross-project)
 *   become top-level root nodes.
 * - Top-level standalone topics and parent branches are interleaved in a single unified ordering:
 *   pinned units stay at the top (sortOrder ASC), followed by unpinned units ordered by latest
 *   real interaction time across the whole family (or created / manual sort).
 */
export function buildSidebarTreeRows(
  topics: Topic[],
  collapsedParentIds: Record<string, boolean>,
  activeTopicId?: string | null,
  options?: BuildSidebarTreeOptions,
): BuiltSidebarTree {
  const sortBy: TopicSortBy = options?.sortBy ?? "activity";
  const maxVisualDepth = options?.maxVisualDepth ?? MAX_VISUAL_TREE_DEPTH;
  const unreadExcludeTopicId =
    options?.unreadExcludeTopicId !== undefined ? options.unreadExcludeTopicId : activeTopicId;
  const quietHidden = Boolean(options?.defaultCollapsedHidden);
  const expandedHidden = options?.expandedHiddenParentIds;
  const visibleIds = new Set(topics.map((t) => t.id));
  const { roots, childrenMap } = options?.flatRoots
    ? { roots: topics, childrenMap: new Map<string, Topic[]>() }
    : buildTopicForest(topics, quietHidden);
  const hiddenChildrenMap = indexHiddenSubtopics(options?.hiddenSubtopics);

  const buildNode = (topic: Topic, hidden: boolean, ancestors: Set<string>): TreeNode => {
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(topic.id);
    const visibleKids = (childrenMap.get(topic.id) ?? [])
      .filter((c) => !nextAncestors.has(c.id))
      .map((c) => buildNode(c, false, nextAncestors));
    const hiddenKids = (hiddenChildrenMap.get(topic.id) ?? [])
      .filter((c) => !visibleIds.has(c.id) && !nextAncestors.has(c.id))
      .map((c) => buildNode(c, true, nextAncestors));
    const childNodes = [...visibleKids, ...hiddenKids];
    const node: TreeNode = {
      topic,
      hidden,
      hasVisibleChildren: visibleKids.length > 0,
      children: childNodes,
      subtreeNodes: [],
    };
    node.subtreeNodes.push(node);
    for (const c of childNodes) node.subtreeNodes.push(...c.subtreeNodes);
    return node;
  };

  const walkNode = (node: TreeNode, depth: number, targetRows: SidebarTreeRow[]) => {
    const hasChildren = node.children.length > 0;
    const defaultCollapsed = hasChildren && quietHidden && !node.hasVisibleChildren;
    const collapsed =
      hasChildren &&
      (defaultCollapsed ? !expandedHidden?.[node.topic.id] : Boolean(collapsedParentIds[node.topic.id]));
    const agg = hasChildren
      ? computeDescendantAgg(node, activeTopicId, unreadExcludeTopicId, quietHidden)
      : { count: 0, working: 0, urgent: false, active: false, unread: 0 };

    targetRows.push({
      key: `topic:${node.topic.id}`,
      depth,
      visualDepth: Math.min(depth, maxVisualDepth),
      topic: node.topic,
      hasChildren,
      collapsed,
      defaultCollapsed,
      quiet: quietHidden && node.hidden,
      descendantCount: agg.count,
      descendantWorking: agg.working > 0,
      descendantWorkingCount: agg.working,
      descendantUrgent: agg.urgent,
      descendantActive: agg.active,
      descendantUnread: agg.unread,
    });

    if (hasChildren && !collapsed) {
      const sortedKids = node.children.map((kid) => ({
        kid,
        working: options?.prioritizeActiveChildren && kid.subtreeNodes.some((n) => n.topic.status === "working"),
        meta: computeTreeNodeMeta(kid, sortBy, quietHidden),
      })).sort((a, b) => a.working !== b.working
        ? (a.working ? -1 : 1)
        : compareTreeSortMeta(a.meta, b.meta, sortBy));
      for (const { kid } of sortedKids) walkNode(kid, depth + 1, targetRows);
    }
  };

  let hasTreeBranches = false;
  const units: SidebarTopUnit[] = [];
  for (const r of roots) {
    const node = buildNode(r, false, new Set());
    const meta = computeTreeNodeMeta(node, sortBy, quietHidden);
    const branchRows: SidebarTreeRow[] = [];
    walkNode(node, 0, branchRows);
    const isBranch = node.children.length > 0;
    if (isBranch) hasTreeBranches = true;
    units.push({
      key: isBranch ? `branch:${r.id}` : `topic::${r.id}`,
      kind: isBranch ? "branch" : "topic",
      ...meta,
      topic: isBranch ? undefined : r,
      rows: branchRows,
    });
  }

  const priority = options?.rootPriority;
  units.sort((a, b) => {
    const rank = priority ? priority(a.rows[0].topic) - priority(b.rows[0].topic) : 0;
    return rank || compareTreeSortMeta(a, b, sortBy);
  });
  return { hasTreeBranches, units, rows: units.flatMap((u) => u.rows) };
}

/**
 * Computes direct parent / child / sibling topic relations via native `sourceTopicId` links.
 * Order: parent -> children -> siblings.
 */
export function computeTopicRelations(cur: Topic, allTopics: Topic[]): TopicRelation[] {
  const curParent = cur.sourceTopicId?.trim() || "";
  const parents: TopicRelation[] = [];
  const children: TopicRelation[] = [];
  const siblings: TopicRelation[] = [];

  for (const other of allTopics) {
    if (other.id === cur.id || other.archived) continue;
    const otherParent = other.sourceTopicId?.trim() || "";
    if (curParent && other.id === curParent) {
      parents.push({ topic: other, role: "parent" });
    } else if (otherParent === cur.id) {
      children.push({ topic: other, role: "child" });
    } else if (curParent && otherParent === curParent) {
      siblings.push({ topic: other, role: "sibling" });
    }
  }
  return [...parents, ...children, ...siblings];
}

export type LineageSpawnTarget =
  | { mode: "sibling"; parentTopic: Topic }
  | { mode: "child"; parentTopic?: undefined };

/**
 * Resolves the parent topic used when creating a subtopic from TopicLineagePopover.
 * The singleton daily companion topic is a lightweight provenance link rather than a
 * sibling-spawn container, so sibling creation degrades cleanly to spawning a child
 * under the current project topic.
 */
export function resolveLineageSpawnTarget(
  parentRel: TopicRelation | null,
  companionTopicId?: string | null,
): LineageSpawnTarget {
  if (parentRel && !isCompanionDailyTopic(parentRel.topic, companionTopicId)) {
    return { mode: "sibling", parentTopic: parentRel.topic };
  }
  return { mode: "child" };
}

/**
 * Returns all ancestor topic IDs that need to be expanded in the sidebar tree so `topic`
 * becomes visible.
 */
/**
 * Walks up `sourceTopicId` from a hidden subtopic until the nearest independently visible topic
 * (`!isHiddenSubtopic`, e.g., root, pinned subtopic, or pending-approval subtopic).
 */
export function resolveHiddenSubtopicAttachment(
  topic: Topic,
  topics: readonly Topic[],
  pending?: ReadonlyMap<string, number>,
): { owner: Topic; ancestorsTopDown: string[] } | null {
  if (!isHiddenSubtopic(topic, pending)) return null;
  const byId = new Map<string, Topic>();
  for (const t of topics) byId.set(t.id, t);
  const chain: string[] = [];
  const seen = new Set<string>([topic.id]);
  let parentId = topic.sourceTopicId?.trim() || "";
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent || parent.archived) break;
    chain.push(parent.id);
    if (!isHiddenSubtopic(parent, pending)) {
      return { owner: parent, ancestorsTopDown: chain.reverse() };
    }
    parentId = parent.sourceTopicId?.trim() || "";
  }
  return null;
}

export function sidebarAnchorId(
  id: string | null,
  topics: Topic[],
  pending?: ReadonlyMap<string, number>,
  opts?: { showHiddenSubtopics?: boolean; expandedHiddenParentIds?: Readonly<Record<string, boolean>> },
) {
  if (opts?.showHiddenSubtopics) return id;
  const active = topics.find((t) => t.id === id);
  if (!active) return id;
  const attached = resolveHiddenSubtopicAttachment(active, topics, pending);
  if (!attached) return isHiddenSubtopic(active, pending) ? null : id;
  for (const ancestorId of attached.ancestorsTopDown) {
    if (!opts?.expandedHiddenParentIds?.[ancestorId]) return ancestorId;
  }
  return id;
}

export function ancestorTopicIdsForTopic(topic: Topic, allTopics: Topic[]): string[] {
  const byId = new Map<string, Topic>();
  for (const t of allTopics) {
    byId.set(t.id, t);
  }
  const out: string[] = [];
  const seen = new Set<string>([topic.id]);
  let parentId = topic.sourceTopicId?.trim() || "";
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    out.push(parentId);
    parentId = byId.get(parentId)?.sourceTopicId?.trim() || "";
  }
  return out;
}
