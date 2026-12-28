import { useCallback, useMemo, useState } from "react";
import { isSocialFriendMailTopic, isSocialSidebarTopic, type Agent, type Project, type Topic } from "../../lib/api";
import {
  readSidebarSectionCollapsed,
  writeSidebarSectionCollapsed,
  type SidebarCollapsibleSection,
  type SidebarSectionCollapsedState,
} from "../../lib/sidebarCatGroups";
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
  matchesTopicQuery,
  type TopicFilterState,
  type TopicSortBy,
  type TopicStatusFilter,
} from "../../lib/topicFilter";
import {
  sidebarAnchorId,
  ancestorTopicIdsForTopic,
  buildSidebarTreeRows,
  type SidebarTopUnit,
  type SidebarTreeRow,
} from "../../lib/topicTree";

function revealTopic(
  target: Topic,
  topics: Topic[],
  prefs: ReturnType<typeof useSidebarPrefs>,
  projectGroups: SidebarProjectGroup[],
) {
  if (isSocialFriendMailTopic(target)) {
    prefs.expandSection("matters");
    return "matters";
  }
  if (isSocialSidebarTopic(target)) {
    prefs.expandSection("groups");
    return "groups";
  }
  if (target.pinned && !target.archived) {
    prefs.expandSection("pinned");
    return "pinned";
  }
  if (projectGroups.length) {
    prefs.expandProjectSection(getPrimaryProjectId(target), target.groupName ?? "");
    const entry = findActiveFolderEntry(projectGroups, target.id);
    if (entry && entry.index >= FOLDER_TOPIC_INITIAL_LIMIT) {
      prefs.setFolderDisplayLimits((prev) =>
        (prev[entry.folderKey] ?? 0) > entry.index ? prev : { ...prev, [entry.folderKey]: entry.index + 1 },
      );
    }
  }
  const toExpand = target.sourceTopicId ? ancestorTopicIdsForTopic(target, topics) : [];
  if (toExpand.length === 0) return;
  prefs.setCollapsedParentIds((prev) => {
    let changed = false;
    const next = { ...prev };
    for (const id of toExpand) {
      if (next[id]) {
        next[id] = false;
        changed = true;
      }
    }
    if (!changed) return prev;
    try {
      window.localStorage.setItem("clowder.collapsedParentIds.v1", JSON.stringify(next));
    } catch {
      // ignore
    }
    return next;
  });
}

