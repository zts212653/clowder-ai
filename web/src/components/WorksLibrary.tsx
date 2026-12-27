import { Layers, LayoutGrid, List, Send } from "lucide-react";
import { useMemo, useState } from "react";
import { type Agent, type Work, type WorkKind, type WorkVersion } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { SearchField } from "../ui/SearchField";
import { SelectField } from "../ui/SelectField";
import { WorkCard, WorkExtra } from "./WorkCard";
import {
  WorkPreviewSurface,
  formatRelativeWorkTime,
  getWorkKindLabel,
} from "./WorkPreviewSurface";
import { WorkSharePopover, type WorkShareContextProps } from "./works/WorkSharePopover";

interface WorksLibraryProps {
  works: Work[];
  agents: Agent[];
  activeWorkId: string | null;
  activeWorkVersion?: number | null;
  onSelectWork: (workId: string | null, version?: number | null) => void;
  onJumpToTopic: (topicId: string, messageId?: string) => void;
  onOpenPreviewPlugins: (fileName: string) => void;
  onQuoteWork: (work: Work, version: WorkVersion) => void;
  onWorkUpdated: (work: Work) => void;
  onWorkDeleted: (workId: string) => void;
  shareContext?: WorkShareContextProps;
}

const KIND_FILTER_KEYS: readonly ("all" | WorkKind)[] = [
  "all",
  "html",
  "image",
  "doc",
  "media",
];

function WorksLibraryTopbar({
  filteredCount,
  query,
  viewMode,
  onQueryChange,
  onViewModeChange,
}: {
  filteredCount: number;
  query: string;
  viewMode: "grid" | "list";
  onQueryChange: (q: string) => void;
  onViewModeChange: (mode: "grid" | "list") => void;
}) {
  const { L } = useI18n();
  return (
    <header className="works-topbar">
      <div className="works-topbar-left">
        <span className="works-topbar-title">{L("作品", "Works")}</span>
        <span className="works-topbar-count">
          {L(`${filteredCount} 件`, filteredCount === 1 ? "1 item" : `${filteredCount} items`)}
        </span>
      </div>

      <div className="works-topbar-right">
        <SearchField
          variant="subtle"
          size="sm"
          className="works-search"
          value={query}
          onChange={onQueryChange}
          placeholder={L("搜标题、话题、项目…", "Search title, topic, project…")}
          ariaLabel={L("搜索作品", "Search works")}
        />

        <div className="seg seg-sm" role="tablist" aria-label={L("切换画廊或清单视图", "Switch grid or list view")}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "grid"}
            className={`seg-btn${viewMode === "grid" ? " is-active" : ""}`}
            onClick={() => onViewModeChange("grid")}
            title={L("画廊视图", "Grid view")}
            aria-label={L("画廊视图", "Grid view")}
          >
            <LayoutGrid size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "list"}
            className={`seg-btn${viewMode === "list" ? " is-active" : ""}`}
            onClick={() => onViewModeChange("list")}
            title={L("清单视图", "List view")}
            aria-label={L("清单视图", "List view")}
          >
            <List size={14} />
          </button>
        </div>
      </div>
    </header>
  );
}

function WorksLibraryToolbar({
  kindFilter,
  counts,
  projectNames,
  projectFilter,
  onKindFilterChange,
  onProjectFilterChange,
}: {
  kindFilter: "all" | WorkKind;
  counts: Record<"all" | WorkKind, number>;
  projectNames: string[];
  projectFilter: string;
  onKindFilterChange: (k: "all" | WorkKind) => void;
  onProjectFilterChange: (p: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="works-toolbar">
      <div className="works-filter-pills" role="tablist" aria-label={L("按类型筛选", "Filter by type")}>
        {KIND_FILTER_KEYS.map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={kindFilter === key}
            className={`works-pill${kindFilter === key ? " is-active" : ""}`}
            onClick={() => onKindFilterChange(key)}
          >
            <span>{key === "all" ? L("全部", "All") : getWorkKindLabel(key, resolvedLocale)}</span>
            <span className="works-pill-cnt">{counts[key]}</span>
          </button>
        ))}
      </div>

      {projectNames.length > 1 && (
        <SelectField
          variant="filter"
          align="right"
          defaultValue="all"
          ariaLabel={L("按项目筛选", "Filter by project")}
          value={projectFilter}
          options={[
            { value: "all", label: L("全部项目", "All projects") },
            ...projectNames.map((p) => ({ value: p, label: p })),
          ]}
          onChange={onProjectFilterChange}
        />
      )}
    </div>
  );
}

