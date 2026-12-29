import { useCallback, useMemo, useState } from "react";
import {
  isCompanionDailyTopic,
  isSocialChatTopic,
  type Agent,
  type Project,
  type Topic,
} from "../../lib/api";
import {
  readSidebarSectionCollapsed,
  writeSidebarSectionCollapsed,
  type SidebarCollapsibleSection,
  type SidebarSectionCollapsedState,
} from "../../lib/sidebarCatGroups";
import {
  findFlatListTopicIndex,
  FLAT_TOPIC_INITIAL_LIMIT,
  flatListLimitKey,
} from "../../lib/sidebarFolderWindow";
import {
  buildSidebarProjectGroups,
  canDragProjectGroups,
  clearFolderDisplayLimitsForKey,
  computeNextFolderDisplayLimit,
  findActiveFolderEntry,
  revealSelection,
  sidebarLocateTarget,
  FOLDER_TOPIC_INITIAL_LIMIT,
  getPrimaryProjectId,
  readCollapsedProjectIds,
  readSidebarProjectOrder,
  readSidebarViewPrefs,
  splitPinnedTopics,
  writeCollapsedProjectIds,
  writeSidebarProjectOrder,
  writeSidebarViewPrefs,
  type SidebarProjectGroup,
  type SidebarViewPrefs,
  type TopicGroupBy,
} from "../../lib/sidebarView";
import {
  collectFilterProjects,
  compareTopicsBySort,
  computeTopicStatusCounts,
  EMPTY_TOPIC_FILTER,
  filterTopics,
  hasActiveTopicFilter,
  isHiddenSubtopic,
  matchesTopicQuery,
  type TopicFilterState,
  type TopicSortBy,
  type TopicStatusFilter,
} from "../../lib/topicFilter";
import {
  sidebarAnchorId,
  ancestorTopicIdsForTopic,
  buildSidebarTreeRows,
  collectAttachedHiddenSubtopicIds,
  indexHiddenSubtopics,
  resolveHiddenSubtopicAttachment,
  type SidebarTopUnit,
  type SidebarTreeRow,
} from "../../lib/topicTree";

const COLLAPSED_PARENTS_KEY = "clowder.collapsedParentIds.v1";
const EXPANDED_HIDDEN_PARENTS_KEY = "clowder.expandedHiddenParentIds.v1";