function useSidebarPrefs() {
  const [viewPrefs, setViewPrefs] = useState<SidebarViewPrefs>(() => readSidebarViewPrefs());
  const [projectOrder, setProjectOrder] = useState<string[]>(() => readSidebarProjectOrder());
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Record<string, boolean>>(() =>
    readCollapsedProjectIds(),
  );
  const [folderDisplayLimits, setFolderDisplayLimits] = useState<Record<string, number>>({});
  const [collapsedParentIds, setCollapsedParentIds] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem("clowder.collapsedParentIds.v1");
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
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

  const toggleProjectCollapsed = useCallback((projectId: string) => {
    setCollapsedProjectIds((prev) => {
      const next = { ...prev, [projectId]: !prev[projectId] };
      writeCollapsedProjectIds(next);
      return next;
    });
    setFolderDisplayLimits((prev) => clearFolderDisplayLimitsForKey(prev, projectId));
  }, []);

  const expandFolderDisplayLimit = useCallback((folderKey: string) => {
    setFolderDisplayLimits((prev) => ({
      ...prev,
      [folderKey]: computeNextFolderDisplayLimit(prev[folderKey]),
    }));
  }, []);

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

  const toggleParentCollapsed = useCallback((parentId: string) => {
    setCollapsedParentIds((prev) => {
      const next = { ...prev, [parentId]: !prev[parentId] };
      try {
        window.localStorage.setItem("clowder.collapsedParentIds.v1", JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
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
    sectionCollapsed,
    toggleSectionCollapsed,
    expandSection,
    handleChangeGroupBy,
    handleChangeSortBy,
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
) {
  const statusCounts = useMemo(
    () => computeTopicStatusCounts(topics, archivedTopics, archivedTopicsCount, pending),
    [topics, archivedTopics, archivedTopicsCount, pending],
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
}) {
  const nonGroupTopics = useMemo(
    () => topics.filter((t) => !isSocialSidebarTopic(t)),
    [topics],
  );
  const { pool, items: filteredItems } = useMemo(
    () => filterTopics(nonGroupTopics, archivedTopics, query, filter, companionTopicId, topicPendingCounts),
    [nonGroupTopics, archivedTopics, query, filter, companionTopicId, topicPendingCounts],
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

  const useProjectGroups = viewPrefs.groupBy === "project" && !pinnedOnly && !archivedOnly;
  const projectGroups = useMemo(() => {
    if (!useProjectGroups) return [];
    return buildSidebarProjectGroups(regularItems, {
      projects,
      pinnedTopics: pinnedItems,
      hideEmpty: filterActive || !!query.trim(),
      sortBy: viewPrefs.sortBy,
      projectOrder,
      collapsedProjectIds,
      collapsedParentIds,
      activeTopicId,
      unreadExcludeTopicId,
    });
  }, [
    useProjectGroups,
    projects,
    pinnedItems,
    filterActive,
    query,
    regularItems,
    viewPrefs.sortBy,
    projectOrder,
    collapsedProjectIds,
    collapsedParentIds,
    activeTopicId,
    unreadExcludeTopicId,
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
    return buildSidebarTreeRows(regularItems, collapsedParentIds, activeTopicId, {
      sortBy: viewPrefs.sortBy,
      unreadExcludeTopicId,
    });
  }, [
    useTopicTree,
    regularItems,
    collapsedParentIds,
    activeTopicId,
    viewPrefs.sortBy,
    unreadExcludeTopicId,
  ]);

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
    regularItems,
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
  const activeTopicId = useMemo(
    () => filterState.query.trim() ? selectedId : sidebarAnchorId(selectedId, topics, topicPendingCounts),
    [filterState.query, selectedId, topics, topicPendingCounts],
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
    activeTopicId,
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
  });

  const [locateTargetId, setLocateTargetId] = useState<string | null>(null);
  const requestLocateTopic = (topic: Topic) => {
    const target = sidebarLocateTarget(topic.id, topics, topicPendingCounts);
    if (!target) return;
    if (!isSocialSidebarTopic(target)) {
      const { query, filter, filterActive } = filterState;
      if (query.trim() && !matchesTopicQuery(target, query)) filterState.setQuery("");
      if (filterActive && !filterTopics([target], [], "", filter, companionTopicId, topicPendingCounts).items.length) {
        filterState.resetFilters();
      }
    }
    setLocateTargetId(target.id);
  };
  const targetId = locateTargetId ?? activeTopicId;
  const target = useMemo(() => topics.find((t) => t.id === targetId && !t.archived)
    ?? (!locateTargetId ? archivedTopics.find((t) => t.id === targetId) : undefined),
    [topics, archivedTopics, targetId, locateTargetId],
  );

  const lookup = useSidebarLookupMeta(topics, archivedTopics, archivedTopicsCount, agents, derived.pool, topicPendingCounts);

  return {
    selectedTopicId: selectedId,
    activeTopicId,
    locateTargetId,
    setLocateTargetId,
    requestLocateTopic,
    target,
    revealTopic: (topic: Topic) => revealTopic(topic, topics, prefs, derived.projectGroups),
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
    toggleProjectCollapsed: prefs.toggleProjectCollapsed,
    expandFolderDisplayLimit: prefs.expandFolderDisplayLimit,
    collapseFolderDisplayLimit: prefs.collapseFolderDisplayLimit,
    expandProjectSection: prefs.expandProjectSection,
    toggleParentCollapsed: prefs.toggleParentCollapsed,
    pool: derived.pool,
    mainList: derived.mainList,
    pinnedItems: derived.pinnedItems,
    regularItems: derived.regularItems,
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
