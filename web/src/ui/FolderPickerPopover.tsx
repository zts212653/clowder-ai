import {
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  Search,
  Trash2,
} from "lucide-react";
import { ChatBubbleIcon } from "./ChatBubbleIcon";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type DirListing, type Project } from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import "./FolderPickerPopover.css";

export function shortenHomePath(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

interface FolderPickerPopoverProps {
  projects: Project[];
  selectedPaths: string[];
  disabledPaths?: string[];
  recentProjectIds?: string[];
  allowNone?: boolean;
  alignUp?: boolean;
  onSelectProject: (project: Project) => void | Promise<void>;
  onSelectPath: (dirPath: string) => void | Promise<void>;
  onSelectNone?: () => void;
  onDeleteProject?: (project: Project) => void | Promise<void>;
  onClose: () => void;
}

interface ProjectRowProps {
  project: Project;
  isSelected: boolean;
  isDisabled: boolean;
  isKb: boolean;
  idx: number;
  confirming: boolean;
  deleting: boolean;
  canDelete: boolean;
  onSelect: () => void;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}

function FolderPickerProjectRow({
  project: p,
  isSelected,
  isDisabled,
  isKb,
  idx,
  confirming,
  deleting,
  canDelete,
  onSelect,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: ProjectRowProps) {
  const { L } = useI18n();
  if (confirming) {
    return (
      <div className="fp-menu-row is-confirm" role="group" aria-label={L("确认移除项目登记", "Confirm project removal")}>
        <span className="fp-confirm-text" title={p.path}>
          {L(`移除「${p.name}」登记？（不删本地文件）`, `Remove "${p.name}"? (Files stay)`)}
        </span>
        <div className="fp-confirm-acts">
          <button
            type="button"
            className="fp-confirm-btn"
            disabled={deleting}
            onClick={onCancelDelete}
          >
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="fp-confirm-btn is-danger"
            disabled={deleting}
            onClick={onConfirmDelete}
          >
            {deleting ? L("移除中…", "Removing…") : L("移除", "Remove")}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className={`fp-menu-row${isSelected ? " is-selected" : ""}${isKb ? " is-kb" : ""}${isDisabled ? " is-disabled" : ""}`}>
      <button
        type="button"
        data-fp-idx={idx}
        className={`fp-menu-item${isSelected ? " is-selected" : ""}${isKb ? " is-kb" : ""}${isDisabled ? " is-disabled" : ""}`}
        disabled={isDisabled}
        onClick={onSelect}
      >
        <Folder size={14} className={isSelected ? "fp-ico-accent" : "fp-ico"} />
        <span className="fp-item-text">
          <span className="fp-item-name">{p.name}</span>
          <span className="fp-item-sub" title={p.path}>
            {shortenHomePath(p.path)}
          </span>
        </span>
        {isDisabled ? (
          <span className="fp-item-state">{L("已挂", "Attached")}</span>
        ) : isSelected ? (
          <Check size={14} color="var(--blue)" strokeWidth={2.2} style={{ flexShrink: 0 }} />
        ) : null}
      </button>
      {canDelete && (
        <button
          type="button"
          className="fp-item-rm"
          title={L("移除项目登记（不删本地文件）", "Remove project entry (keeps local files)")}
          aria-label={L(`移除项目 ${p.name}`, `Remove project ${p.name}`)}
          onClick={(e) => {
            e.stopPropagation();
            onRequestDelete();
          }}
        >
          <Trash2 size={12} />
        </button>
      )}
    </div>
  );
}

type FlatOption =
  | { kind: "none" }
  | { kind: "project"; project: Project; disabled: boolean };

function useFolderPickerListData({
  projects,
  disabledPaths,
  recentProjectIds,
  showNoneRow,
  query,
}: {
  projects: Project[];
  disabledPaths: string[];
  recentProjectIds: string[];
  showNoneRow: boolean;
  query: string;
}) {
  const disabledSet = useMemo(() => new Set(disabledPaths), [disabledPaths]);
  const trimmedQuery = query.trim().toLowerCase();

  const filteredProjects = useMemo(() => {
    if (!trimmedQuery) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(trimmedQuery) ||
        p.path.toLowerCase().includes(trimmedQuery),
    );
  }, [projects, trimmedQuery]);

  const { recentProjects, otherProjects, hasRecentSplit } = useMemo(() => {
    if (trimmedQuery || recentProjectIds.length === 0) {
      return {
        recentProjects: [] as Project[],
        otherProjects: filteredProjects,
        hasRecentSplit: false,
      };
    }
    const recentSet = new Set(recentProjectIds);
    const byId = new Map(projects.map((p) => [p.id, p]));
    const recents = recentProjectIds
      .map((id) => byId.get(id))
      .filter((p): p is Project => Boolean(p));
    const others = projects.filter((p) => !recentSet.has(p.id));
    if (recents.length === 0 || others.length === 0) {
      return {
        recentProjects: [] as Project[],
        otherProjects: filteredProjects,
        hasRecentSplit: false,
      };
    }
    return { recentProjects: recents, otherProjects: others, hasRecentSplit: true };
  }, [trimmedQuery, recentProjectIds, projects, filteredProjects]);

  const flatOptions = useMemo<FlatOption[]>(() => {
    const out: FlatOption[] = [];
    if (!trimmedQuery && showNoneRow) out.push({ kind: "none" });
    const ordered = hasRecentSplit ? [...recentProjects, ...otherProjects] : filteredProjects;
    for (const p of ordered) {
      out.push({ kind: "project", project: p, disabled: disabledSet.has(p.path) });
    }
    return out;
  }, [trimmedQuery, showNoneRow, hasRecentSplit, recentProjects, otherProjects, filteredProjects, disabledSet]);

  const indexMap = useMemo(() => {
    const map = new Map<string, number>();
    flatOptions.forEach((opt, i) => {
      map.set(opt.kind === "none" ? "__none__" : opt.project.id, i);
    });
    return map;
  }, [flatOptions]);

  return {
    disabledSet,
    trimmedQuery,
    filteredProjects,
    recentProjects,
    otherProjects,
    hasRecentSplit,
    flatOptions,
    indexMap,
  };
}

function FolderPickerFallbackBrowser({ actions }: { actions: ReturnType<typeof useFolderPickerActions> }) {
  const { dirListing, loadingDir, errMsg, openFallbackBrowser, setBrowseMode, selectPath } = actions;
  const { L } = useI18n();
  return (
    <>
      <div className="fp-browse-head">
        <button
          type="button"
          className="fp-browse-back"
          title={L("返回上一级", "Up one level")}
          onClick={() => {
            if (dirListing?.parent) void openFallbackBrowser(dirListing.parent);
            else setBrowseMode(false);
          }}
        >
          <ChevronLeft size={14} />
          <span>{dirListing ? shortenHomePath(dirListing.path) : L("加载中…", "Loading…")}</span>
        </button>
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={loadingDir || !dirListing?.path}
          onClick={() => {
            if (dirListing?.path) void selectPath(dirListing.path);
          }}
        >
          {L("选择此目录", "Select folder")}
        </button>
      </div>
      {errMsg && <div className="fp-err">{errMsg}</div>}
      <div className="fp-menu-list">
        {loadingDir ? (
          <div className="fp-empty">{L("正在读取目录…", "Loading folders…")}</div>
        ) : !dirListing || dirListing.dirs.length === 0 ? (
          <div className="fp-empty">{L("此目录下没有子文件夹", "No subfolders here")}</div>
        ) : (
          dirListing.dirs.map((d) => (
            <button
              key={d.path}
              type="button"
              className="fp-menu-item"
              onClick={() => void openFallbackBrowser(d.path)}
            >
              <Folder size={14} className="fp-ico" />
              <span className="fp-item-name">{d.name}</span>
              <span style={{ flex: 1 }} />
              <ChevronRight size={13} className="fp-ico-muted" />
            </button>
          ))
        )}
      </div>
    </>
  );
}

function FolderPickerNoneRow({
  idx,
  noneSelected,
  isKb,
  onSelect,
}: {
  idx: number | undefined;
  noneSelected: boolean;
  isKb: boolean;
  onSelect: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button
        type="button"
        data-fp-idx={idx}
        className={`fp-menu-item${noneSelected ? " is-selected" : ""}${isKb ? " is-kb" : ""}`}
        onClick={onSelect}
      >
        <ChatBubbleIcon size={14} className={noneSelected ? "fp-ico-accent" : "fp-ico"} />
        <span className="fp-item-text">
          <span className="fp-item-name">{L("自由话题（不关联目录）", "Free Topics (no folder)")}</span>
          <span className="fp-item-sub">{L("自由问答", "General Q&A")}</span>
        </span>
        {noneSelected && (
          <Check size={14} color="var(--blue)" strokeWidth={2.2} style={{ flexShrink: 0 }} />
        )}
      </button>
      <div className="fp-menu-sep" />
    </>
  );
}

function FolderPickerProjectList({
  projectsCount,
  listData,
  selectedSet,
  showNoneRow,
  noneSelected,
  kbIndex,
  confirmDeleteId,
  deletingId,
  canDelete,
  listRef,
  onActivateOption,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: {
  projectsCount: number;
  listData: ReturnType<typeof useFolderPickerListData>;
  selectedSet: Set<string>;
  showNoneRow: boolean;
  noneSelected: boolean;
  kbIndex: number;
  confirmDeleteId: string | null;
  deletingId: string | null;
  canDelete: boolean;
  listRef: React.RefObject<HTMLDivElement | null>;
  onActivateOption: (opt: FlatOption) => void;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (p: Project) => void;
  onCancelDelete: () => void;
}) {
  const { L } = useI18n();
  const renderRow = (p: Project) => {
    const isDisabled = listData.disabledSet.has(p.path);
    const idx = listData.indexMap.get(p.id) ?? -1;
    return (
      <FolderPickerProjectRow
        key={p.id}
        project={p}
        isSelected={selectedSet.has(p.path)}
        isDisabled={isDisabled}
        isKb={idx >= 0 && idx === kbIndex}
        idx={idx}
        confirming={confirmDeleteId === p.id}
        deleting={deletingId === p.id}
        canDelete={canDelete}
        onSelect={() => onActivateOption({ kind: "project", project: p, disabled: isDisabled })}
        onRequestDelete={() => onRequestDelete(p.id)}
        onConfirmDelete={() => onConfirmDelete(p)}
        onCancelDelete={onCancelDelete}
      />
    );
  };

  return (
    <div className="fp-menu-list" ref={listRef}>
      {!listData.trimmedQuery && showNoneRow && (
        <FolderPickerNoneRow
          idx={listData.indexMap.get("__none__")}
          noneSelected={noneSelected}
          isKb={kbIndex === listData.indexMap.get("__none__")}
          onSelect={() => onActivateOption({ kind: "none" })}
        />
      )}

      {listData.filteredProjects.length === 0 ? (
        <div className="fp-empty">
          {projectsCount === 0
            ? L("暂无已挂载项目，点下方选择本地目录", "No projects yet — pick a local folder below")
            : L("没有匹配的目录，可从下方添加本地目录", "No matching folders — add a local folder below")}
        </div>
      ) : listData.hasRecentSplit ? (
        <>
          <div className="fp-sec-label">
            <span>{L("最近常用", "Recent")}</span>
            <span>{listData.recentProjects.length}</span>
          </div>
          {listData.recentProjects.map(renderRow)}
          <div className="fp-sec-label is-spaced">
            <span>{L("全部已挂目录", "All projects")}</span>
            <span>{listData.otherProjects.length}</span>
          </div>
          {listData.otherProjects.map(renderRow)}
        </>
      ) : (
        listData.filteredProjects.map(renderRow)
      )}
    </div>
  );
}

function useFolderPickerActions({
  onSelectProject,
  onSelectPath,
  onSelectNone,
  onDeleteProject,
  onClose,
}: Pick<FolderPickerPopoverProps, "onSelectPath" | "onSelectNone" | "onDeleteProject"> &
  Partial<Pick<FolderPickerPopoverProps, "onSelectProject" | "onClose">>) {
  const [picking, setPicking] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [browseMode, setBrowseMode] = useState(false);
  const [dirListing, setDirListing] = useState<DirListing | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);

  const activateOption = async (opt: FlatOption) => {
    if (opt.kind === "none") {
      onSelectNone?.();
      onClose?.();
      return;
    }
    if (opt.disabled) return;
    await onSelectProject?.(opt.project);
    onClose?.();
  };

  const openFallbackBrowser = async (path?: string) => {
    setBrowseMode(true);
    setLoadingDir(true);
    setErrMsg("");
    try {
      setDirListing(await api.listDirs(path));
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingDir(false);
    }
  };

  const selectPath = async (path: string) => {
    try {
      await onSelectPath(path);
      onClose?.();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleNativePick = async () => {
    if (picking) return;
    setPicking(true);
    setErrMsg("");
    try {
      if (relayClient.isRemoteMode()) {
        await openFallbackBrowser();
        return;
      }
      const res = await api.pickFolder();
      if (res.unsupported) {
        await openFallbackBrowser();
        return;
      }
      if (res.canceled || !res.path) return;
      await selectPath(res.path);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  };

  const handleConfirmDelete = async (p: Project) => {
    if (!onDeleteProject || deletingId) return;
    setDeletingId(p.id);
    setErrMsg("");
    try {
      await onDeleteProject(p);
      setConfirmDeleteId(null);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setDeletingId(null);
    }
  };

  return {
    picking,
    errMsg,
    setErrMsg,
    confirmDeleteId,
    setConfirmDeleteId,
    deletingId,
    browseMode,
    setBrowseMode,
    dirListing,
    loadingDir,
    activateOption,
    openFallbackBrowser,
    handleNativePick,
    selectPath,
    handleConfirmDelete,
  };
}

function useFolderPickerDismiss(
  rootRef: React.RefObject<HTMLDivElement | null>,
  confirmDeleteId: string | null,
  browseMode: boolean,
  onCancelDelete: () => void,
  onExitBrowse: () => void,
  onClose: () => void,
) {
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.key !== "Escape") return;
      e.stopPropagation();
      if (confirmDeleteId) onCancelDelete();
      else if (browseMode) onExitBrowse();
      else onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [rootRef, confirmDeleteId, browseMode, onCancelDelete, onExitBrowse, onClose]);
}

function FolderPickerSearchHeader({
  query,
  onQueryChange,
  onKeyDown,
}: {
  query: string;
  onQueryChange: (val: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="fp-search">
      <Search size={13} className="fp-ico-muted" />
      <input
        autoFocus
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={L("搜索目录名或路径…", "Filter by folder name or path…")}
        aria-label={L("筛选项目", "Filter projects")}
      />
      <span className="fp-kbd-hint" aria-hidden="true">
        ↑↓ ↵
      </span>
    </div>
  );
}

function FolderPickerFooter({
  picking,
  showNoneRow,
  onPick,
}: {
  picking: boolean;
  showNoneRow: boolean;
  onPick: () => void;
}) {
  const { L } = useI18n();
  const isRemote = relayClient.isRemoteMode();
  return (
    <div className="fp-foot">
      <button type="button" className="fp-finder-action" disabled={picking} onClick={onPick}>
        <FolderOpen size={13} />
        <span>
          {picking
            ? isRemote
              ? L("正在读取远端目录…", "Loading remote folders…")
              : L("正在打开目录选择器…", "Opening folder picker…")
            : isRemote
              ? showNoneRow
                ? L("浏览其他远端目录…", "Browse another remote folder…")
                : L("浏览远端目录…", "Browse remote folder…")
              : showNoneRow
                ? L("添加其他本地目录…", "Add another local folder…")
                : L("选择本地目录…", "Choose local folder…")}
        </span>
      </button>
    </div>
  );
}

export function LocalFolderPicker({ onSelectPath }: Pick<FolderPickerPopoverProps, "onSelectPath">) {
  const actions = useFolderPickerActions({ onSelectPath });
  if (actions.browseMode) return <FolderPickerFallbackBrowser actions={actions} />;
  return <>
    {actions.errMsg && <div role="alert" className="fp-err">{actions.errMsg}</div>}
    <FolderPickerFooter picking={actions.picking} showNoneRow={false} onPick={() => void actions.handleNativePick()} />
  </>;
}

function createFolderSearchKeyHandler(
  flatOptions: FlatOption[],
  kbIndex: number,
  setKbIndex: React.Dispatch<React.SetStateAction<number>>,
  activateOption: (opt: FlatOption) => Promise<void>,
) {
  return (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e) || flatOptions.length === 0) return;
    const len = flatOptions.length;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setKbIndex((prev) => (prev < 0 ? 0 : (prev + 1) % len));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setKbIndex((prev) => (prev < 0 ? len - 1 : (prev - 1 + len) % len));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const opt = flatOptions[kbIndex < 0 ? 0 : kbIndex];
      if (opt) void activateOption(opt);
    }
  };
}

/**
 * Layered folder picker popover:
 * - Top: quiet filter input with ↑↓ ↵ keyboard navigation
 * - Middle: optional "自由话题（不关联目录）" row + "最近常用" / "全部已挂目录" grouping + right-aligned paths
 * - Bottom: full-width native OS folder picker (gracefully falls back to 2-view dir browser if unsupported)
 */
export function FolderPickerPopover(props: FolderPickerPopoverProps) {
  const { projects, selectedPaths, disabledPaths = [], recentProjectIds = [], allowNone = false, alignUp = false } = props;
  const [query, setQuery] = useState("");
  const [kbIndex, setKbIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const act = useFolderPickerActions(props);

  useFolderPickerDismiss(
    rootRef,
    act.confirmDeleteId,
    act.browseMode,
    () => act.setConfirmDeleteId(null),
    () => act.setBrowseMode(false),
    props.onClose,
  );

  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const showNoneRow = allowNone && Boolean(props.onSelectNone);
  const listData = useFolderPickerListData({
    projects,
    disabledPaths,
    recentProjectIds,
    showNoneRow,
    query,
  });

  useEffect(() => {
    if (kbIndex < 0 || !listRef.current) return;
    listRef.current.querySelector<HTMLElement>(`[data-fp-idx="${kbIndex}"]`)?.scrollIntoView({
      block: "nearest",
    });
  }, [kbIndex]);

  const handleSearchKeyDown = createFolderSearchKeyHandler(
    listData.flatOptions,
    kbIndex,
    setKbIndex,
    act.activateOption,
  );

  return (
    <div ref={rootRef} className={`fp-pop${alignUp ? " is-up" : ""}`} onClick={(e) => e.stopPropagation()}>
      {act.browseMode ? (
        <FolderPickerFallbackBrowser actions={act} />
      ) : (
        <>
          <FolderPickerSearchHeader
            query={query}
            onQueryChange={(val) => {
              setQuery(val);
              setKbIndex(val.trim() ? 0 : -1);
            }}
            onKeyDown={handleSearchKeyDown}
          />
          {act.errMsg && <div className="fp-err">{act.errMsg}</div>}
          <FolderPickerProjectList
            projectsCount={projects.length}
            listData={listData}
            selectedSet={selectedSet}
            showNoneRow={showNoneRow}
            noneSelected={showNoneRow && selectedPaths.length === 0}
            kbIndex={kbIndex}
            confirmDeleteId={act.confirmDeleteId}
            deletingId={act.deletingId}
            canDelete={Boolean(props.onDeleteProject)}
            listRef={listRef}
            onActivateOption={(opt) => void act.activateOption(opt)}
            onRequestDelete={(id) => {
              act.setErrMsg("");
              act.setConfirmDeleteId(id);
            }}
            onConfirmDelete={(p) => void act.handleConfirmDelete(p)}
            onCancelDelete={() => act.setConfirmDeleteId(null)}
          />
          <FolderPickerFooter
            picking={act.picking}
            showNoneRow={showNoneRow}
            onPick={() => void act.handleNativePick()}
          />
        </>
      )}
    </div>
  );
}