function readBoolRecord(key: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function writeBoolRecord(key: string, map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function revealTopic(
  target: Topic,
  topics: Topic[],
  pending: ReadonlyMap<string, number> | undefined,
  prefs: ReturnType<typeof useSidebarPrefs>,
  projectGroups: SidebarProjectGroup[],
  attachedInTree: boolean,
  flatLocate?: {
    archivedOnly: boolean;
    useTopicTree: boolean;
    units: readonly SidebarTopUnit[];
    regularItems: readonly Topic[];
  },
) {
  if (isSocialChatTopic(target)) {
    return;
  }
  const attached = attachedInTree ? resolveHiddenSubtopicAttachment(target, topics, pending) : null;
  const owner = attached?.owner ?? target;
  const toExpand = attached
    ? attached.ancestorsTopDown
    : target.sourceTopicId && !target.pinned
      ? ancestorTopicIdsForTopic(target, topics)
      : [];
  if (toExpand.length > 0) {
    prefs.setCollapsedParentIds((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of toExpand) {
        if (next[id]) {
          delete next[id];
          changed = true;
        }
      }
      if (!changed) return prev;
      writeBoolRecord(COLLAPSED_PARENTS_KEY, next);
      return next;
    });
  }
  if (owner.pinned && !owner.archived) {
    prefs.expandSection("pinned");
    return "pinned";
  }
  if (projectGroups.length) {
    prefs.expandProjectSection(getPrimaryProjectId(owner), owner.groupName ?? "");
    const entry = findActiveFolderEntry(projectGroups, target.id);
    if (entry && entry.index >= FOLDER_TOPIC_INITIAL_LIMIT) {
      prefs.setFolderDisplayLimits((prev) =>
        (prev[entry.folderKey] ?? 0) > entry.index ? prev : { ...prev, [entry.folderKey]: entry.index + 1 },
      );
    }
  } else if (flatLocate) {
    const idx = findFlatListTopicIndex(flatLocate.units, flatLocate.regularItems, flatLocate.useTopicTree, target.id);
    const resolvedIdx = idx >= 0 ? idx : findFlatListTopicIndex(flatLocate.units, flatLocate.regularItems, flatLocate.useTopicTree, owner.id);
    if (resolvedIdx >= FLAT_TOPIC_INITIAL_LIMIT) {
      const key = flatListLimitKey(flatLocate.archivedOnly);
      prefs.setFolderDisplayLimits((prev) =>
        (prev[key] ?? 0) > resolvedIdx ? prev : { ...prev, [key]: resolvedIdx + 1 },
      );
    }
  }
}

function useSidebarPrefs() {
  const [viewPrefs, setViewPrefs] = useState<SidebarViewPrefs>(() => readSidebarViewPrefs());
  const [projectOrder, setProjectOrder] = useState<string[]>(() => readSidebarProjectOrder());
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Record<string, boolean>>(() =>
    readCollapsedProjectIds(),
  );
  const [folderDisplayLimits, setFolderDisplayLimits] = useState<Record<string, number>>({});
  const [collapsedParentIds, setCollapsedParentIds] = useState<Record<string, boolean>>(() =>
    readBoolRecord(COLLAPSED_PARENTS_KEY),
  );
  const [expandedHiddenParentIds, setExpandedHiddenParentIds] = useState<Record<string, boolean>>(() =>
    readBoolRecord(EXPANDED_HIDDEN_PARENTS_KEY),
  );
  const [sectionCollapsed, setSectionCollapsed] = useState<SidebarSectionCollapsedState>(() =>
    readSidebarSectionCollapsed(),
  );

  const handleChangeGroupBy = useCallback((groupBy: TopicGroupBy) => {
    setViewPrefs((prev) => {
      if (prev.groupBy === groupBy) return prev;
      const next = { ...prev, groupBy };
      writeSidebarViewPrefs(next);
      return next;
    });
  }, []);

  const handleChangeSortBy = useCallback((sortBy: TopicSortBy) => {
    setViewPrefs((prev) => {
      if (prev.sortBy === sortBy) return prev;
      const next = { ...prev, sortBy };
      writeSidebarViewPrefs(next);
      return next;
    });
  }, []);

  const handleToggleShowHiddenSubtopics = useCallback(() => {
    setViewPrefs((prev) => {
      const next = { ...prev, showHiddenSubtopics: !prev.showHiddenSubtopics };
      writeSidebarViewPrefs(next);
      return next;
    });
  }, []);

  const toggleProjectCollapsed = useCallback((projectId: string) => {
    setCollapsedProjectIds((prev) => {
      const next = { ...prev, [projectId]: !prev[projectId] };
      writeCollapsedProjectIds(next);
      return next;
    });
    setFolderDisplayLimits((prev) => clearFolderDisplayLimitsForKey(prev, projectId));
  }, []);

  const expandFolderDisplayLimit = useCallback(
    (folderKey: string, initialLimit?: number, expandStep?: number) => {
      setFolderDisplayLimits((prev) => ({
        ...prev,
        [folderKey]: computeNextFolderDisplayLimit(prev[folderKey], initialLimit, expandStep),
      }));
    },
    [],
  );

  const collapseFolderDisplayLimit = useCallback((folderKey: string) => {
    setFolderDisplayLimits((prev) => {
      if (!(folderKey in prev)) return prev;
      const next = { ...prev };
      delete next[folderKey];
      return next;
    });
  }, []);

  const expandProjectSection = useCallback((projectId: string, sectionName: string) => {
    setCollapsedProjectIds((prev) => {
      const next = revealSelection(prev, projectId, sectionName);
      if (next !== prev) writeCollapsedProjectIds(next);
      return next;
    });
  }, []);

  const toggleParentCollapsed = useCallback((parentId: string, defaultCollapsed = false) => {
    const setMap = defaultCollapsed ? setExpandedHiddenParentIds : setCollapsedParentIds;
    const key = defaultCollapsed ? EXPANDED_HIDDEN_PARENTS_KEY : COLLAPSED_PARENTS_KEY;
    setMap((prev) => {
      const next = { ...prev };
      if (next[parentId]) delete next[parentId];
      else next[parentId] = true;
      writeBoolRecord(key, next);
      return next;
    });
  }, []);

  const toggleSectionCollapsed = useCallback((section: SidebarCollapsibleSection) => {
    setSectionCollapsed((prev) => {
      const next = { ...prev, [section]: !prev[section] };
      writeSidebarSectionCollapsed(next);
      return next;
    });
  }, []);

  const expandSection = useCallback((section: SidebarCollapsibleSection) => {
    setSectionCollapsed((prev) => {
      if (!prev[section]) return prev;
      const next = { ...prev, [section]: false };
      writeSidebarSectionCollapsed(next);
      return next;
    });
  }, []);

  const resetProjectOrder = useCallback(() => {
    setProjectOrder([]);
    writeSidebarProjectOrder([]);
  }, []);

  return {
    viewPrefs,
    projectOrder,
    setProjectOrder,
    resetProjectOrder,
    hasCustomProjectOrder: projectOrder.length > 0,
    collapsedProjectIds,
    setCollapsedProjectIds,
    folderDisplayLimits,
    setFolderDisplayLimits,
    collapsedParentIds,
    setCollapsedParentIds,
    expandedHiddenParentIds,
    sectionCollapsed,
    toggleSectionCollapsed,
    expandSection,
    handleChangeGroupBy,
    handleChangeSortBy,
    handleToggleShowHiddenSubtopics,
    toggleProjectCollapsed,
    expandFolderDisplayLimit,
    collapseFolderDisplayLimit,
    expandProjectSection,
    toggleParentCollapsed,
  };
}

function useSidebarFilter() {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TopicFilterState>(EMPTY_TOPIC_FILTER);

  const filterActive = hasActiveTopicFilter(filter);
  const archivedOnly = filter.status === "archived";
  const pinnedOnly = filter.status === "pinned";
  const dragGuard = useMemo(
    () => ({ filterActive, query, archivedOnly }),
    [filterActive, query, archivedOnly],
  );

  const toggleStatus = (next: Exclude<TopicStatusFilter, "">) => {
    setFilter((prev) => ({ ...prev, status: prev.status === next ? "" : next }));
  };
  const toggleProject = (projectId: string) => {
    setFilter((prev) => ({
      ...prev,
      projectIds: prev.projectIds.includes(projectId)
        ? prev.projectIds.filter((id) => id !== projectId)
        : [...prev.projectIds, projectId],
    }));
  };
  const toggleAgent = (agentId: string) => {
    setFilter((prev) => ({
      ...prev,
      agentIds: prev.agentIds.includes(agentId)
        ? prev.agentIds.filter((id) => id !== agentId)
        : [...prev.agentIds, agentId],
    }));
  };
  const resetFilters = () => setFilter(EMPTY_TOPIC_FILTER);

  return {
    query,
    setQuery,
    filter,
    filterActive,
    archivedOnly,
    pinnedOnly,
    dragGuard,
    toggleStatus,
    toggleProject,
    toggleAgent,
    resetFilters,
  };
}

function useSidebarLookupMeta(
  topics: Topic[],
  archivedTopics: Topic[],
  archivedTopicsCount: number | undefined,
  agents: Agent[],
  pool: Topic[],
  pending?: ReadonlyMap<string, number>,
  showHiddenSubtopics = false,
) {
  const statusCounts = useMemo(
    () => computeTopicStatusCounts(topics, archivedTopics, archivedTopicsCount, pending, showHiddenSubtopics),
    [topics, archivedTopics, archivedTopicsCount, pending, showHiddenSubtopics],
  );
  const { projects: filterProjects, unassignedCount } = useMemo(
    () => collectFilterProjects(pool),
    [pool],
  );
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const topic of topics) {
      for (const p of topic.projects) map.set(p.id, p.name);
    }
    for (const topic of archivedTopics) {
      for (const p of topic.projects) {
        if (!map.has(p.id)) map.set(p.id, p.name);
      }
    }
    return map;
  }, [topics, archivedTopics]);

  const agentById = useMemo(() => new Map(agents.map((ag) => [ag.id, ag])), [agents]);

  return { statusCounts, filterProjects, unassignedCount, projectNameById, agentById };
}

