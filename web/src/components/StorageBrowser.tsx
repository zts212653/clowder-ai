import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, CheckCheck, ChevronDown, FolderSearch, ListChecks, RefreshCw, X } from "lucide-react";
import type { Agent, StorageEntry, StorageScanScope, StorageSnapshot } from "../lib/api";
import { isEntryCached, selectionKey, storageCategoryKey, type StorageCategoryKey, type StorageSortKey } from "../lib/storage";
import { SearchField } from "../ui/SearchField";
import { WorktreePRHint } from "../ui/WorktreePRHint";
import { StorageEntryRow } from "./StorageRow";
import type { BilingualFn, StorageGroupInfo } from "./StorageSummary";

const SORT_COL_CLASS: Record<StorageSortKey, string> = {
  name: "",
  mod: "storage-col-mod",
  bytes: "storage-col-bytes",
};

interface StorageScopeMenuProps {
  scopeLabel: string;
  totalCount: number;
  visibleCount: number;
  recommendedCount: number;
  reviewCount: number;
  groups: StorageGroupInfo[];
  group: string;
  only: boolean | "review";
  scanning: boolean;
  busy: boolean;
  L: BilingualFn;
  onSelectFilter: (next: boolean | "review") => void;
  onSelectGroup: (next: string) => void;
  onScanGroup: (scope: StorageScanScope) => void;
  onScanUntracked: () => void;
}

