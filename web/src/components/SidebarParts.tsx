import { Plus, SlidersHorizontal } from "lucide-react";
import { Suspense, lazy, useRef, type RefObject } from "react";
import type { Agent, Topic } from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  computeFlatSidebarWindow,
  findFlatListTopicIndex,
  FLAT_TOPIC_EXPAND_STEP,
  FLAT_TOPIC_INITIAL_LIMIT,
  flatListLimitKey,
  type FlatVisibleWindow,
} from "../lib/sidebarFolderWindow";
import { canDragUnitInZone, type SidebarViewMenuPosition } from "../lib/sidebarView";
import { SidebarFilterChips } from "./sidebar/SidebarFilterChips";
import { SidebarPinnedSection } from "./sidebar/SidebarPinnedSection";
import { FolderMoreRow, SidebarProjectGroups } from "./sidebar/SidebarProjectGroups";
import { SidebarTopicRow, type SidebarRowContext } from "./sidebar/SidebarTopicRows";
import { SidebarUnitsList } from "./sidebar/SidebarUnitsList";
import type { useSidebarState } from "./sidebar/useSidebarState";
import { useSidebarOverlayScroll } from "./sidebar/useSidebarViewMenu";
import type { TopicContextMenuState } from "../ui/TopicContextMenu";
import type { useTopicGroups } from "./sidebar/TopicGroups";
import "./sidebar/SidebarSections.css";

const SidebarViewMenu = lazy(() =>
  import("./SidebarViewMenu").then((m) => ({ default: m.SidebarViewMenu })),
);
const TopicContextMenu = lazy(() =>
  import("../ui/TopicContextMenu").then((m) => ({ default: m.TopicContextMenu })),
);

type SidebarStateResult = ReturnType<typeof useSidebarState>;
type TopicGroupsManual = ReturnType<typeof useTopicGroups>;

export function SidebarNewTopicAction({
  wrapperClassName,
  newTopicActive,
  label,
  onNewTopic,
}: {
  wrapperClassName: "sb-top-action" | "sb-footer";
  newTopicActive: boolean;
  label: string;
  onNewTopic: () => void;
}) {
  return (
    <div className={wrapperClassName}>
      <button
        type="button"
        className={`sb-new-topic-btn${newTopicActive ? " is-active" : ""}`}
        title={label}
        onClick={onNewTopic}
      >
        <Plus size={15} strokeWidth={2} />
        <span>{label}</span>
      </button>
    </div>
  );
}

function SidebarSearchAllAction({ query, onOpenSearch }: { query: string; onOpenSearch: (q?: string) => void }) {
  const { L } = useI18n();
  const trimmed = query.trim();
  if (!trimmed) return null;
  return (
    <button type="button" className="sb-empty-reset" onClick={() => onOpenSearch(trimmed)}>
      {L("在全部对话与作品中搜索", "Search all chats & works")}
    </button>
  );
}