function useSidebarDerivedViews({
  topicPendingCounts,
  projects,
  topics,
  archivedTopics,
  activeTopicId,
  unreadExcludeTopicId,
  companionTopicId,
  query,
  filter,
  filterActive,
  archivedOnly,
  pinnedOnly,
  dragGuard,
  viewPrefs,
  projectOrder,
  collapsedProjectIds,
  collapsedParentIds,
  expandedHiddenParentIds,
}: {
  projects: Project[];
  topics: Topic[];
  archivedTopics: Topic[];
  activeTopicId: string | null;
  unreadExcludeTopicId: string | null;
  companionTopicId: string;
  query: string;
  filter: TopicFilterState;
  filterActive: boolean;
  archivedOnly: boolean;
  pinnedOnly: boolean;
  dragGuard: { filterActive: boolean; query: string; archivedOnly: boolean };
  topicPendingCounts?: ReadonlyMap<string, number>;
  viewPrefs: SidebarViewPrefs;
  projectOrder: string[];
  collapsedProjectIds: Record<string, boolean>;
  collapsedParentIds: Record<string, boolean>;
  expandedHiddenParentIds: Record<string, boolean>;
}) {
  const nonGroupTopics = useMemo(
    () => topics.filter((t) => !isSocialChatTopic(t)),
    [topics],
  );
  const hiddenSubtopics = useMemo(
    () =>
      nonGroupTopics.filter(
        (t) => !isCompanionDailyTopic(t, companionTopicId) && isHiddenSubtopic(t, topicPendingCounts),
      ),
    [nonGroupTopics, companionTopicId, topicPendingCounts],
  );
  const { pool, items: filteredItems } = useMemo(
    () =>
      filterTopics(
        nonGroupTopics,
        archivedTopics,
        query,
        filter,
        companionTopicId,
        topicPendingCounts,
        viewPrefs.showHiddenSubtopics,
      ),
    [nonGroupTopics, archivedTopics, query, filter, companionTopicId, topicPendingCounts, viewPrefs.showHiddenSubtopics],
  );

  const mainList = useMemo(
    () => [...filteredItems].sort((a, b) => compareTopicsBySort(a, b, viewPrefs.sortBy)),
    [filteredItems, viewPrefs.sortBy],
  );

  const { pinnedItems, regularItems } = useMemo(() => {
    if (archivedOnly) {
      return { pinnedItems: [] as Topic[], regularItems: mainList };
    }
    return splitPinnedTopics(mainList, viewPrefs.sortBy, { alreadySorted: true });
  }, [archivedOnly, mainList, viewPrefs.sortBy]);

  const attachHidden = !archivedOnly && !filterActive && !query.trim() && hiddenSubtopics.length > 0;
  const hiddenIndex = useMemo(
    () => (attachHidden ? indexHiddenSubtopics(hiddenSubtopics) : undefined),
    [attachHidden, hiddenSubtopics],
  );
  const defaultCollapsedHidden = !viewPrefs.showHiddenSubtopics;

  const { regularTreeRoots, regularVisibleCount } = useMemo(() => {
    if (!hiddenIndex || !viewPrefs.showHiddenSubtopics) {
      return { regularTreeRoots: regularItems, regularVisibleCount: regularItems.length };
    }
    const visibleAnchors = mainList.filter((t) => !isHiddenSubtopic(t, topicPendingCounts));
    const attachedIds = collectAttachedHiddenSubtopicIds(visibleAnchors, hiddenIndex);
    const pinnedAttachedIds = collectAttachedHiddenSubtopicIds(pinnedItems, hiddenIndex);
    return {
      regularTreeRoots: regularItems.filter((t) => !attachedIds.has(t.id)),
      regularVisibleCount: regularItems.filter((t) => !pinnedAttachedIds.has(t.id)).length,
    };
  }, [hiddenIndex, viewPrefs.showHiddenSubtopics, mainList, pinnedItems, regularItems, topicPendingCounts]);

  const sharedTreeOpts = useMemo(
    () => ({
      sortBy: viewPrefs.sortBy,
      unreadExcludeTopicId,
      hiddenSubtopics: hiddenIndex,
      defaultCollapsedHidden,
      expandedHiddenParentIds,
    }),
    [viewPrefs.sortBy, unreadExcludeTopicId, hiddenIndex, defaultCollapsedHidden, expandedHiddenParentIds],
  );

  const pinnedTree = useMemo(
    () =>
      buildSidebarTreeRows(pinnedItems, collapsedParentIds, activeTopicId, {
        ...sharedTreeOpts,
        flatRoots: true,
      }),
    [pinnedItems, collapsedParentIds, activeTopicId, sharedTreeOpts],
  );

  const useProjectGroups = viewPrefs.groupBy === "project" && !pinnedOnly && !archivedOnly;
  const projectGroups = useMemo(() => {
    if (!useProjectGroups) return [];
    return buildSidebarProjectGroups(regularTreeRoots, {
      ...sharedTreeOpts,
      projects,
      pinnedTopics: pinnedItems,
      hideEmpty: filterActive || !!query.trim(),
      projectOrder,
      collapsedProjectIds,
      collapsedParentIds,
      activeTopicId,
    });
  }, [
    useProjectGroups,
    regularTreeRoots,
    sharedTreeOpts,
    projects,
    pinnedItems,
    filterActive,
    query,
    projectOrder,
    collapsedProjectIds,
    collapsedParentIds,
    activeTopicId,
  ]);

  const useTopicTree =
    !useProjectGroups && !filterActive && !query.trim() && !pinnedOnly && !archivedOnly;
  const builtTree = useMemo(() => {
    if (!useTopicTree) {
      return {
        hasTreeBranches: false,
        units: [] as SidebarTopUnit[],
        rows: [] as SidebarTreeRow[],
      };
    }
    return buildSidebarTreeRows(regularTreeRoots, collapsedParentIds, activeTopicId, sharedTreeOpts);
  }, [useTopicTree, regularTreeRoots, collapsedParentIds, activeTopicId, sharedTreeOpts]);

  const draggableProjectIds = useMemo(
    () =>
      canDragProjectGroups(viewPrefs, dragGuard)
        ? projectGroups.map((g) => g.id)
        : [],
    [viewPrefs, dragGuard, projectGroups],
  );

  return {
    pool,
    mainList,
    pinnedItems,
    pinnedTree,
    regularItems,
    regularVisibleCount,
    hiddenSubtopicsCount: hiddenSubtopics.length,
    useProjectGroups,
    projectGroups,
    useTopicTree,
    builtTree,
    draggableProjectIds,
    canDragProjectsNow: draggableProjectIds.length > 1,
  };
}

