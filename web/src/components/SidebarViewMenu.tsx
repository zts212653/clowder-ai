import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  Pin,
} from "lucide-react";
import { ChatBubbleIcon } from "../ui/ChatBubbleIcon";
import { useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Agent } from "../lib/api";
import type {
  SidebarViewMenuPosition,
  SidebarViewPrefs,
  TopicGroupBy,
} from "../lib/sidebarView";
import {
  NO_PROJECT_FILTER,
  type FilterProjectOption,
  type TopicFilterState,
  type TopicSortBy,
  type TopicStatusFilter,
} from "../lib/topicFilter";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { tr, useI18n } from "../lib/i18n";
import type { Locale } from "../lib/api";
import "./SidebarViewMenu.css";

const GROUP_VALUES: TopicGroupBy[] = ["none", "project"];
const SORT_VALUES: TopicSortBy[] = ["activity", "created", "manual"];

export function getGroupLabel(value: TopicGroupBy, locale?: Locale): string {
  switch (value) {
    case "none":
      return tr("不分组", "None", locale);
    case "project":
      return tr("按项目", "By Project", locale);
  }
}

export function getSortLabel(value: TopicSortBy, locale?: Locale): string {
  switch (value) {
    case "activity":
      return tr("最近活跃", "Recent Activity", locale);
    case "created":
      return tr("创建时间", "Date Created", locale);
    case "manual":
      return tr("手动排序", "Manual Order", locale);
  }
}

interface SidebarViewMenuProps {
  popRef: RefObject<HTMLDivElement | null>;
  popPos: SidebarViewMenuPosition | null;
  viewPrefs: SidebarViewPrefs;
  onChangeGroupBy: (next: TopicGroupBy) => void;
  onChangeSortBy: (next: TopicSortBy) => void;
  hiddenSubtopicsCount: number;
  onToggleShowHiddenSubtopics: () => void;
  filter: TopicFilterState;
  filterActive: boolean;
  matchedCount: number;
  statusCounts: {
    working: number;
    unread: number;
    needsReply: number;
    pinned: number;
    archived: number;
  };
  filterProjects: FilterProjectOption[];
  unassignedCount: number;
  agents: Agent[];
  onToggleStatus: (next: Exclude<TopicStatusFilter, "">) => void;
  onToggleProject: (projectId: string) => void;
  onToggleAgent: (agentId: string) => void;
  onResetFilters: () => void;
  hasCustomProjectOrder?: boolean;
  onResetProjectOrder?: () => void;
}

