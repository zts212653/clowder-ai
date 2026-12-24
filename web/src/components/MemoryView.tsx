import { AlertTriangle, Plus, SlidersHorizontal, Sparkles } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { Agent, MemoryCreateRequest, MemoryScope, Project } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { toast } from "../lib/toast";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";
import { MemorySettingsDrawer } from "./MemorySettingsDrawer";
import { SearchField } from "../ui/SearchField";
import { SelectField } from "../ui/SelectField";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import {
  buildMemoryProjectMap,
  findReadyMemoryAgent,
  MEMORY_SCOPES,
  memoryDreamErrorNotice,
  memorySummary,
  readyMemoryAgents,
} from "../lib/memoryViewUtils";
import { MemoryDreamsPanel } from "./memory/MemoryDreamsPanel";
import { MemoryItemsPanel } from "./memory/MemoryItemsPanel";
import { useMemoryData } from "./memory/useMemoryData";
import "./MemoryView.css";

interface MemoryViewProps {
  memorySettingsTick?: number;
  onMemorySettingsConsumed?: () => void;
  agents: Agent[];
  projects: Project[];
  scopeTabs: ReactNode;
  onOpenMemberSettings?: () => void;
}

function MemoryTopbars({
  scopeTabs, config, boundAgentUnavailable, data, summary, staleError,
  settingsOpen, onOpenSettings, view, onSelectView, onTabKeyDown,
  query, onQueryChange, scopeFilter, onScopeFilterChange, creating, onToggleCreating,
  readyAgent, readyAgentsCount, onDream,
}: {
  scopeTabs: ReactNode;
  config?: { enabled?: boolean; agentId?: string };
  boundAgentUnavailable: boolean;
  data: ReturnType<typeof useMemoryData>;
  summary: ReturnType<typeof memorySummary>;
  staleError: string | false | null;
  settingsOpen: boolean;
  onOpenSettings: () => void;
  view: "items" | "dreams";
  onSelectView: (next: "items" | "dreams") => void;
  onTabKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  query: string;
  onQueryChange: (v: string) => void;
  scopeFilter: MemoryScope | "";
  onScopeFilterChange: (v: MemoryScope | "") => void;
  creating: boolean;
  onToggleCreating: () => void;
  readyAgent: Agent | undefined;
  readyAgentsCount: number;
  onDream: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="data-topbar">
        <div className="data-topbar-left">{scopeTabs}</div>
        <div className="data-topbar-right">
          <span
            className="data-live-pill"
            title={
              config?.enabled && boundAgentUnavailable
                ? L("原负责整理的猫猫已不可用，当前仅本机手动管理记忆", "The selected cat is unavailable. Only manual local management is available.")
                : L("「伙伴」的固定主题记忆默认注入上下文。长尾记忆平时不占上下文，可通过 MCP 或 CLI 按需检索。", "Companion’s fixed living memory topics are included in context by default. Long-tail memories use context only when retrieved via MCP or CLI.")
            }
          >
            <span className={`data-live-dot ${data.statusErr || staleError || summary.state === "unavailable" ? "is-warn" : summary.state !== "on" ? "is-idle" : ""}`} />
            {!data.statusErr && summary.agent && <AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />}
            <span>{data.statusErr ? L("记忆状态异常", "Status unavailable") : summary.label}</span>
          </span>
          <button type="button" className="icon-btn data-refresh-btn" title={L("立即刷新", "Refresh")} aria-label={L("立即刷新", "Refresh")} onClick={() => void data.refreshAll()}>
            <RefreshSpinner active={data.refreshing} size={14} />
          </button>
          <button type="button" className="btn btn-sm subtle" aria-expanded={settingsOpen} aria-controls="memory-settings-drawer" onClick={onOpenSettings}>
            <SlidersHorizontal size={13} /><span>{L("设置", "Settings")}</span>
          </button>
        </div>
      </div>

      <div className="data-topbar mem-toolbar">
        <div className="seg seg-sm" role="tablist" aria-label={L("长尾记忆内容", "Long-tail memory content")} onKeyDown={onTabKeyDown}>
          {(["items", "dreams"] as const).map((tab) => (
            <button key={tab} id={`mem-tab-${tab}`} type="button" role="tab" aria-selected={view === tab} aria-controls={`mem-panel-${tab}`} tabIndex={view === tab ? 0 : -1} className={`seg-btn${view === tab ? " is-active" : ""}`} onClick={() => onSelectView(tab)}>
              {tab === "items" ? L("记忆条目", "Memories") : L("做梦日志", "Dream log")}
            </button>
          ))}
        </div>
        {view === "items" ? (
          <div className="mem-toolbar-right">
            <SearchField variant="subtle" size="sm" className="mem-search" value={query} onChange={onQueryChange} placeholder={L("搜索记忆…", "Search memories…")} ariaLabel={L("搜索长尾记忆", "Search long-tail memories")} />
            <SelectField variant="filter" defaultValue="" ariaLabel={L("按范围筛选", "Filter by scope")} value={scopeFilter} onChange={onScopeFilterChange} options={[{ value: "", label: L("全部范围", "All scopes") }, ...MEMORY_SCOPES]} />
            <button type="button" className="btn btn-sm primary" aria-expanded={creating} onClick={onToggleCreating}>
              <Plus size={13} /><span>{L("新建", "New")}</span>
            </button>
          </div>
        ) : (
          <div className="mem-toolbar-right">
            <button
              type="button" className="btn btn-sm primary" disabled={data.runningDream}
              title={readyAgent ? undefined : readyAgentsCount === 0 ? L("还没有可用团队成员，请先前往 设置 → 团队成员", "No team member is ready. Open Settings → Team members.") : L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")}
              onClick={onDream}
            >
              <Sparkles size={13} /><span>{data.runningDream ? L("整理中…", "Organizing…") : L("立即整理", "Organize now")}</span>
            </button>
          </div>
        )}
      </div>
    </>
  );
}

const DREAM_BUSY_ID = "memory-dream-busy";

export function reportDreamError(
  err: unknown,
  viewRef: { readonly current: "items" | "dreams" | null },
  selectView: (view: "dreams") => void,
  loadDreams: () => Promise<void>,
) {
  const notice = memoryDreamErrorNotice(err);
  if (notice.kind === "err") {
    if (viewRef.current) toast.dismiss(DREAM_BUSY_ID);
    toast.error(notice.text, { detail: notice.detail, id: `memory-dream:${notice.detail}` });
    return;
  }
  if (!viewRef.current) return;
  toast.info(notice.text, {
    id: DREAM_BUSY_ID,
    action: {
      label: tr("查看做梦日志", "View dream log"),
      onClick: () => {
        // Switching tabs already loads the log via useMemoryData.
        if (viewRef.current === "dreams") void loadDreams();
        else if (viewRef.current === "items") selectView("dreams");
      },
    },
  });
}

function MemoryStatusBanners({
  data, summary, staleError, view, debounced, scopeFilter,
  readyAgentsCount, onOpenSettings, onOpenMemberSettings,
}: {
  data: ReturnType<typeof useMemoryData>;
  summary: ReturnType<typeof memorySummary>;
  staleError: string | false | null;
  view: "items" | "dreams";
  debounced: string;
  scopeFilter: MemoryScope | "";
  readyAgentsCount: number;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {data.statusErr && (
        <div className="mem-banner is-err" role="alert">
          <AlertTriangle size={15} /><span>{data.statusErr}</span>
          <button className="btn btn-sm" onClick={() => void data.loadStatus()}>{L("重试", "Retry")}</button>
        </div>
      )}
      {!data.statusErr && summary.state === "unavailable" && (
        <div className="mem-banner mem-warn" role="alert">
          <AlertTriangle size={15} /><span>{summary.label}</span>
          <button className="btn btn-sm" onClick={readyAgentsCount ? onOpenSettings : onOpenMemberSettings}>
            {readyAgentsCount ? L("重新选择", "Choose again") : L("添加成员", "Add member")}
          </button>
        </div>
      )}
      {staleError && (
        <div className="mem-banner is-err" role="alert">
          <AlertTriangle size={15} /><span>{staleError}</span>
          <button type="button" className="btn btn-sm" disabled={view === "items" ? data.itemsLoading : data.dreamsLoading} onClick={() => void (view === "items" ? data.loadItems(debounced, scopeFilter) : data.loadDreams())}>
            {L("重试", "Retry")}
          </button>
        </div>
      )}
    </>
  );
}

function MemoryViewBody({
  view, data, summary, staleError, debounced, scopeFilter,
  agents, projects, agentMap, projectMap, readyAgent, readyAgents, creating,
  onOpenSettings, onOpenMemberSettings, onSetCreating,
  onClearFilters, onCreate, onNotice,
}: {
  view: "items" | "dreams";
  data: ReturnType<typeof useMemoryData>;
  summary: ReturnType<typeof memorySummary>;
  staleError: string | null | false;
  debounced: string;
  scopeFilter: MemoryScope | "";
  agents: Agent[];
  projects: Project[];
  agentMap: Map<string, Agent>;
  projectMap: ReturnType<typeof buildMemoryProjectMap>;
  readyAgent: Agent | undefined;
  readyAgents: Agent[];
  creating: boolean;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
  onSetCreating: (v: boolean) => void;
  onClearFilters: () => void;
  onCreate: (body: MemoryCreateRequest) => Promise<void>;
  onNotice: (n: { kind: "ok" | "err"; text: string } | null) => void;
}) {
  return (
    <div className="mem-body thin-scroll">
      <MemoryStatusBanners
        data={data} summary={summary}
        staleError={staleError} view={view} debounced={debounced} scopeFilter={scopeFilter}
        readyAgentsCount={readyAgents.length} onOpenSettings={onOpenSettings}
        onOpenMemberSettings={onOpenMemberSettings}
      />
      {view === "items" && (
        <MemoryItemsPanel
          items={data.items} itemsLoading={data.itemsLoading} itemsErr={data.itemsErr}
          status={data.status} statusErr={data.statusErr} summary={summary} readyAgents={readyAgents}
          agents={agents} projects={projects} agentMap={agentMap} projectMap={projectMap}
          debouncedQuery={debounced} scopeFilter={scopeFilter} creating={creating}
          onSetCreating={onSetCreating} onOpenSettings={onOpenSettings}
          onOpenMemberSettings={onOpenMemberSettings} onClearFilters={onClearFilters}
          onCreate={onCreate} onUpdate={data.updateItem} onDelete={data.deleteItem} onNotice={onNotice}
        />
      )}
      {view === "dreams" && (
        <MemoryDreamsPanel
          dreams={data.dreams} dreamsVersion={data.dreamsVersion} dreamsLoading={data.dreamsLoading} dreamsErr={data.dreamsErr}
          readyAgent={readyAgent} readyAgents={readyAgents}
          agentMap={agentMap} projectMap={projectMap}
          onRetryDreams={() => void data.loadDreams()}
          onOpenSettings={onOpenSettings} onOpenMemberSettings={onOpenMemberSettings}
          onRollback={data.rollbackDream} onNotice={onNotice}
        />
      )}
    </div>
  );
}

export function MemoryView({
  memorySettingsTick = 0, onMemorySettingsConsumed, agents, projects, scopeTabs, onOpenMemberSettings,
}: MemoryViewProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [scopeFilter, setScopeFilter] = useState<MemoryScope | "">("");
  const [view, setView] = useState<"items" | "dreams">("items");
  const [creating, setCreating] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // The request and the global toast can both outlive the selected tab.
  const viewRef = useRef<typeof view | null>(view);
  useLayoutEffect(() => { viewRef.current = view; }, [view]);
  useLayoutEffect(() => () => {
    viewRef.current = null;
    toast.dismiss(DREAM_BUSY_ID);
  }, []);

  const reportNotice = useCallback((next: { kind: "ok" | "err"; text: string } | null) => {
    if (!next) return;
    if (next.kind === "err") toast.error(next.text);
    else toast.success(next.text);
  }, []);

  const data = useMemoryData({ debouncedQuery: debounced, scopeFilter, view });
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const projectMap = useMemo(() => buildMemoryProjectMap(projects), [projects]);

  const consumed = useRef(0);
  useEffect(() => {
    if (memorySettingsTick && consumed.current !== memorySettingsTick) {
      setSettingsOpen(true);
      onMemorySettingsConsumed?.();
    }
    consumed.current = memorySettingsTick;
  }, [memorySettingsTick, onMemorySettingsConsumed]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  const config = data.status?.config;
  const summary = memorySummary(config, agents);
  const readyAgents = useMemo(() => readyMemoryAgents(agents), [agents]);
  const readyAgent = findReadyMemoryAgent(agents, config?.agentId ?? "");
  const boundAgentUnavailable = Boolean(config?.agentId) && !readyAgent;

  const handleCreate = async (body: MemoryCreateRequest) => {
    await data.createItem(body);
    reportNotice({ kind: "ok", text: L("已新建记忆", "Memory created") });
  };
  const handleDream = async () => {
    if (!readyAgent) {
      if (readyAgents.length > 0) setSettingsOpen(true);
      else onOpenMemberSettings?.();
      return;
    }
    try {
      await data.runDream();
      if (viewRef.current) toast.dismiss(DREAM_BUSY_ID);
      reportNotice({ kind: "ok", text: L("已整理记忆", "Memories organized") });
    } catch (e) {
      reportDreamError(e, viewRef, setView, data.loadDreams);
    }
  };
  const selectView = (next: "items" | "dreams") => { setView(next); };
  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = view === "items" ? "dreams" : "items";
    selectView(next);
    window.setTimeout(() => document.getElementById(`mem-tab-${next}`)?.focus(), 0);
  };
  const staleError = view === "items" ? data.itemsErr : data.dreams.length > 0 && data.dreamsErr;

  return (
    <div className="data-island mem-island" id="data-panel-memory" role="tabpanel" aria-labelledby="data-tab-memory">
      <MemoryTopbars
        scopeTabs={scopeTabs} config={config} boundAgentUnavailable={boundAgentUnavailable}
        data={data} summary={summary} staleError={staleError} settingsOpen={settingsOpen}
        onOpenSettings={() => setSettingsOpen(true)} view={view} onSelectView={selectView}
        onTabKeyDown={onTabKeyDown} query={query} onQueryChange={setQuery}
        scopeFilter={scopeFilter} onScopeFilterChange={setScopeFilter} creating={creating}
        onToggleCreating={() => setCreating((v) => !v)} readyAgent={readyAgent}
        readyAgentsCount={readyAgents.length} onDream={() => void handleDream()}
      />
      <MemoryViewBody
        view={view} data={data} summary={summary} staleError={staleError}
        debounced={debounced} scopeFilter={scopeFilter} agents={agents} projects={projects}
        agentMap={agentMap} projectMap={projectMap} readyAgent={readyAgent} readyAgents={readyAgents}
        creating={creating}
        onOpenSettings={() => setSettingsOpen(true)} onOpenMemberSettings={onOpenMemberSettings}
        onSetCreating={setCreating} onClearFilters={() => { setQuery(""); setScopeFilter(""); }}
        onCreate={handleCreate} onNotice={reportNotice}
      />
      <MemorySettingsDrawer
        open={settingsOpen} status={data.status} statusLoading={!data.status && !data.statusErr}
        statusErr={data.statusErr} agents={agents} onClose={() => setSettingsOpen(false)}
        onStatusChange={(next) => { data.setStatus(next); data.setStatusErr(null); }}
        onRetryStatus={() => void data.loadStatus()} onOpenMembersSettings={() => onOpenMemberSettings?.()}
      />
    </div>
  );
}
