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
  descendantCount: number;
  descendantWorking: boolean;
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

export interface BuildSidebarTreeOptions {
  sortBy?: TopicSortBy;
  maxVisualDepth?: number;
  unreadExcludeTopicId?: string | null;
}

export interface BuiltSidebarTree {
  hasTreeBranches: boolean;
  units: SidebarTopUnit[];
  rows: SidebarTreeRow[];
}

interface TreeNode {
  topic: Topic;
  children: TreeNode[];
  subtreeTopics: Topic[];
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

function computeTreeNodeMeta(node: TreeNode, sortBy: TopicSortBy): TreeSortMeta {
  const pinnedTopics: Topic[] = [];
  let latestActivity = "";
  let latestCreatedAt = "";
  for (const tp of node.subtreeTopics) {
    if (tp.pinned) pinnedTopics.push(tp);
    const act = getTopicActivityTimestamp(tp);
    if (!latestActivity || compareActivityTimestampsDesc(act, latestActivity) < 0) latestActivity = act;
    const cr = tp.createdAt || "";
    if (!latestCreatedAt || compareActivityTimestampsDesc(cr, latestCreatedAt) < 0) latestCreatedAt = cr;
  }
  pinnedTopics.sort((a, b) => compareTopicsBySort(a, b, sortBy));
  const orderedAll = [...node.subtreeTopics].sort((a, b) => compareTopicsBySort(a, b, "manual"));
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
) {
  let count = 0;
  let working = false;
  let urgent = false;
  let active = false;
  let unread = 0;
  for (let i = 1; i < node.subtreeTopics.length; i++) {
    const tp = node.subtreeTopics[i];
    count++;
    if (tp.status === "working") working = true;
    if (tp.status === "needs_reply" || tp.status === "error") urgent = true;
    if (activeTopicId && tp.id === activeTopicId) active = true;
    if (!tp.archived && tp.id !== unreadExcludeTopicId) unread += tp.unreadCount ?? 0;
  }
  return { count, working, urgent, active, unread };
}

function buildTopicForest(topics: Topic[]): { roots: Topic[]; childrenMap: Map<string, Topic[]> } {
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
    const parentId = t.sourceTopicId?.trim() || "";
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
  const { roots, childrenMap } = buildTopicForest(topics);

  const buildNode = (topic: Topic): TreeNode => {
    const childNodes = (childrenMap.get(topic.id) ?? []).map(buildNode);
    const subtreeTopics: Topic[] = [topic];
    for (const c of childNodes) subtreeTopics.push(...c.subtreeTopics);
    return { topic, children: childNodes, subtreeTopics };
  };

  const walkNode = (node: TreeNode, depth: number, targetRows: SidebarTreeRow[]) => {
    const hasChildren = node.children.length > 0;
    const collapsed = hasChildren && Boolean(collapsedParentIds[node.topic.id]);
    const agg = hasChildren
      ? computeDescendantAgg(node, activeTopicId, unreadExcludeTopicId)
      : { count: 0, working: false, urgent: false, active: false, unread: 0 };

    targetRows.push({
      key: `topic:${node.topic.id}`,
      depth,
      visualDepth: Math.min(depth, maxVisualDepth),
      topic: node.topic,
      hasChildren,
      collapsed,
      descendantCount: agg.count,
      descendantWorking: agg.working,
      descendantUrgent: agg.urgent,
      descendantActive: agg.active,
      descendantUnread: agg.unread,
    });

    if (hasChildren && !collapsed) {
      const sortedKids = [...node.children].sort((a, b) =>
        compareTreeSortMeta(computeTreeNodeMeta(a, sortBy), computeTreeNodeMeta(b, sortBy), sortBy),
      );
      for (const kid of sortedKids) walkNode(kid, depth + 1, targetRows);
    }
  };

  let hasTreeBranches = false;
  const units: SidebarTopUnit[] = [];
  for (const r of roots) {
    const node = buildNode(r);
    const meta = computeTreeNodeMeta(node, sortBy);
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

  units.sort((a, b) => compareTreeSortMeta(a, b, sortBy));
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
export function sidebarAnchorId(id: string | null, topics: Topic[], pending?: ReadonlyMap<string, number>) {
  const active = topics.find((t) => t.id === id);
  if (!active || !isHiddenSubtopic(active, pending)) return id;
  return ancestorTopicIdsForTopic(active, topics, true).at(-1) ?? id;
}

export function ancestorTopicIdsForTopic(topic: Topic, allTopics: Topic[], stopAtMain = false): string[] {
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
    const parent = byId.get(parentId);
    if (stopAtMain && !parent?.isSubtopic) break;
    parentId = parent?.sourceTopicId?.trim() || "";
  }
  return out;
}