export function useSidebarState({
  projects,
  topics,
  archivedTopics,
  archivedTopicsCount,
  agents,
  topicPendingCounts,
  activeTopicId: selectedId,
  isTopicSelectionAllowed = true,
  manuallyUnreadTopicId = null,
  companionTopicId,
}: {
  projects: Project[];
  topics: Topic[];
  archivedTopics: Topic[];
  archivedTopicsCount?: number;
  agents: Agent[];
  topicPendingCounts?: ReadonlyMap<string, number>;
  activeTopicId: string | null;
  isTopicSelectionAllowed?: boolean;
  manuallyUnreadTopicId?: string | null;
  companionTopicId: string;
}) {
  const prefs = useSidebarPrefs();
  const filterState = useSidebarFilter();
  const anchorOpts = useMemo(
    () => ({
      showHiddenSubtopics: prefs.viewPrefs.showHiddenSubtopics,
      expandedHiddenParentIds: prefs.expandedHiddenParentIds,
    }),
    [prefs.viewPrefs.showHiddenSubtopics, prefs.expandedHiddenParentIds],
  );
  const anchorTopicId = useMemo(
    () =>
      filterState.query.trim()
        ? selectedId
        : sidebarAnchorId(selectedId, topics, topicPendingCounts, anchorOpts),
    [filterState.query, selectedId, topics, topicPendingCounts, anchorOpts],
  );
  const unreadExcludeTopicId =
    isTopicSelectionAllowed && selectedId && selectedId !== manuallyUnreadTopicId
      ? selectedId
      : null;
  const derived = useSidebarDerivedViews({
    topicPendingCounts,
    projects,
    topics,
    archivedTopics,
    activeTopicId: selectedId,
    unreadExcludeTopicId,
    companionTopicId,
    query: filterState.query,
    filter: filterState.filter,
    filterActive: filterState.filterActive,
    archivedOnly: filterState.archivedOnly,
    pinnedOnly: filterState.pinnedOnly,
    dragGuard: filterState.dragGuard,
    viewPrefs: prefs.viewPrefs,
    projectOrder: prefs.projectOrder,
    collapsedProjectIds: prefs.collapsedProjectIds,
    collapsedParentIds: prefs.collapsedParentIds,
    expandedHiddenParentIds: prefs.expandedHiddenParentIds,
  });

  const [locateTargetId, setLocateTargetId] = useState<string | null>(null);
  const requestLocateTopic = (topic: Topic) => {
    const target = sidebarLocateTarget(topic.id, topics, topicPendingCounts, anchorOpts);
    if (!target) return;
    if (!isSocialChatTopic(target)) {
      const { query, filter, filterActive } = filterState;
      if (query.trim() && !matchesTopicQuery(target, query)) filterState.setQuery("");
      if (
        filterActive &&
        !filterTopics(
          [target],
          [],
          "",
          filter,
          companionTopicId,
          topicPendingCounts,
          prefs.viewPrefs.showHiddenSubtopics,
        ).items.length
      ) {
        filterState.resetFilters();
      }
    }
    setLocateTargetId(target.id);
  };
  const targetId = locateTargetId ?? anchorTopicId;
  const target = useMemo(() => topics.find((t) => t.id === targetId && !t.archived)
    ?? (!locateTargetId ? archivedTopics.find((t) => t.id === targetId) : undefined),
    [topics, archivedTopics, targetId, locateTargetId],
  );

  const lookup = useSidebarLookupMeta(
    topics,
    archivedTopics,
    archivedTopicsCount,
    agents,
    derived.pool,
    topicPendingCounts,
    prefs.viewPrefs.showHiddenSubtopics,
  );

  return {
    selectedTopicId: selectedId,
    activeTopicId: selectedId,
    locateTargetId,
    setLocateTargetId,
    requestLocateTopic,
    target,
    revealTopic: (topic: Topic, persistFlatExpand = false) =>
      revealTopic(
        topic,
        topics,
        topicPendingCounts,
        prefs,
        derived.projectGroups,
        !filterState.archivedOnly && !filterState.filterActive && !filterState.query.trim(),
        persistFlatExpand
          ? {
              archivedOnly: filterState.archivedOnly,
              useTopicTree: derived.useTopicTree,
              units: derived.builtTree.units,
              regularItems: derived.regularItems,
            }
          : undefined,
      ),
    query: filterState.query,
    setQuery: filterState.setQuery,
    filter: filterState.filter,
    filterActive: filterState.filterActive,
    archivedOnly: filterState.archivedOnly,
    pinnedOnly: filterState.pinnedOnly,
    dragGuard: filterState.dragGuard,
    viewPrefs: prefs.viewPrefs,
    setProjectOrder: prefs.setProjectOrder,
    resetProjectOrder: prefs.resetProjectOrder,
    hasCustomProjectOrder: prefs.hasCustomProjectOrder,
    collapsedProjectIds: prefs.collapsedProjectIds,
    folderDisplayLimits: prefs.folderDisplayLimits,
    collapsedParentIds: prefs.collapsedParentIds,
    sectionCollapsed: prefs.sectionCollapsed,
    toggleSectionCollapsed: prefs.toggleSectionCollapsed,
    expandSection: prefs.expandSection,
    handleChangeGroupBy: prefs.handleChangeGroupBy,
    handleChangeSortBy: prefs.handleChangeSortBy,
    handleToggleShowHiddenSubtopics: prefs.handleToggleShowHiddenSubtopics,
    toggleProjectCollapsed: prefs.toggleProjectCollapsed,
    expandFolderDisplayLimit: prefs.expandFolderDisplayLimit,
    collapseFolderDisplayLimit: prefs.collapseFolderDisplayLimit,
    expandProjectSection: prefs.expandProjectSection,
    toggleParentCollapsed: prefs.toggleParentCollapsed,
    pool: derived.pool,
    mainList: derived.mainList,
    pinnedItems: derived.pinnedItems,
    pinnedTree: derived.pinnedTree,
    regularItems: derived.regularItems,
    regularVisibleCount: derived.regularVisibleCount,
    hiddenSubtopicsCount: derived.hiddenSubtopicsCount,
    useProjectGroups: derived.useProjectGroups,
    projectGroups: derived.projectGroups,
    useTopicTree: derived.useTopicTree,
    builtTree: derived.builtTree,
    draggableProjectIds: derived.draggableProjectIds,
    canDragProjectsNow: derived.canDragProjectsNow,
    statusCounts: lookup.statusCounts,
    filterProjects: lookup.filterProjects,
    unassignedCount: lookup.unassignedCount,
    projectNameById: lookup.projectNameById,
    agentById: lookup.agentById,
    toggleStatus: filterState.toggleStatus,
    toggleProject: filterState.toggleProject,
    toggleAgent: filterState.toggleAgent,
    resetFilters: filterState.resetFilters,
  };
}
