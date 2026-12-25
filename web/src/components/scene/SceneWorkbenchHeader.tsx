import {
  AppWindow,
  ArrowRightToLine,
  Minus,
  XCircle,
  ChevronsLeft,
  ChevronsRight,
  FileDiff,
  Files,
  Globe,
  Layers,
  MoreHorizontal,
  PanelRight,
  Pin,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { getBatchCloseCounts, isTabPinned, type CloseScope, type WorkbenchTab } from "../../lib/workbenchTabs";
import { useFileActions } from "../../ui/FileContextMenu";
import { FileTypeIcon } from "../../ui/FileTypeIcon";
import { FolderPickerPopover } from "../../ui/FolderPickerPopover";
import type { PanelTab } from "./sceneUtils";

interface SceneWorkbenchHeaderProps {
  topic: Topic;
  projects: Project[];
  attachedPaths: string[];
  workbenchTabs: WorkbenchTab[];
  activeWorkbenchTabId?: string;
  activeWorkbenchTab: WorkbenchTab | null;
  activeTab: PanelTab | "viewer";
  isViewingTab: boolean;
  topicWorksCount: number;
  changeCount: number;
  refPickerOpen: boolean;
  expanded: boolean;
  onSelectWorkbenchTab: (id?: string) => void;
  onNewTerminal?: () => void;
  onNewBrowser?: () => void;
  onCloseWorkbenchTab: (id: string, scope?: CloseScope) => void;
  onPinWorkbenchTab: (id: string) => void;
  onSelectPanelTab: (tab: PanelTab) => void;
  onLoadChanges: () => void;
  onRefPickerOpenChange: (open: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onToggleExpanded?: () => void;
  onClose: () => void;
}

function getWorkbenchTabTooltip(tab: WorkbenchTab, L: ReturnType<typeof useI18n>["L"]): string {
  if (tab.kind === "browser") {
    const base = tab.url || tab.title;
    if (tab.paused) return L(`${base}（已暂停操控）`, `${base} (Paused)`);
    if (tab.operation) return L(`${base}（Agent 操控中）`, `${base} (Agent controlling)`);
    if (tab.owner) return L(`${base}（Agent 托管页）`, `${base} (Agent-managed tab)`);
    return base;
  }
  if (tab.kind === "diff") {
    return L(`${tab.repoName}/${tab.relPath}（Git 更改）`, `${tab.repoName}/${tab.relPath} (Git changes)`);
  }
  if (tab.kind === "file") return tab.fileRef;
  if (tab.kind === "terminal") return L(`终端 · ${tab.cwd || "~"}`, `Terminal · ${tab.cwd || "~"}`);
  if (tab.kind === "work") {
    return L(
      `作品 · ${tab.title}${tab.version ? ` v${tab.version}` : ""}`,
      `Work · ${tab.title}${tab.version ? ` v${tab.version}` : ""}`,
    );
  }
  return L(`交互视图 · ${tab.title}`, `Interactive view · ${tab.title}`);
}

function WorkbenchTabIcon({ tab }: { tab: WorkbenchTab }) {
  if (tab.kind === "browser") return <Globe size={14} className="wb-tab-ico" />;
  if (tab.kind === "terminal") return <Terminal size={13.5} strokeWidth={1.85} className="wb-tab-ico is-term" />;
  if (tab.kind === "diff") return <FileDiff size={13.5} strokeWidth={1.85} className="wb-tab-ico is-diff" />;
  if (tab.kind === "work") return <Layers size={13.5} strokeWidth={1.85} className="wb-tab-ico is-work" />;
  if (tab.kind === "visual") return <AppWindow size={13.5} strokeWidth={1.85} className="wb-tab-ico is-visual" />;
  return <FileTypeIcon name={tab.title} size={14} />;
}

function WorkbenchTabItem({
  tab,
  idx,
  activeWorkbenchTabId,
  onSelect,
  onClose,
  onMenu,
  onPin,
  onKeyDown,
}: {
  tab: WorkbenchTab;
  idx: number;
  activeWorkbenchTabId?: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onMenu: (e: React.MouseEvent, tab: WorkbenchTab) => void;
  onPin: (id: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>, tabId: string) => void;
}) {
  const { L } = useI18n();
  const isActive = activeWorkbenchTabId === tab.id;
  const isTabFocusable = isActive || (!activeWorkbenchTabId && idx === 0);
  const pinned = isTabPinned(tab);

  return (
    <div
      role="tab"
      tabIndex={isTabFocusable ? 0 : -1}
      aria-selected={isActive}
      data-wb-tab-id={tab.id}
      className={`wb-tab${isActive ? " is-active" : ""}${pinned ? " is-pinned" : ""}`}
      data-native-tooltip={tab.kind === "browser" || undefined}
      title={getWorkbenchTabTooltip(tab, L)}
      onClick={() => onSelect(tab.id)}
      onContextMenu={e => onMenu(e, tab)}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          if (!pinned) onClose(tab.id);
        }
      }}
      onKeyDown={(e) => onKeyDown(e, tab.id)}
    >
      <WorkbenchTabIcon tab={tab} />
      <span className="wb-tab-name">{tab.title}</span>
      {tab.kind === "browser" && tab.paused ? (
        <span className="wb-tab-dot is-paused" title={L("已暂停操作", "Paused")} aria-hidden="true" />
      ) : tab.kind === "browser" && tab.operation ? (
        <span className="wb-tab-dot is-active-op" title={L("猫猫正在操作", "Agent controlling")} aria-hidden="true" />
      ) : tab.kind === "browser" && tab.owner ? (
        <span className="wb-tab-dot is-managed" title={L("Agent 托管页", "Agent-managed tab")} aria-hidden="true" />
      ) : null}
      {tab.kind === "terminal" && (
        <span className="wb-tab-term-dot" data-status={tab.status || "running"} aria-hidden="true" />
      )}
      <button
        type="button"
        className={`wb-tab-btn${pinned ? " is-pinned" : ""}`}
        data-native-tooltip={tab.kind === "browser" || undefined}
        title={pinned ? L("取消固定", "Unpin") : L("固定标签", "Pin tab")}
        aria-label={pinned ? L(`取消固定 ${tab.title}`, `Unpin ${tab.title}`) : L(`固定 ${tab.title}`, `Pin ${tab.title}`)}
        aria-pressed={pinned}
        onAuxClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onPin(tab.id);
        }}
      >
        <Pin size={11} fill={pinned ? "currentColor" : "none"} />
      </button>
      {!pinned && (
        <button
          type="button"
          className="wb-tab-btn"
          data-native-tooltip={tab.kind === "browser" || undefined}
          title={L("关闭标签", "Close tab")}
          aria-label={L(`关闭 ${tab.title}`, `Close ${tab.title}`)}
          onAuxClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onClose(tab.id);
          }}
        >
          <X size={12} />
        </button>
      )}
    </div>
  );
}