function SidebarViewSubmenuRow<T extends string>({
  label,
  currentLabel,
  menuLabel,
  values,
  currentValue,
  getLabel,
  isOpen,
  flipSubLeft,
  onOpen,
  onToggle,
  onSelect,
}: {
  label: string;
  currentLabel: string;
  menuLabel: string;
  values: readonly T[];
  currentValue: T;
  getLabel: (value: T) => string;
  isOpen: boolean;
  flipSubLeft: boolean;
  onOpen: () => void;
  onToggle: () => void;
  onSelect: (value: T) => void;
}) {
  return (
    <div
      className={`sb-view-row${isOpen ? " is-active-sub" : ""}`}
      onMouseEnter={onOpen}
      onClick={onToggle}
    >
      <span>{label}</span>
      <span className="sb-view-row-val">
        <span>{currentLabel}</span>
        <ChevronRight size={12} className="sb-view-chev" />
      </span>
      {isOpen && (
        <div
          className={`custom-pop sb-view-submenu${flipSubLeft ? " is-flip-left" : ""}`}
          role="menu"
          aria-label={menuLabel}
          onClick={(e) => e.stopPropagation()}
        >
          {values.map((val) => {
            const selected = currentValue === val;
            return (
              <button
                key={val}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`sb-view-sub-opt${selected ? " is-selected" : ""}`}
                onClick={() => onSelect(val)}
              >
                <span>{getLabel(val)}</span>
                <span className="sb-view-sub-check">
                  {selected && <Check size={13} />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SidebarFilterStatusSection({
  status,
  statusCounts,
  onToggleStatus,
}: {
  status: TopicFilterState["status"];
  statusCounts: SidebarViewMenuProps["statusCounts"];
  onToggleStatus: SidebarViewMenuProps["onToggleStatus"];
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="custom-pop-sec">{L("状态", "Status")}</div>
      <div className="sb-filter-status-grid">
        <button
          type="button"
          className={`sb-filter-status-opt${status === "working" ? " is-active" : ""}`}
          onClick={() => onToggleStatus("working")}
        >
          <span className="dot" style={{ background: "var(--blue)" }} />
          <span>{L("干活中", "Working")}</span>
          <span className="sb-filter-cnt">{statusCounts.working}</span>
        </button>
        <button
          type="button"
          className={`sb-filter-status-opt${status === "unread" ? " is-active" : ""}`}
          onClick={() => onToggleStatus("unread")}
        >
          <span className="dot" style={{ background: "var(--blue)", opacity: 0.55 }} />
          <span>{L("未读", "Unread")}</span>
          <span className="sb-filter-cnt">{statusCounts.unread}</span>
        </button>
        <button
          type="button"
          className={`sb-filter-status-opt${status === "needs_reply" ? " is-active" : ""}`}
          onClick={() => onToggleStatus("needs_reply")}
        >
          <span className="dot" style={{ background: "var(--amber)" }} />
          <span>{L("待回复", "Needs Reply")}</span>
          <span className="sb-filter-cnt">{statusCounts.needsReply}</span>
        </button>
        <button
          type="button"
          className={`sb-filter-status-opt${status === "pinned" ? " is-active" : ""}`}
          onClick={() => onToggleStatus("pinned")}
        >
          <Pin size={11} />
          <span>{L("已置顶", "Pinned")}</span>
          <span className="sb-filter-cnt">{statusCounts.pinned}</span>
        </button>
      </div>
    </>
  );
}

function SidebarFilterProjectSection({
  projectIds,
  filterProjects,
  unassignedCount,
  onToggleProject,
}: {
  projectIds: string[];
  filterProjects: FilterProjectOption[];
  unassignedCount: number;
  onToggleProject: (projectId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="custom-pop-div" />
      <div className="custom-pop-sec">{L("项目", "Project")}</div>
      <div className="sb-filter-proj-list thin-scroll">
        {filterProjects.map((p) => {
          const active = projectIds.includes(p.id);
          return (
            <button
              key={p.id}
              type="button"
              className={`custom-pop-item sb-filter-proj-row${active ? " is-active" : ""}`}
              onClick={() => onToggleProject(p.id)}
            >
              <Folder size={13} className="sb-filter-row-ico" />
              <span className="sb-filter-row-label">{p.name}</span>
              <span className="sb-filter-cnt">{p.count}</span>
              <span className="sb-filter-check">
                {active && <Check size={12} />}
              </span>
            </button>
          );
        })}
        {(unassignedCount > 0 || projectIds.includes(NO_PROJECT_FILTER)) && (
          <button
            type="button"
            className={`custom-pop-item sb-filter-proj-row${projectIds.includes(NO_PROJECT_FILTER) ? " is-active" : ""}`}
            onClick={() => onToggleProject(NO_PROJECT_FILTER)}
          >
            <ChatBubbleIcon size={13} className="sb-filter-row-ico" />
            <span className="sb-filter-row-label">{L("自由话题", "Free Topics")}</span>
            <span className="sb-filter-cnt">{unassignedCount}</span>
            <span className="sb-filter-check">
              {projectIds.includes(NO_PROJECT_FILTER) && <Check size={12} />}
            </span>
          </button>
        )}
      </div>
    </>
  );
}

function SidebarFilterAgentSection({
  agentIds,
  agents,
  onToggleAgent,
}: {
  agentIds: string[];
  agents: Agent[];
  onToggleAgent: (agentId: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="custom-pop-div" />
      <div className="custom-pop-sec">{L("成员 / 统筹", "Member / Lead")}</div>
      <div className="sb-filter-avatar-row">
        {agents.map((ag) => {
          const active = agentIds.includes(ag.id);
          const name = ag.displayName || ag.name;
          return (
            <button
              key={ag.id}
              type="button"
              className={`sb-filter-avatar-btn${active ? " is-active" : ""}`}
              title={active ? L(`取消筛选 ${name}`, `Remove ${name} filter`) : L(`按 ${name} 筛选`, `Filter by ${name}`)}
              aria-label={name}
              aria-pressed={active}
              onClick={() => onToggleAgent(ag.id)}
            >
              <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
              {active && (
                <span className="sb-filter-avatar-badge" aria-hidden="true">
                  <Check size={8} strokeWidth={2.8} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}

function SidebarViewMenuMainRows({
  viewPrefs,
  hiddenSubtopicsCount,
  archivedOnly,
  archivedCount,
  openSub,
  flipSubLeft,
  setOpenSub,
  onChangeGroupBy,
  onChangeSortBy,
  onToggleShowHiddenSubtopics,
  onToggleArchived,
  hasCustomProjectOrder = false,
  onResetProjectOrder,
}: {
  viewPrefs: SidebarViewPrefs;
  hiddenSubtopicsCount: number;
  archivedOnly: boolean;
  archivedCount: number;
  openSub: "group" | "sort" | null;
  flipSubLeft: boolean;
  setOpenSub: React.Dispatch<React.SetStateAction<"group" | "sort" | null>>;
  onChangeGroupBy: (next: TopicGroupBy) => void;
  onChangeSortBy: (next: TopicSortBy) => void;
  onToggleShowHiddenSubtopics: () => void;
  onToggleArchived: () => void;
  hasCustomProjectOrder?: boolean;
  onResetProjectOrder?: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <>
      <SidebarViewSubmenuRow
        label={L("分组方式", "Group by")}
        currentLabel={getGroupLabel(viewPrefs.groupBy, resolvedLocale)}
        menuLabel={L("选择分组方式", "Choose grouping")}
        values={GROUP_VALUES}
        currentValue={viewPrefs.groupBy}
        getLabel={(val) => getGroupLabel(val, resolvedLocale)}
        isOpen={openSub === "group"}
        flipSubLeft={flipSubLeft}
        onOpen={() => setOpenSub("group")}
        onToggle={() => setOpenSub((cur) => (cur === "group" ? null : "group"))}
        onSelect={(val) => {
          onChangeGroupBy(val);
          setOpenSub(null);
        }}
      />

      <SidebarViewSubmenuRow
        label={L("排序方式", "Sort by")}
        currentLabel={getSortLabel(viewPrefs.sortBy, resolvedLocale)}
        menuLabel={L("选择排序方式", "Choose sort order")}
        values={SORT_VALUES}
        currentValue={viewPrefs.sortBy}
        getLabel={(val) => getSortLabel(val, resolvedLocale)}
        isOpen={openSub === "sort"}
        flipSubLeft={flipSubLeft}
        onOpen={() => setOpenSub("sort")}
        onToggle={() => setOpenSub((cur) => (cur === "sort" ? null : "sort"))}
        onSelect={(val) => {
          onChangeSortBy(val);
          setOpenSub(null);
        }}
      />

      <button
        type="button"
        role="switch"
        aria-checked={viewPrefs.showHiddenSubtopics}
        className="sb-view-row"
        onMouseEnter={() => setOpenSub(null)}
        onClick={onToggleShowHiddenSubtopics}
      >
        <span>{L("显示隐藏子话题", "Show hidden subtopics")}</span>
        <span className="sb-view-row-val">
          {hiddenSubtopicsCount > 0 && <span className="sb-filter-cnt">{hiddenSubtopicsCount}</span>}
          <span
            className={`sb-view-switch${viewPrefs.showHiddenSubtopics ? " is-on" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>

      <button
        type="button"
        role="switch"
        aria-checked={archivedOnly}
        className="sb-view-row"
        onMouseEnter={() => setOpenSub(null)}
        onClick={onToggleArchived}
      >
        <span>{L("只看已归档", "Archived only")}</span>
        <span className="sb-view-row-val">
          {archivedCount > 0 && <span className="sb-filter-cnt">{archivedCount}</span>}
          <span className={`sb-view-switch${archivedOnly ? " is-on" : ""}`} aria-hidden="true" />
        </span>
      </button>

      {hasCustomProjectOrder && onResetProjectOrder && viewPrefs.groupBy === "project" && (
        <button
          type="button"
          className="sb-view-row"
          onMouseEnter={() => setOpenSub(null)}
          onClick={onResetProjectOrder}
        >
          <span>{L("恢复默认项目顺序", "Reset project order")}</span>
        </button>
      )}
    </>
  );
}

function SidebarFilterDrawerContent({
  filter,
  statusCounts,
  filterProjects,
  unassignedCount,
  agents,
  onToggleStatus,
  onToggleProject,
  onToggleAgent,
}: Pick<
  SidebarViewMenuProps,
  | "filter"
  | "statusCounts"
  | "filterProjects"
  | "unassignedCount"
  | "agents"
  | "onToggleStatus"
  | "onToggleProject"
  | "onToggleAgent"
>) {
  const showProjectSection =
    filterProjects.length > 0 || unassignedCount > 0 || filter.projectIds.length > 0;
  return (
    <div className="sb-filter-drawer">
      <SidebarFilterStatusSection
        status={filter.status}
        statusCounts={statusCounts}
        onToggleStatus={onToggleStatus}
      />
      {showProjectSection && (
        <SidebarFilterProjectSection
          projectIds={filter.projectIds}
          filterProjects={filterProjects}
          unassignedCount={unassignedCount}
          onToggleProject={onToggleProject}
        />
      )}
      {agents.length > 0 && (
        <SidebarFilterAgentSection
          agentIds={filter.agentIds}
          agents={agents}
          onToggleAgent={onToggleAgent}
        />
      )}
    </div>
  );
}

export function SidebarViewMenu(props: SidebarViewMenuProps) {
  const { popRef, popPos, viewPrefs, filter, filterActive, matchedCount, statusCounts } = props;
  const { L } = useI18n();
  const [openSub, setOpenSub] = useState<"group" | "sort" | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(() => {
    const nonArchivedStatus = filter.status !== "" && filter.status !== "archived";
    return nonArchivedStatus || filter.projectIds.length > 0 || filter.agentIds.length > 0;
  });

  const nonArchivedFilterCount =
    (filter.status !== "" && filter.status !== "archived" ? 1 : 0) +
    filter.projectIds.length +
    filter.agentIds.length;

  return createPortal(
    <div
      ref={popRef}
      className="custom-pop sb-view-pop"
      data-sub-below={popPos?.subBelow || undefined}
      role="dialog"
      aria-label={L("话题分组、排序与筛选", "Group, sort, and filter topics")}
      style={
        popPos
          ? { left: `${popPos.left}px`, top: `${popPos.top}px` }
          : { left: "14px", top: "240px", visibility: "hidden" }
      }
      onMouseLeave={() => setOpenSub(null)}
    >
      <SidebarViewMenuMainRows
        viewPrefs={viewPrefs}
        hiddenSubtopicsCount={props.hiddenSubtopicsCount}
        archivedOnly={filter.status === "archived"}
        archivedCount={statusCounts.archived}
        openSub={openSub}
        flipSubLeft={popPos?.flipSubLeft ?? false}
        setOpenSub={setOpenSub}
        onChangeGroupBy={props.onChangeGroupBy}
        onChangeSortBy={props.onChangeSortBy}
        onToggleShowHiddenSubtopics={props.onToggleShowHiddenSubtopics}
        onToggleArchived={() => props.onToggleStatus("archived")}
        hasCustomProjectOrder={props.hasCustomProjectOrder}
        onResetProjectOrder={props.onResetProjectOrder}
      />

      <div className="custom-pop-div" />

      <button
        type="button"
        className="sb-view-row"
        aria-expanded={drawerOpen}
        onMouseEnter={() => setOpenSub(null)}
        onClick={() => setDrawerOpen((v) => !v)}
      >
        <span>{L("筛选", "Filter")}</span>
        <span className={`sb-view-row-val${nonArchivedFilterCount > 0 ? " is-accent" : ""}`}>
          {nonArchivedFilterCount > 0 && (
            <span>{L(`已选 ${nonArchivedFilterCount}`, `${nonArchivedFilterCount} active`)}</span>
          )}
          <ChevronDown size={13} className={`sb-view-chev${drawerOpen ? " is-open" : ""}`} />
        </span>
      </button>

      {drawerOpen && (
        <SidebarFilterDrawerContent
          filter={filter}
          statusCounts={statusCounts}
          filterProjects={props.filterProjects}
          unassignedCount={props.unassignedCount}
          agents={props.agents}
          onToggleStatus={props.onToggleStatus}
          onToggleProject={props.onToggleProject}
          onToggleAgent={props.onToggleAgent}
        />
      )}

      {filterActive && (
        <>
          <div className="custom-pop-div" />
          <div className="sb-filter-pop-foot">
            <span>{L(`匹配 ${matchedCount} 个话题`, `${matchedCount} ${matchedCount === 1 ? "topic" : "topics"} matched`)}</span>
            <button type="button" className="sb-filter-reset-link" onClick={props.onResetFilters}>
              {L("重置筛选", "Reset")}
            </button>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