function WorksLibraryEmpty({
  hasAnyWorks,
  query,
  kindFilter,
}: {
  hasAnyWorks: boolean;
  query: string;
  kindFilter: "all" | WorkKind;
}) {
  const { L } = useI18n();
  if (!hasAnyWorks) {
    return (
      <div className="works-empty">
        <span className="works-empty-ico">
          <Layers size={20} />
        </span>
        <h3>{L("还没有已发布的作品", "No published works yet")}</h3>
        <p>
          {L(
            "对话截图和内嵌原型可在预览工具栏点击「存为作品」收录。",
            'Click "Save as work" in image or inline preview toolbars to save them here.',
          )}
        </p>
        <p>
          {L(
            <>
              当成员完成交互原型、图表、报告或媒体成品后，运行 <code>clowder work publish &lt;文件&gt;</code>{" "}
              即可收录到这里，同一标识会自动按 <code>v1 → v2</code> 叠版保存。
            </>,
            <>
              When a member finishes an interactive prototype, chart, report, or media asset, run{" "}
              <code>clowder work publish &lt;file&gt;</code> to save it here. Reusing the same slug
              automatically versions snapshots (<code>v1 → v2</code>).
            </>,
          )}
        </p>
      </div>
    );
  }
  return (
    <div className="works-empty">
      <h3>{L("没有匹配的作品", "No matching works")}</h3>
      <p>
        {!query && (kindFilter === "image" || kindFilter === "html")
          ? L(
              "在对话图片或原型预览中点击「存为作品」，即可收录到这里。",
              'Click "Save as work" in a chat image or prototype preview to collect it here.',
            )
          : L("试试切换类型筛选或清空关键词。", "Try another filter or clear your search.")}
      </p>
    </div>
  );
}