function StorageScopeMenu(p: StorageScopeMenuProps) {
  const { scopeLabel, totalCount, visibleCount, recommendedCount, reviewCount, groups, group, only, scanning, busy, L } = p;
  const [open, setOpen] = useState(false);
  const scopeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (!scopeRef.current?.contains(ev.target as Node)) setOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setOpen(false);
        scopeRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const statusItems: Array<{ key: boolean | "review"; label: string; count: number }> = [
    { key: false, label: L("全部项目", "All items"), count: totalCount },
    { key: true, label: L("推荐清理", "Recommended"), count: recommendedCount },
    { key: "review", label: L("需确认", "Needs review"), count: reviewCount },
  ];

  return (
    <div className="storage-scope" ref={scopeRef}>
      <button
        type="button"
        className="storage-scope-btn"
        aria-label={L(`筛选范围，${scopeLabel}`, `Scope: ${scopeLabel}`)}
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <b>{scopeLabel}</b>
        <span>{visibleCount}</span>
        <ChevronDown size={15} />
      </button>

      {open && (
        <div className="storage-scope-menu">
          {statusItems.map(item => (
            <button
              type="button"
              key={String(item.key)}
              className="storage-scope-opt"
              onClick={() => { setOpen(false); p.onSelectFilter(item.key); }}
            >
              {!group && only === item.key ? <Check size={14} /> : <i className="storage-scope-spacer" />}
              <span className="storage-scope-opt-label">{item.label}</span>
              <small>{item.count}</small>
            </button>
          ))}
          <hr />
          {groups.map(g => (
            <div className="storage-scope-group-row" key={g.value}>
              <button
                type="button"
                className="storage-scope-opt"
                onClick={() => { setOpen(false); p.onSelectGroup(g.value); }}
              >
                {group === g.value ? <Check size={14} /> : <i className="storage-scope-dot" style={{ background: g.color }} />}
                <span className="storage-scope-opt-label">{g.label}</span>
                <small>{g.count}</small>
              </button>
              <button
                type="button"
                className="icon-btn is-sm"
                title={L(`扫描${g.label}`, `Scan ${g.label}`)}
                aria-label={L(`扫描${g.label}`, `Scan ${g.label}`)}
                disabled={busy || scanning}
                onClick={() => { setOpen(false); p.onScanGroup(g.value); }}
              >
                <RefreshCw size={14} />
              </button>
            </div>
          ))}
          <hr />
          <button
            type="button"
            className="storage-scope-opt"
            disabled={busy || scanning}
            onClick={() => { setOpen(false); p.onScanUntracked(); }}
          >
            <FolderSearch size={14} />
            <span className="storage-scope-opt-label">{L("扫描未登记目录", "Scan unregistered folders")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export interface StorageBrowserProps {
  selectionView?: { hidden: Set<string>; uncheckHidden: () => void };
  snapshot: StorageSnapshot | undefined;
  groups: StorageGroupInfo[];
  groupByKey: Map<StorageCategoryKey, StorageGroupInfo>;
  totalCount: number;
  recommendedCount: number;
  reviewCount: number;
  worktreeCount: number;
  allCliUnmeasured: boolean;
  hasProjects: boolean;
  group: string;
  only: boolean | "review";
  query: string;
  sortOrder: StorageSortKey;
  sortDesc: boolean;
  selecting: boolean;
  selected: Set<string>;
  expanded: string[];
  sortedRows: StorageEntry[];
  visibleRecommended: StorageEntry[];
  allVisibleRecSelected: boolean;
  agents: Agent[];
  scanning: boolean;
  busy: boolean;
  reasons: Record<string, string>;
  labels: Record<string, string>;
  warnings: Record<string, string>;
  defaultColor: string;
  L: BilingualFn;
  onSelectFilter: (next: boolean | "review") => void;
  onSelectGroup: (next: string) => void;
  onChangeQuery: (val: string) => void;
  onToggleSort: (key: StorageSortKey) => void;
  onToggleSelecting: () => void;
  onToggleVisibleRecommended: () => void;
  onToggleExpand: (path: string) => void;
  onToggleSelect: (entry: StorageEntry, checked: boolean) => void;
  onScanGroup: (scope: StorageScanScope) => void;
  onScanUntracked: () => void;
  onPrioritize: (path: string) => void;
  onReveal: (path: string) => void;
  onClean: (entry: StorageEntry) => void;
  onPickProject: () => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}

function StorageToolstrip(p: StorageBrowserProps) {
  const { group, only, query, selecting, visibleRecommended, allVisibleRecSelected, scanning, busy, L } = p;
  const activeGroupInfo = group ? p.groupByKey.get(group as StorageCategoryKey) : undefined;
  const scopeLabel = activeGroupInfo
    ? activeGroupInfo.label
    : only === true
      ? L("推荐清理", "Recommended")
      : only === "review"
        ? L("需确认", "Needs review")
        : L("全部项目", "All items");
  const isFiltered = Boolean(group || only);

  return (
    <>
      <div className="storage-toolstrip">
        <StorageScopeMenu
          scopeLabel={scopeLabel}
          totalCount={p.totalCount}
          visibleCount={p.sortedRows.length}
          recommendedCount={p.recommendedCount}
          reviewCount={p.reviewCount}
          groups={p.groups}
          group={group}
          only={only}
          scanning={scanning}
          busy={busy}
          L={L}
          onSelectFilter={p.onSelectFilter}
          onSelectGroup={p.onSelectGroup}
          onScanGroup={p.onScanGroup}
          onScanUntracked={p.onScanUntracked}
        />

        {isFiltered && (
          <button
            type="button"
            className="icon-btn storage-reset-scope"
            aria-label={L("取消筛选", "Clear filter")}
            title={L("取消筛选", "Clear filter")}
            onClick={() => p.onSelectFilter(false)}
          >
            <X size={13} />
          </button>
        )}

        {activeGroupInfo && (
          <button
            type="button"
            className="icon-btn storage-group-scan"
            disabled={busy || scanning}
            aria-label={L(`扫描${activeGroupInfo.label}`, `Scan ${activeGroupInfo.label}`)}
            title={L(`扫描${activeGroupInfo.label}`, `Scan ${activeGroupInfo.label}`)}
            onClick={() => p.onScanGroup(activeGroupInfo.value)}
          >
            <RefreshCw size={14} />
          </button>
        )}

        <div className="storage-tool-spacer" />

        {only === true && visibleRecommended.length > 0 && (
          <button
            type="button"
            className="btn btn-sm ghost storage-check-all"
            disabled={busy || scanning}
            onClick={p.onToggleVisibleRecommended}
          >
            <CheckCheck size={15} />
            {allVisibleRecSelected ? L("取消全选", "Unselect all") : L("全选推荐", "Select all")}
          </button>
        )}

        <SearchField
          variant="card"
          size="md"
          className="storage-search"
          value={query}
          onChange={p.onChangeQuery}
          placeholder={L("搜索名称或路径", "Search name or path")}
        />

        <button
          type="button"
          className="btn btn-sm storage-select-mode"
          aria-pressed={selecting}
          disabled={busy}
          onClick={p.onToggleSelecting}
        >
          <ListChecks size={15} />
          {selecting ? L("取消", "Cancel") : L("多选", "Select")}
        </button>
      </div>

      {p.snapshot && (!group || group === "worktrees") && (
        <div className="storage-context-hint">
          <WorktreePRHint hint={p.snapshot} retry={() => p.onScanGroup("worktrees")} />
        </div>
      )}

      {group === "cli" && (
        <div className="storage-context-note">
          <small>{L("可能包含会话历史和凭证，仅统计占用。", "May contain history and credentials. Read only.")}</small>
          {p.allCliUnmeasured && (
            <button type="button" className="storage-link" disabled={busy || scanning} onClick={() => p.onScanGroup("cli")}>
              {L("扫描 CLI 占用", "Scan CLI")}
            </button>
          )}
        </div>
      )}

      {group === "build" && (
        <div className="storage-context-note">
          <small>{L("共享缓存需单独确认，清理后首次编译会变慢。", "Shared caches require manual selection; the next build will take longer.")}</small>
        </div>
      )}
    </>
  );
}

export function StorageBrowser(p: StorageBrowserProps) {
  const { snapshot, groupByKey, reviewCount, worktreeCount, hasProjects, group, only, query, sortOrder, sortDesc, selecting, selected, expanded, sortedRows, scanning, busy, L } = p;
  const revealLabel = L("在文件夹中显示", "Show in folder");
  const renderSortHead = (key: StorageSortKey, label: string) => (
    <button
      type="button"
      onClick={() => p.onToggleSort(key)}
      aria-label={L(`按${label}排序`, `Sort by ${label}`)}
      className={`storage-col-btn${SORT_COL_CLASS[key] ? " " + SORT_COL_CLASS[key] : ""}${sortOrder === key ? " is-sorted" : ""}`}
    >
      {label}
      {sortOrder === key && (sortDesc ? <ArrowDown size={13} /> : <ArrowUp size={13} />)}
    </button>
  );

  return (
    <div className="storage-browser">
      {p.selectionView ? (
        <div className="storage-context-hint">
          {L("全部已选项 · 取消勾选即可移出清单", "All selected items · Uncheck to remove from the list")}
          {p.selectionView.hidden.size > 0 && p.selectionView.hidden.size < sortedRows.length && (
            <button type="button" className="btn btn-sm" onClick={p.selectionView.uncheckHidden}>
              {L(`取消筛选外 ${p.selectionView.hidden.size} 项勾选`, `Uncheck ${p.selectionView.hidden.size} hidden by filters`)}
            </button>
          )}
        </div>
      ) : <StorageToolstrip {...p} />}

      {sortedRows.length > 0 ? (
        <div className={`storage-rows storage-card${selecting ? " is-selecting" : ""}`}>
          <div className="storage-grid-row storage-col-head">
            {renderSortHead("name", L("名称", "Name"))}
            <span>{L("状态", "Status")}</span>
            {renderSortHead("mod", L("最近修改", "Modified"))}
            {renderSortHead("bytes", L("大小", "Size"))}
            <span />
          </div>
          {sortedRows.map(e => {
            const catInfo = groupByKey.get(storageCategoryKey(e));
            return (
              <StorageEntryRow
                key={e.path}
                entry={e}
                open={expanded.includes(e.path)}
                selecting={selecting}
                selected={selected.has(selectionKey(e))}
                outsideFilter={p.selectionView?.hidden.has(selectionKey(e))}
                groupColor={catInfo?.color ?? p.defaultColor}
                groupLabel={catInfo?.label ?? ""}
                agents={p.agents}
                scanning={scanning}
                cached={isEntryCached(e, snapshot)}
                busy={busy}
                revealLabel={revealLabel}
                reasons={p.reasons}
                labels={p.labels}
                warnings={p.warnings}
                L={L}
                onToggleExpand={() => p.onToggleExpand(e.path)}
                onToggleSelect={checked => p.onToggleSelect(e, checked)}
                onReveal={() => p.onReveal(e.path)}
                onPrioritize={() => p.onPrioritize(e.path)}
                onClean={() => p.onClean(e)}
                onTopic={p.onTopic}
                onWorks={p.onWorks}
                onPlugins={p.onPlugins}
              />
            );
          })}
        </div>
      ) : group === "worktrees" && !query && !only && !scanning && !worktreeCount && !snapshot?.worktreeCheckFailed ? (
        <div className="storage-empty-matches storage-card">
          <FolderSearch size={26} />
          <b>
            {hasProjects
              ? L("关联目录及其一级子目录中未发现 Git 仓库", "No Git repositories in linked folders or their immediate children")
              : L("暂无关联的 Git 项目", "No linked Git projects")}
          </b>
          <button type="button" className="btn btn-sm" onClick={p.onPickProject}>
            {hasProjects ? L("重新选择目录", "Choose another folder") : L("关联项目", "Link project")}
          </button>
        </div>
      ) : (
        <div className="storage-empty-matches storage-card">
          <FolderSearch size={26} />
          <b>{L("没有匹配的项目", "No matching items")}</b>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              if (query) p.onChangeQuery("");
              else if (only === true && reviewCount > 0) p.onSelectFilter("review");
              else p.onSelectFilter(false);
            }}
          >
            {query
              ? L("清除搜索", "Clear search")
              : only === true && reviewCount > 0
                ? L(`查看需确认的 ${reviewCount} 项`, `View ${reviewCount} to review`)
                : L("显示全部", "Show all")}
          </button>
        </div>
      )}
    </div>
  );
}