function WorkbenchCompactPanelNav({
  sceneTabsRef,
  activeTab,
  isViewingTab,
  topicWorksCount,
  changeCount,
  hasProjects,
  refPickerOpen,
  onSelectPanelTab,
  onLoadChanges,
  onToggleRefPicker,
}: {
  sceneTabsRef: RefObject<HTMLDivElement | null>;
  activeTab: PanelTab | "viewer";
  isViewingTab: boolean;
  topicWorksCount: number;
  changeCount: number;
  hasProjects: boolean;
  refPickerOpen: boolean;
  onSelectPanelTab: (tab: PanelTab) => void;
  onLoadChanges: () => void;
  onToggleRefPicker: () => void;
}) {
  const { L } = useI18n();
  const worksTitle =
    topicWorksCount > 0 ? L(`作品（${topicWorksCount}）`, `Works (${topicWorksCount})`) : L("作品", "Works");
  const changesTitle =
    changeCount > 0 ? L(`更改（${changeCount}）`, `Changes (${changeCount})`) : L("更改", "Changes");
  const attachLabel = !hasProjects
    ? L("挂载工作目录", "Attach workspace folder")
    : L("附挂参考目录", "Attach reference folder");

  return (
    <div
      className="scene-nav-compact"
      ref={sceneTabsRef}
      role="tablist"
      aria-label={L("工作台面板", "Workbench panels")}
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "files"}
        className={`scene-nav-btn${activeTab === "files" ? " is-active" : ""}`}
        title={L("文件", "Files")}
        aria-label={L("文件", "Files")}
        onClick={() => onSelectPanelTab("files")}
      >
        <Files size={14} strokeWidth={1.8} />
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "works"}
        className={`scene-nav-btn${activeTab === "works" ? " is-active" : ""}`}
        title={worksTitle}
        aria-label={worksTitle}
        onClick={() => onSelectPanelTab("works")}
      >
        <Layers size={14} strokeWidth={1.8} />
        {topicWorksCount > 0 && <span className="scene-nav-badge">{topicWorksCount}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "changes"}
        className={`scene-nav-btn${activeTab === "changes" ? " is-active" : ""}`}
        title={changesTitle}
        aria-label={changesTitle}
        onClick={() => {
          onSelectPanelTab("changes");
          if (activeTab !== "changes") onLoadChanges();
        }}
      >
        <FileDiff size={14} strokeWidth={1.8} />
        {changeCount > 0 && <span className="scene-nav-badge">{changeCount}</span>}
      </button>
      {!isViewingTab && (
        <button
          type="button"
          className={`scene-head-plus${refPickerOpen ? " is-active" : ""}`}
          title={attachLabel}
          aria-label={attachLabel}
          onClick={onToggleRefPicker}
        >
          <Plus size={15} strokeWidth={1.8} />
        </button>
      )}
    </div>
  );
}