export function WorksLibraryListView({
  works,
  agentMap,
  onSelectWork,
  onShareWork,
  activeShareWorkId,
}: {
  works: Work[];
  agentMap: Map<string, Agent>;
  onSelectWork: (workId: string, version: number) => void;
  onShareWork?: (work: Work, anchor: HTMLElement) => void;
  activeShareWorkId?: string | null;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="works-list">
      {works.map((w) => {
        const ag = w.agentId ? agentMap.get(w.agentId) : undefined;
        const row = (
          <button
            key={w.id}
            type="button"
            className="works-list-row"
            onClick={() => onSelectWork(w.id, w.latestVersion)}
          >
            <span className={`work-kind-badge work-kind-${w.kind}`}>
              {getWorkKindLabel(w.kind, resolvedLocale)}
            </span>
            <span className="works-list-title">{w.title}</span>
            <WorkExtra count={w.latest?.itemCount} />
            {w.latestVersion > 1 && <span className="work-ver-pill">v{w.latestVersion}</span>}
            <span className="works-list-topic">{w.topicTitle || w.projectName || w.slug}</span>
            <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
            <span className="works-list-time">
              {formatRelativeWorkTime(w.updatedAt, resolvedLocale)}
            </span>
          </button>
        );
        if (!onShareWork) return row;
        return (
          <div key={w.id} className="works-list-row-wrap">
            {row}
            <button
              type="button"
              className={`works-list-share-btn${activeShareWorkId === w.id ? " is-open" : ""}`}
              title={L("发给好友或猫猫群", "Share to friend or cat group")}
              aria-label={L(`分享作品「${w.title}」`, `Share “${w.title}”`)}
              aria-expanded={activeShareWorkId === w.id}
              onClick={(e) => {
                e.stopPropagation();
                onShareWork(w, e.currentTarget);
              }}
            >
              <Send size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function useFilteredWorks(works: Work[], kindFilter: "all" | WorkKind, projectFilter: string, query: string) {
  const projectNames = useMemo(() => {
    const set = new Set<string>();
    for (const w of works) if (w.projectName) set.add(w.projectName);
    return Array.from(set).sort();
  }, [works]);

  const counts = useMemo(() => {
    const c: Record<"all" | WorkKind, number> = { all: works.length, html: 0, image: 0, doc: 0, media: 0 };
    for (const w of works) if (w.kind in c) c[w.kind] += 1;
    return c;
  }, [works]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return works.filter((w) => {
      if (kindFilter !== "all" && w.kind !== kindFilter) return false;
      if (projectFilter !== "all" && w.projectName !== projectFilter) return false;
      if (!q) return true;
      return (
        w.title.toLowerCase().includes(q) ||
        w.slug.toLowerCase().includes(q) ||
        (w.topicTitle ?? "").toLowerCase().includes(q) ||
        (w.projectName ?? "").toLowerCase().includes(q) ||
        (w.agentName ?? "").toLowerCase().includes(q)
      );
    });
  }, [works, kindFilter, projectFilter, query]);

  return { projectNames, counts, filtered };
}

export function WorksLibrary({
  works,
  agents,
  activeWorkId,
  activeWorkVersion,
  onSelectWork,
  onJumpToTopic,
  onOpenPreviewPlugins,
  onQuoteWork,
  onWorkUpdated,
  onWorkDeleted,
  shareContext,
}: WorksLibraryProps) {
  const [kindFilter, setKindFilter] = useState<"all" | WorkKind>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [cardShare, setCardShare] = useState<{ work: Work; anchor: HTMLElement } | null>(null);

  const canShare = Boolean(
    shareContext &&
      !relayClient.isRemoteMode() &&
      ((shareContext.friends?.length ?? 0) > 0 || (shareContext.catGroups?.length ?? 0) > 0),
  );
  const toggleCardShare = (work: Work, anchor: HTMLElement) => {
    setCardShare((curr) => (curr?.work.id === work.id ? null : { work, anchor }));
  };

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const { projectNames, counts, filtered } = useFilteredWorks(works, kindFilter, projectFilter, query);

  if (activeWorkId) {
    const initialWork = works.find((w) => w.id === activeWorkId) ?? null;
    return (
      <WorkPreviewSurface
        workId={activeWorkId}
        initialWork={initialWork}
        initialVersion={activeWorkVersion}
        agents={agents}
        onBack={() => onSelectWork(null, null)}
        onJumpToTopic={onJumpToTopic}
        onOpenPreviewPlugins={onOpenPreviewPlugins}
        onQuoteWork={onQuoteWork}
        onWorkUpdated={onWorkUpdated}
        onOpenWork={(workId, version) => onSelectWork(workId, version ?? null)}
        onWorkDeleted={(deletedId) => {
          onWorkDeleted(deletedId);
          onSelectWork(null, null);
        }}
        shareContext={shareContext}
      />
    );
  }

  return (
    <section className="works-island">
      <WorksLibraryTopbar filteredCount={filtered.length} query={query} viewMode={viewMode} onQueryChange={setQuery} onViewModeChange={setViewMode} />
      <WorksLibraryToolbar
        kindFilter={kindFilter}
        counts={counts}
        projectNames={projectNames}
        projectFilter={projectFilter}
        onKindFilterChange={setKindFilter}
        onProjectFilterChange={setProjectFilter}
      />
      <div className="works-body">
        {works.length === 0 || filtered.length === 0 ? (
          <WorksLibraryEmpty hasAnyWorks={works.length > 0} query={query} kindFilter={kindFilter} />
        ) : viewMode === "grid" ? (
          <div className="works-grid">
            {filtered.map((w) => (
              <WorkCard
                key={w.id}
                work={w}
                agent={w.agentId ? agentMap.get(w.agentId) : undefined}
                hideProject={projectFilter !== "all"}
                onClick={() => onSelectWork(w.id, w.latestVersion)}
                onJumpToTopic={onJumpToTopic}
                onShareClick={canShare ? (anchor) => toggleCardShare(w, anchor) : undefined}
                shareOpen={cardShare?.work.id === w.id}
              />
            ))}
          </div>
        ) : (
          <WorksLibraryListView
            works={filtered}
            agentMap={agentMap}
            onSelectWork={onSelectWork}
            onShareWork={canShare ? toggleCardShare : undefined}
            activeShareWorkId={cardShare?.work.id ?? null}
          />
        )}
      </div>
      {canShare && shareContext && cardShare && (
        <WorkSharePopover
          {...shareContext}
          open
          anchorEl={cardShare.anchor}
          workId={cardShare.work.id}
          workTitle={cardShare.work.title}
          version={cardShare.work.latestVersion}
          onClose={() => setCardShare(null)}
        />
      )}
    </section>
  );
}
