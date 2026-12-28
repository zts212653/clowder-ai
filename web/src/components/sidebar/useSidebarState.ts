import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isFriendTopic, isGroupTopic, type Agent, type Project, type Topic } from "../../lib/api";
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
  FOLDER_TOPIC_INITIAL_LIMIT,
  getPrimaryProjectId,
  NO_PROJECT_GROUP_ID,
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

function useActiveTopicExpansion({
  activeTopicId,
  topics,
  archivedTopics,
  useProjectGroups,
  projectGroups,
  setCollapsedProjectIds,
  setCollapsedParentIds,
  setFolderDisplayLimits,
}: {
  activeTopicId: string | null;
  topics: Topic[];
  archivedTopics: Topic[];
  useProjectGroups: boolean;
  projectGroups: SidebarProjectGroup[];
  setCollapsedProjectIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setCollapsedParentIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setFolderDisplayLimits: React.Dispatch<React.SetStateAction<Record<string, number>>>;
}) {
  const lastSelection = useRef<string | null>(null);
  const lastRevealedRef = useRef("");
  const activeMeta = useMemo(() => {
    if (!activeTopicId) {
      return { pinned: false, projectId: "", groupName: "", ancestorsKey: "" };
    }
    const active =
      topics.find((t) => t.id === activeTopicId) ??
      archivedTopics.find((t) => t.id === activeTopicId);
    if (!active) {
      return { pinned: false, projectId: "", groupName: "", ancestorsKey: "" };
    }
    const ancestors = active.sourceTopicId ? ancestorTopicIdsForTopic(active, topics) : [];
    return {
      pinned: Boolean(active.pinned && !active.archived),
      projectId: getPrimaryProjectId(active),
      groupName: active.groupName ?? "",
      ancestorsKey: ancestors.join(","),
    };
  }, [activeTopicId, topics, archivedTopics]);

  const activeFolderEntry = useMemo(
    () => (useProjectGroups && !activeMeta.pinned ? findActiveFolderEntry(projectGroups, activeTopicId) : null),
    [useProjectGroups, activeMeta.pinned, projectGroups, activeTopicId],
  );

  useEffect(() => {
    const previous = lastSelection.current;
    lastSelection.current = useProjectGroups && !activeMeta.pinned && activeMeta.projectId ? activeTopicId : null;
    if (!activeTopicId || activeMeta.pinned || !activeMeta.projectId) return;

    if (useProjectGroups) {
      const pid = activeMeta.projectId;
      setCollapsedProjectIds((prev) => {
        const next = revealSelection(prev, previous, activeTopicId, pid, activeMeta.groupName);
        if (next !== prev) writeCollapsedProjectIds(next);
        return next;
      });
    }

    if (!activeMeta.ancestorsKey) return;
    const toExpand = activeMeta.ancestorsKey.split(",").filter(Boolean);
    if (toExpand.length === 0) return;
    setCollapsedParentIds((prev) => {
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
  }, [
    activeTopicId,
    activeMeta.pinned,
    activeMeta.projectId,
    activeMeta.groupName,
    activeMeta.ancestorsKey,
    useProjectGroups,
    setCollapsedProjectIds,
    setCollapsedParentIds,
  ]);

  useEffect(() => {
    if (!useProjectGroups || !activeTopicId || activeMeta.pinned) {
      lastRevealedRef.current = "";
      return;
    }
    if (!activeFolderEntry) return;
    const sig = `${activeTopicId}::${activeFolderEntry.folderKey}`;
    if (lastRevealedRef.current === sig) return;
    lastRevealedRef.current = sig;
    const needed = activeFolderEntry.index + 1;
    if (needed <= FOLDER_TOPIC_INITIAL_LIMIT) return;
    setFolderDisplayLimits((prev) => {
      const cur = prev[activeFolderEntry.folderKey] ?? FOLDER_TOPIC_INITIAL_LIMIT;
      if (cur >= needed) return prev;
      return { ...prev, [activeFolderEntry.folderKey]: needed };
    });
  }, [
    useProjectGroups,
    activeTopicId,
    activeMeta.pinned,
    activeFolderEntry,
    setFolderDisplayLimits,
  ]);

  return activeMeta.pinned;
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
      const next = { ...prev, [projectId]: false, [projectId + "::" + sectionName]: false };
      writeCollapsedProjectIds(next);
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
    () => topics.filter((t) => !isGroupTopic(t) && !isFriendTopic(t)),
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
        ? projectGroups.filter((g) => g.id !== NO_PROJECT_GROUP_ID).map((g) => g.id)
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

  const activePinned = useActiveTopicExpansion({
    activeTopicId,
    topics,
    archivedTopics,
    useProjectGroups: derived.useProjectGroups,
    projectGroups: derived.projectGroups,
    setCollapsedProjectIds: prefs.setCollapsedProjectIds,
    setCollapsedParentIds: prefs.setCollapsedParentIds,
    setFolderDisplayLimits: prefs.setFolderDisplayLimits,
  });

  const lookup = useSidebarLookupMeta(topics, archivedTopics, archivedTopicsCount, agents, derived.pool, topicPendingCounts);

  return {
    activeTopicId,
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
    activePinned,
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