function SceneFullPanelTabs({
  sceneTabsRef,
  activeTab,
  topicWorksCount,
  changeCount,
  hasProjects,
  refPickerOpen,
  onSelectPanelTab,
  onLoadChanges,
  onToggleRefPicker,
  onNewTerminal,
}: {
  sceneTabsRef: RefObject<HTMLDivElement | null>;
  activeTab: PanelTab | "viewer";
  topicWorksCount: number;
  changeCount: number;
  hasProjects: boolean;
  refPickerOpen: boolean;
  onSelectPanelTab: (tab: PanelTab) => void;
  onLoadChanges: () => void;
  onToggleRefPicker: () => void;
  onNewTerminal?: () => void;
}) {
  const { L } = useI18n();
  const attachLabel = !hasProjects
    ? L("挂载工作目录", "Attach workspace folder")
    : L("附挂参考目录", "Attach reference folder");

  return (
    <div className="scene-tabs no-scrollbar" ref={sceneTabsRef} role="tablist" aria-label={L("右侧面板", "Right panel")}>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "files"}
        className={`scene-tab${activeTab === "files" ? " is-active" : ""}`}
        onClick={() => onSelectPanelTab("files")}
      >
        <Files size={14} strokeWidth={1.8} />
        <span>{L("文件", "Files")}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "works"}
        className={`scene-tab${activeTab === "works" ? " is-active" : ""}`}
        onClick={() => onSelectPanelTab("works")}
      >
        <Layers size={14} strokeWidth={1.8} />
        <span>{L("作品", "Works")}</span>
        {topicWorksCount > 0 && <span className="scene-tab-count">{topicWorksCount}</span>}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "changes"}
        className={`scene-tab${activeTab === "changes" ? " is-active" : ""}`}
        onClick={() => {
          onSelectPanelTab("changes");
          if (activeTab !== "changes") onLoadChanges();
        }}
      >
        <FileDiff size={14} strokeWidth={1.8} />
        <span>{L("更改", "Changes")}</span>
        {changeCount > 0 && <span className="scene-tab-count">{changeCount}</span>}
      </button>
      <button
        type="button"
        className={`scene-head-plus${refPickerOpen ? " is-active" : ""}`}
        title={attachLabel}
        aria-label={attachLabel}
        onClick={onToggleRefPicker}
      >
        <Plus size={15} strokeWidth={1.8} />
      </button>
      {onNewTerminal && (
        <button
          type="button"
          className="scene-nav-btn"
          onClick={onNewTerminal}
          title={L("新建终端", "New terminal")}
          aria-label={L("新建终端", "New terminal")}
        >
          <Terminal size={14} strokeWidth={1.85} />
        </button>
      )}
    </div>
  );
}