function SidebarMainBody({
  state,
  archivedTopicsLoading,
  pinnedSectionRef,
  onNewTopicWithProject,
  onOpenSearch,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  state: SidebarStateResult;
  archivedTopicsLoading?: boolean;
  pinnedSectionRef: RefObject<HTMLDivElement | null>;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onOpenSearch: (initialQuery?: string) => void;
  onJumpToPinned: (targetTopicId?: string) => void;
  manual: TopicGroupsManual;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();

  if (state.archivedOnly && archivedTopicsLoading && state.regularItems.length === 0) {
    return (
      <div className="sb-empty">
        <span>{L("正在加载已归档话题…", "Loading archived topics…")}</span>
      </div>
    );
  }

  if (state.pinnedOnly) {
    return state.pinnedItems.length > 0 ? (
      <SidebarPinnedSection
        pinnedItems={state.pinnedItems}
        pinnedTree={state.pinnedTree}
        urgentStyle
        enableDrag={false}
        hideHeader
        sectionRef={pinnedSectionRef}
        rowCtx={rowCtx}
      />
    ) : (
      <div className="sb-empty">
        <span>{L("当前条件下没有匹配的置顶话题", "No pinned topics match current filters")}</span>
        <SidebarSearchAllAction query={state.query} onOpenSearch={onOpenSearch} />
        <button type="button" className="sb-empty-reset" onClick={state.resetFilters}>
          {L("清空筛选", "Clear filters")}
        </button>
      </div>
    );
  }

  if (state.useProjectGroups && state.projectGroups.length > 0) {
    return (
      <SidebarProjectGroups
        projectGroups={state.projectGroups}
        draggableProjectIds={state.draggableProjectIds}
        canDragProjectsNow={state.canDragProjectsNow}
        archivedOnly={state.archivedOnly}
        filterActive={state.filterActive}
        queryActive={Boolean(state.query.trim())}
        collapsedProjectIds={state.collapsedProjectIds}
        folderDisplayLimits={state.folderDisplayLimits}
        onToggleProjectCollapsed={state.toggleProjectCollapsed}
        onExpandFolderLimit={state.expandFolderDisplayLimit}
        onCollapseFolderLimit={state.collapseFolderDisplayLimit}
        onReorderProjectOrder={state.setProjectOrder}
        onNewTopicWithProject={onNewTopicWithProject}
        onJumpToPinned={onJumpToPinned}
        manual={manual}
        rowCtx={rowCtx}
      />
    );
  }

  const flatLimitKey = flatListLimitKey(state.archivedOnly);
  const flatWindowDisabled =
    Boolean(state.query.trim()) ||
    state.filter.projectIds.length > 0 ||
    state.filter.agentIds.length > 0 ||
    (state.filter.status !== "" && state.filter.status !== "archived");
  const activeTargetId =
    state.locateTargetId || rowCtx.isTopicSelectionAllowed
      ? (state.target?.id ?? state.activeTopicId)
      : null;
  const activeFlatIdx = activeTargetId
    ? findFlatListTopicIndex(
        state.builtTree.units,
        state.regularItems,
        state.useTopicTree,
        activeTargetId,
      )
    : -1;
  const renderFlatMoreRow = (win: FlatVisibleWindow<unknown>) => (
    <FolderMoreRow
      hiddenTopicCount={win.hiddenTopicCount}
      nextStepCount={win.nextStepCount}
      canCollapse={win.canCollapse}
      initialLimit={win.effectiveBaseLimit}
      onExpandMore={() =>
        state.expandFolderDisplayLimit(
          flatLimitKey,
          win.effectiveBaseLimit,
          FLAT_TOPIC_EXPAND_STEP,
        )
      }
      onCollapse={() => state.collapseFolderDisplayLimit(flatLimitKey)}
    />
  );

  if (state.useTopicTree && state.builtTree.units.length > 0) {
    const visibleWindow = computeFlatSidebarWindow(state.builtTree.units, {
      disabled: flatWindowDisabled,
      manualLimit: state.folderDisplayLimits[flatLimitKey],
      activeIndex: activeFlatIdx,
      countItem: (u) => u.allTopicIds.length,
      initialLimit: FLAT_TOPIC_INITIAL_LIMIT,
      expandStep: FLAT_TOPIC_EXPAND_STEP,
    });
    return (
      <>
        <SidebarUnitsList
          units={visibleWindow.items}
          hasTreeBranches={state.builtTree.hasTreeBranches}
          groupId="__all__"
          ctx={rowCtx}
        />
        {renderFlatMoreRow(visibleWindow)}
      </>
    );
  }

  if (!state.useTopicTree && state.regularItems.length > 0) {
    const visibleWindow = computeFlatSidebarWindow(state.regularItems, {
      disabled: flatWindowDisabled,
      manualLimit: state.folderDisplayLimits[flatLimitKey],
      activeIndex: activeFlatIdx,
      initialLimit: FLAT_TOPIC_INITIAL_LIMIT,
      expandStep: FLAT_TOPIC_EXPAND_STEP,
    });
    return (
      <>
        {visibleWindow.items.map((topic) => (
          <SidebarTopicRow
            key={topic.id}
            topic={topic}
            urgentStyle={state.filterActive}
            ctx={rowCtx}
          />
        ))}
        {renderFlatMoreRow(visibleWindow)}
      </>
    );
  }

  if (state.mainList.length > 0) return null;

  if (state.filterActive || state.query.trim()) {
    return (
      <div className="sb-empty">
        <span>{L("当前条件下没有匹配的话题", "No topics match current filters")}</span>
        <SidebarSearchAllAction query={state.query} onOpenSearch={onOpenSearch} />
        {state.filterActive && (
          <button type="button" className="sb-empty-reset" onClick={state.resetFilters}>
            {L("清空筛选", "Clear filters")}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="sb-empty">
      <span>{L("暂无活跃话题", "No active topics")}</span>
    </div>
  );
}

export function SidebarMainSection({
  state,
  archivedTopicsLoading,
  showPinnedSection,
  filterOpen,
  setFilterOpen,
  filterBtnRef,
  pinnedSectionRef,
  onNewTopicWithProject,
  onOpenSearch,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  state: SidebarStateResult;
  archivedTopicsLoading?: boolean;
  showPinnedSection: boolean;
  filterOpen: boolean;
  setFilterOpen: React.Dispatch<React.SetStateAction<boolean>>;
  filterBtnRef: RefObject<HTMLButtonElement | null>;
  pinnedSectionRef: RefObject<HTMLDivElement | null>;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onOpenSearch: (initialQuery?: string) => void;
  onJumpToPinned: (targetTopicId?: string) => void;
  manual: TopicGroupsManual;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const mainSectionTitle = state.archivedOnly
    ? L("已归档话题", "Archived topics")
    : state.filterActive
      ? L("筛选结果", "Filtered")
      : state.useProjectGroups
        ? L("项目", "Projects")
        : L("全部话题", "All topics");
  const filteredCount =
    state.archivedOnly && archivedTopicsLoading && state.pool.length === 0
      ? "…"
      : `${state.mainList.length}/${state.pool.length}`;

  return (
    <div className="sb-section">
      <div className="sb-section-head">
        <span className="sb-section-head-left">
          <span className="sb-section-head-primary">
            <span className="sb-section-head-title" title={mainSectionTitle}>
              {mainSectionTitle}
            </span>
            {state.filterActive && <span className="sb-count">{filteredCount}</span>}
          </span>
          {state.viewPrefs.showHiddenSubtopics && !state.archivedOnly && (
            <span
              className="sb-sort-hint is-accent"
              title={L("已显示全部隐藏子话题", "Showing all hidden subtopics")}
            >
              {L("含子话题", "Subtopics")}
            </span>
          )}
        </span>
        <span className="sb-section-head-right">
          <button
            ref={filterBtnRef}
            type="button"
            className={`icon-btn is-xs sb-filter-btn${filterOpen ? " is-open" : ""}${state.filterActive || state.viewPrefs.showHiddenSubtopics ? " has-filter" : ""}`}
            title={filterOpen ? undefined : L("分组、排序与筛选", "Group, sort & filter")}
            aria-label={L("分组、排序与筛选", "Group, sort & filter")}
            aria-expanded={filterOpen}
            aria-haspopup="dialog"
            onClick={() => setFilterOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} />
          </button>
        </span>
      </div>

      {state.filterActive && (
        <SidebarFilterChips
          filter={state.filter}
          projectNameById={state.projectNameById}
          agentById={state.agentById}
          onToggleStatus={state.toggleStatus}
          onToggleProject={state.toggleProject}
          onToggleAgent={state.toggleAgent}
          onResetFilters={state.resetFilters}
        />
      )}

      {state.filterActive && !state.archivedOnly && showPinnedSection && (
        <SidebarPinnedSection
          pinnedItems={state.pinnedItems}
          pinnedTree={state.pinnedTree}
          urgentStyle
          enableDrag={false}
          inFilter
          sectionRef={pinnedSectionRef}
          rowCtx={rowCtx}
        />
      )}

      <SidebarMainBody
        state={state}
        archivedTopicsLoading={archivedTopicsLoading}
        pinnedSectionRef={pinnedSectionRef}
        onNewTopicWithProject={onNewTopicWithProject}
        onOpenSearch={onOpenSearch}
        onJumpToPinned={onJumpToPinned}
        manual={manual}
        rowCtx={rowCtx}
      />
    </div>
  );
}

export function SidebarTopicListArea({
  state,
  topicsCount,
  archivedTopicsCount,
  archivedTopicsLoading,
  emptyTopicsLabel,
  canReorderTopics,
  listRef,
  pinnedSectionRef,
  filterBtnRef,
  filterOpen,
  setFilterOpen,
  onNewTopicWithProject,
  onOpenSearch,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  state: SidebarStateResult;
  topicsCount: number;
  archivedTopicsCount: number;
  archivedTopicsLoading?: boolean;
  emptyTopicsLabel: string;
  canReorderTopics: boolean;
  listRef: RefObject<HTMLDivElement | null>;
  pinnedSectionRef: RefObject<HTMLDivElement | null>;
  filterBtnRef: RefObject<HTMLButtonElement | null>;
  filterOpen: boolean;
  setFilterOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onOpenSearch: (initialQuery?: string) => void;
  onJumpToPinned: (targetTopicId?: string) => void;
  manual: TopicGroupsManual;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const fadeTopRef = useRef<HTMLDivElement | null>(null);
  const fadeBottomRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  useSidebarOverlayScroll(wrapRef, listRef, fadeTopRef, fadeBottomRef, thumbRef, !manual.batchList);
  const hasAnyTopicsInWorkspace =
    state.projectGroups.length > 0 || topicsCount > 0 || archivedTopicsCount > 0;
  const showMainSection =
    state.filterActive || state.mainList.length > 0 || hasAnyTopicsInWorkspace;
  const showPinnedSection = !state.archivedOnly && !state.pinnedOnly && state.pinnedItems.length > 0;
  const canDragGlobalPinned =
    canDragUnitInZone(true, state.viewPrefs, state.dragGuard) &&
    state.pinnedItems.length > 1 &&
    canReorderTopics;

  return (
    <div className="sb-topic-list-wrap" ref={wrapRef}>
      {manual.overlay}
      {manual.batchList || (
        <>
          <div className="sb-edge-fade is-top" ref={fadeTopRef} aria-hidden="true" />
          <div className="topic-list" ref={listRef}>
            {!state.filterActive && !state.archivedOnly && showPinnedSection && (
              <SidebarPinnedSection
                pinnedItems={state.pinnedItems}
                pinnedTree={state.pinnedTree}
                urgentStyle={false}
                enableDrag={canDragGlobalPinned}
                collapsed={state.sectionCollapsed.pinned}
                onToggleCollapsed={() => state.toggleSectionCollapsed("pinned")}
                sectionRef={pinnedSectionRef}
                rowCtx={rowCtx}
              />
            )}
            {!hasAnyTopicsInWorkspace && !state.filterActive && (
              <div className="sb-empty">
                <span>{state.query.trim() ? L("没有匹配的话题", "No matching topics") : emptyTopicsLabel}</span>
                <SidebarSearchAllAction query={state.query} onOpenSearch={onOpenSearch} />
              </div>
            )}
            {showMainSection && (
              <SidebarMainSection
                state={state}
                archivedTopicsLoading={archivedTopicsLoading}
                showPinnedSection={showPinnedSection}
                filterOpen={filterOpen}
                setFilterOpen={setFilterOpen}
                filterBtnRef={filterBtnRef}
                pinnedSectionRef={pinnedSectionRef}
                onNewTopicWithProject={onNewTopicWithProject}
                onOpenSearch={onOpenSearch}
                onJumpToPinned={onJumpToPinned}
                manual={manual}
                rowCtx={rowCtx}
              />
            )}
          </div>
          <div className="sb-edge-fade is-bottom" ref={fadeBottomRef} aria-hidden="true" />
          <div className="sb-overlay-thumb" ref={thumbRef} aria-hidden="true" />
        </>
      )}
    </div>
  );
}

export function SidebarOverlays({
  filterOpen,
  popRef,
  popPos,
  state,
  agents,
  manualContext,
  ctxMenu,
  ctxMenuTopic,
  ctxMenuFriendPeerName,
  onOpenFriendChat,
  activeTopicId,
  chatViewActive,
  newTopicActive,
  manuallyUnreadTopicId,
  onInsertTopicRef,
  onCloseContextMenu,
  onTogglePin,
  onToggleMute,
  onStartRename,
  onChooseProject,
  onSpawnSubtopic,
  onDetachTopic,
  onMarkTopicUnread,
  onMarkTopicRead,
  onArchiveTopic,
  onUnarchiveTopic,
  onDeleteTopic,
  onNotify,
}: {
  filterOpen: boolean;
  popRef: RefObject<HTMLDivElement | null>;
  popPos: SidebarViewMenuPosition | null;
  state: SidebarStateResult;
  agents: Agent[];
  manualContext: (t: Topic, organizeAll: boolean) => void;
  ctxMenu: TopicContextMenuState | null;
  ctxMenuTopic?: Topic;
  ctxMenuFriendPeerName?: string;
  onOpenFriendChat?: () => void;
  activeTopicId: string | null;
  chatViewActive: boolean;
  newTopicActive: boolean;
  manuallyUnreadTopicId: string | null;
  onInsertTopicRef?: (t: Topic) => void;
  onCloseContextMenu: () => void;
  onTogglePin: (t: Topic) => void;
  onToggleMute?: (t: Topic) => void | Promise<void>;
  onStartRename: (t: Topic) => void;
  onChooseProject: (menu: TopicContextMenuState) => void;
  onSpawnSubtopic?: (sourceTopic: Topic) => void;
  onDetachTopic?: (topic: Topic) => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  onArchiveTopic: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onNotify: (
    text: string,
    isError?: boolean,
    action?: { label: string; onClick: () => void },
  ) => void;
}) {
  return (
    <>
      {filterOpen && (
        <Suspense fallback={null}>
          <SidebarViewMenu
            popRef={popRef}
            popPos={popPos}
            viewPrefs={state.viewPrefs}
            onChangeGroupBy={state.handleChangeGroupBy}
            onChangeSortBy={state.handleChangeSortBy}
            hiddenSubtopicsCount={state.hiddenSubtopicsCount}
            onToggleShowHiddenSubtopics={state.handleToggleShowHiddenSubtopics}
            filter={state.filter}
            filterActive={state.filterActive}
            matchedCount={state.mainList.length}
            statusCounts={state.statusCounts}
            filterProjects={state.filterProjects}
            unassignedCount={state.unassignedCount}
            agents={agents}
            onToggleStatus={state.toggleStatus}
            onToggleProject={state.toggleProject}
            onToggleAgent={state.toggleAgent}
            onResetFilters={state.resetFilters}
            hasCustomProjectOrder={state.hasCustomProjectOrder}
            onResetProjectOrder={state.resetProjectOrder}
          />
        </Suspense>
      )}
      {ctxMenu && (
        <Suspense fallback={null}>
          <TopicContextMenu
            onGroup={manualContext}
            menu={ctxMenu}
            liveTopic={ctxMenuTopic}
            friendPeerName={ctxMenuFriendPeerName}
            onOpenFriendChat={onOpenFriendChat}
            canInsertToComposer={Boolean(
              onInsertTopicRef &&
                (newTopicActive ||
                  (chatViewActive && activeTopicId && ctxMenu.topic.id !== activeTopicId)),
            )}
            isManuallyUnread={ctxMenu.topic.id === manuallyUnreadTopicId}
            onClose={onCloseContextMenu}
            onTogglePin={onTogglePin}
            onToggleMute={onToggleMute ? (tp) => { void onToggleMute(tp); } : undefined}
            onStartRename={onStartRename}
            onChooseProject={onChooseProject}
            onSpawnSubtopic={onSpawnSubtopic}
            onDetachTopic={onDetachTopic}
            onInsertTopicRef={onInsertTopicRef}
            onMarkTopicUnread={onMarkTopicUnread}
            onMarkTopicRead={onMarkTopicRead}
            onArchiveTopic={onArchiveTopic}
            onUnarchiveTopic={onUnarchiveTopic}
            onDeleteTopic={onDeleteTopic}
            onNotify={onNotify}
          />
        </Suspense>
      )}
    </>
  );
}