function useWorkbenchTabStripNav({
  workbenchTabs,
  activeWorkbenchTabId,
  topicId,
  activeTab,
  onSelectWorkbenchTab,
}: {
  workbenchTabs: WorkbenchTab[];
  activeWorkbenchTabId?: string;
  topicId: string;
  activeTab: PanelTab | "viewer";
  onSelectWorkbenchTab: (id?: string) => void;
}) {
  const tabStripRef = useRef<HTMLDivElement>(null);
  const sceneTabsRef = useRef<HTMLDivElement>(null);

  const revealActiveWorkbenchTab = useCallback(() => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>(".wb-tab.is-active");
    if (!activeEl) return;
    const stripRect = strip.getBoundingClientRect();
    const tabRect = activeEl.getBoundingClientRect();
    if (tabRect.right > stripRect.right) {
      strip.scrollLeft += tabRect.right - stripRect.right;
    } else if (tabRect.left < stripRect.left) {
      strip.scrollLeft -= stripRect.left - tabRect.left;
    }
  }, []);

  useEffect(() => {
    if (!workbenchTabs.length || !tabStripRef.current) return;
    revealActiveWorkbenchTab();
    const strip = tabStripRef.current;
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => revealActiveWorkbenchTab());
    ro.observe(strip);
    return () => ro.disconnect();
  }, [activeWorkbenchTabId, workbenchTabs.length, topicId, revealActiveWorkbenchTab]);

  useEffect(() => {
    const activeEl = sceneTabsRef.current?.querySelector(".scene-tab.is-active") as HTMLElement | null;
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  const handleWorkbenchTabKeyDown = (e: KeyboardEvent<HTMLElement>, currentTabId: string) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectWorkbenchTab(currentTabId);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    e.preventDefault();
    const ids = workbenchTabs.map((t) => t.id);
    const currentIdx = ids.indexOf(currentTabId);
    if (currentIdx < 0) return;
    const nextIdx =
      e.key === "ArrowLeft"
        ? (currentIdx - 1 + ids.length) % ids.length
        : e.key === "ArrowRight"
          ? (currentIdx + 1) % ids.length
          : e.key === "Home"
            ? 0
            : ids.length - 1;
    const nextId = ids[nextIdx];
    onSelectWorkbenchTab(nextId);
    const nodes = tabStripRef.current?.querySelectorAll<HTMLElement>("[data-wb-tab-id]");
    if (!nodes) return;
    for (const node of nodes) {
      if (node.dataset.wbTabId === nextId) {
        node.focus({ preventScroll: true });
        return;
      }
    }
  };

  return { tabStripRef, sceneTabsRef, handleWorkbenchTabKeyDown };
}

function SceneWorkbenchWindowControls({
  isViewingTab,
  expanded,
  onToggleExpanded,
  onClose,
}: {
  isViewingTab: boolean;
  expanded: boolean;
  onToggleExpanded?: () => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="scene-head-win">
      {isViewingTab && onToggleExpanded && (
        <button
          type="button"
          className={`icon-btn${expanded ? " is-active" : ""}`}
          title={expanded ? L("还原分栏视图（Esc）", "Restore split view (Esc)") : L("展开占满工作区", "Expand panel")}
          aria-label={expanded ? L("还原分栏视图", "Restore split view") : L("展开占满工作区", "Expand panel")}
          aria-pressed={expanded}
          onClick={onToggleExpanded}
        >
          {expanded ? <ChevronsRight size={15} strokeWidth={1.8} /> : <ChevronsLeft size={15} strokeWidth={1.8} />}
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        title={L("收起工作台", "Collapse panel")}
        aria-label={L("收起工作台", "Collapse panel")}
        onClick={onClose}
      >
        <PanelRight size={15} strokeWidth={1.7} />
      </button>
    </div>
  );
}

export function SceneWorkbenchHeader(p: SceneWorkbenchHeaderProps) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const openMenu = (e: React.MouseEvent, tab?: WorkbenchTab) => {
    const anchor = tab?.id ?? p.activeWorkbenchTabId ?? "";
    const counts = getBatchCloseCounts({ tabs: p.workbenchTabs }, anchor);
    const icons = { current: X, others: Minus, right: ArrowRightToLine, all: XCircle };
    const labels = {
      current: L("关闭当前", "Close tab"),
      others: L("关闭其他", "Close other tabs"),
      right: L("关闭右侧", "Close tabs to the right"),
      all: L("关闭全部", "Close all tabs"),
    };
    const group = (close: () => void) => (
      <div className="file-ctx-group">
        {counts.pinned > 0 && (
          <div className="file-ctx-head">
            {L(`保留 ${counts.pinned} 个固定页签`, `Keeping ${counts.pinned} pinned`)}
          </div>
        )}
        {(Object.keys(labels) as CloseScope[]).map(scope => {
          const Icon = icons[scope];
          return <button key={scope} type="button" role="menuitem" className="file-ctx-item"
            disabled={!counts[scope]} onClick={() => { close(); p.onCloseWorkbenchTab(anchor, scope); }}>
            <Icon size={14} className="file-ctx-ico" />
            {labels[scope]}<span className="file-ctx-count">{counts[scope]}</span>
          </button>;
        })}
      </div>
    );
    if (tab?.kind === "file" || tab?.kind === "diff") {
      const fileRef = tab.kind === "diff" ? `${tab.repoPath.replace(/[\\/]+$/, "")}/${tab.relPath}` : tab.fileRef;
      fileActions?.openContextMenu(e, {
        fileRef, label: tab.title, extraGroup: group,
        hideOpenInTab: tab.id === p.activeWorkbenchTabId && tab.kind === "file",
      });
    } else fileActions?.openActionMenu(e, group);
  };
  const hasWorkbenchTabs = p.workbenchTabs.length > 0;
  const { tabStripRef, sceneTabsRef, handleWorkbenchTabKeyDown } = useWorkbenchTabStripNav({
    workbenchTabs: p.workbenchTabs,
    activeWorkbenchTabId: p.activeWorkbenchTabId,
    topicId: p.topic.id,
    activeTab: p.activeTab,
    onSelectWorkbenchTab: p.onSelectWorkbenchTab,
  });

  return (
    <div className="scene-head" data-native-tooltip={p.activeWorkbenchTab?.kind === "browser" || undefined}>
      {hasWorkbenchTabs ? (
        <>
          <div
            className="wb-tabs no-scrollbar"
            ref={tabStripRef}
            role="tablist"
            aria-label={L("已打开的工作台标签", "Open workbench tabs")}
            onWheel={(event) => {
              if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY;
            }}
          >
            {p.workbenchTabs.map((tab, idx) => (
              <WorkbenchTabItem
                key={tab.id}
                tab={tab}
                idx={idx}
                activeWorkbenchTabId={p.activeWorkbenchTabId}
                onSelect={p.onSelectWorkbenchTab}
                onClose={p.onCloseWorkbenchTab}
                onMenu={openMenu}
                onPin={p.onPinWorkbenchTab}
                onKeyDown={handleWorkbenchTabKeyDown}
              />
            ))}
          </div>
          <button type="button" className="scene-nav-btn" aria-haspopup="menu"
            aria-label={L("页签操作", "Tab actions")} title={L("页签操作", "Tab actions")}
            onClick={e => openMenu(e)}>
            <MoreHorizontal size={15} />
          </button>
          {p.onNewTerminal && (
            <button
              type="button"
              className="scene-nav-btn"
              onClick={p.onNewTerminal}
              title={L("新建终端", "New terminal")}
              aria-label={L("新建终端", "New terminal")}
            >
              <Terminal size={14} strokeWidth={1.85} />
            </button>
          )}
          {p.onNewBrowser && (
            <button data-native-tooltip className="scene-nav-btn" onClick={p.onNewBrowser} title={L("新建网页", "New browser tab")}>
              <Plus size={15} />
            </button>
          )}
          <span className="scene-head-sep" aria-hidden="true" />
          <WorkbenchCompactPanelNav
            sceneTabsRef={sceneTabsRef}
            activeTab={p.activeTab}
            isViewingTab={p.isViewingTab}
            topicWorksCount={p.topicWorksCount}
            changeCount={p.changeCount}
            hasProjects={p.topic.projects.length > 0}
            refPickerOpen={p.refPickerOpen}
            onSelectPanelTab={p.onSelectPanelTab}
            onLoadChanges={p.onLoadChanges}
            onToggleRefPicker={() => p.onRefPickerOpenChange(!p.refPickerOpen)}
          />
        </>
      ) : (
        <SceneFullPanelTabs
          sceneTabsRef={sceneTabsRef}
          activeTab={p.activeTab}
          topicWorksCount={p.topicWorksCount}
          changeCount={p.changeCount}
          hasProjects={p.topic.projects.length > 0}
          refPickerOpen={p.refPickerOpen}
          onSelectPanelTab={p.onSelectPanelTab}
          onLoadChanges={p.onLoadChanges}
          onToggleRefPicker={() => p.onRefPickerOpenChange(!p.refPickerOpen)}
          onNewTerminal={p.onNewTerminal}
        />
      )}

      <SceneWorkbenchWindowControls
        isViewingTab={p.isViewingTab}
        expanded={p.expanded}
        onToggleExpanded={p.onToggleExpanded}
        onClose={p.onClose}
      />

      {p.refPickerOpen && (
        <FolderPickerPopover
          projects={p.projects}
          selectedPaths={p.attachedPaths}
          disabledPaths={p.attachedPaths}
          onSelectProject={async (proj) => {
            await p.onAttachRefProject(proj.id);
          }}
          onSelectPath={async (dirPath) => {
            await p.onAttachRefPath(dirPath);
          }}
          onDeleteProject={p.onDeleteProject}
          onClose={() => p.onRefPickerOpenChange(false)}
        />
      )}
    </div>
  );
}
