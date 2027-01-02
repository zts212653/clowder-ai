import { AlertTriangle, Plus, SlidersHorizontal, Sparkles } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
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

type MemoryPanel = "items" | "dreams";

interface MemoryViewProps {
  memorySettingsTick?: number;
  onMemorySettingsConsumed?: () => void;
  agents: Agent[];
  projects: Project[];
  view: MemoryPanel;
  onOpenDreams: () => void;
  /** Right side of the shared data header; actions are portaled there so the header never remounts. */
  actionsSlot: HTMLElement | null;
  storageButton: ReactNode;
  onOpenMemberSettings?: () => void;
}

function MemoryHeaderActions({
  config, boundAgentUnavailable, data, summary, staleError, storageButton,
  settingsOpen, onOpenSettings, view, creating, onToggleCreating,
  readyAgent, readyAgentsCount, onDream,
}: {
  config?: { enabled?: boolean; agentId?: string };
  boundAgentUnavailable: boolean;
  data: ReturnType<typeof useMemoryData>;
  summary: ReturnType<typeof memorySummary>;
  staleError: string | false | null;
  storageButton: ReactNode;
  settingsOpen: boolean;
  onOpenSettings: () => void;
  view: MemoryPanel;
  creating: boolean;
  onToggleCreating: () => void;
  readyAgent: Agent | undefined;
  readyAgentsCount: number;
  onDream: () => void;
}) {
  const { L } = useI18n();
  const statusText = data.statusErr ? L("记忆状态异常", "Status unavailable") : summary.label;
  const statusHint = config?.enabled && boundAgentUnavailable
    ? L("原负责整理的猫猫已不可用，当前仅本机手动管理记忆", "The selected cat is unavailable. Only manual local management is available.")
    : L("「伙伴」的固定主题记忆默认注入上下文。长尾记忆平时不占上下文，可通过 MCP 或 CLI 按需检索。", "Companion’s fixed living memory topics are included in context by default. Long-tail memories use context only when retrieved via MCP or CLI.");
  return (
    <>
      <span className="data-live-pill" title={L(`${statusText}。${statusHint}`, `${statusText}. ${statusHint}`)}>
        <span className={`data-live-dot ${data.statusErr || staleError || summary.state === "unavailable" ? "is-warn" : summary.state !== "on" ? "is-idle" : ""}`} />
        {!data.statusErr && summary.agent && <AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />}
        <span className="mem-status-text">{statusText}</span>
      </span>
      <button type="button" className="icon-btn data-refresh-btn" title={L("立即刷新", "Refresh")} aria-label={L("立即刷新", "Refresh")} onClick={() => void data.refreshAll()}>
        <RefreshSpinner active={data.refreshing} size={14} />
      </button>
      {storageButton}
      <button type="button" className="btn btn-sm subtle mem-settings-btn" title={L("长尾记忆设置", "Long-tail memory settings")} aria-label={L("长尾记忆设置", "Long-tail memory settings")} aria-expanded={settingsOpen} aria-controls="memory-settings-drawer" onClick={onOpenSettings}>
        <SlidersHorizontal size={13} /><span>{L("设置", "Settings")}</span>
      </button>
      {view === "items" ? (
        <button type="button" className="btn btn-sm primary" aria-expanded={creating} onClick={onToggleCreating}>
          <Plus size={13} /><span>{L("新建", "New")}</span>
        </button>
      ) : (
        <button
          type="button" className="btn btn-sm primary" disabled={data.runningDream}
          title={readyAgent ? undefined : readyAgentsCount === 0 ? L("还没有可用团队成员，请先前往 设置 → 团队成员", "No team member is ready. Open Settings → Team members.") : L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")}
          onClick={onDream}
        >
          <Sparkles size={13} /><span>{data.runningDream ? L("整理中…", "Organizing…") : L("立即整理", "Organize now")}</span>
        </button>
      )}
    </>
  );
}

function MemoryListFilters({ query, onQueryChange, scopeFilter, onScopeFilterChange }: {
  query: string;
  onQueryChange: (v: string) => void;
  scopeFilter: MemoryScope | "";
  onScopeFilterChange: (v: MemoryScope | "") => void;
}) {
  const { L } = useI18n();
  return (
    <div className="mem-filters">
      <SearchField variant="subtle" size="sm" className="mem-search" value={query} onChange={onQueryChange} placeholder={L("搜索记忆…", "Search memories…")} ariaLabel={L("搜索长尾记忆", "Search long-tail memories")} />
      <SelectField variant="filter" align="right" defaultValue="" ariaLabel={L("按范围筛选", "Filter by scope")} value={scopeFilter} onChange={onScopeFilterChange} options={[{ value: "", label: L("全部范围", "All scopes") }, ...MEMORY_SCOPES]} />
    </div>
  );
}

const DREAM_BUSY_ID = "memory-dream-busy";

export function reportDreamError(
  err: unknown,
  viewRef: { readonly current: "items" | "dreams" | null },
  openDreams: () => void,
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
        else if (viewRef.current === "items") openDreams();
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
  view: MemoryPanel;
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
  filters, onClearFilters, onCreate, onNotice,
}: {
  view: MemoryPanel;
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
  filters: ReactNode;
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
      {view === "items" && filters}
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
  memorySettingsTick = 0, onMemorySettingsConsumed, agents, projects, view, onOpenDreams, actionsSlot, storageButton, onOpenMemberSettings,
}: MemoryViewProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [scopeFilter, setScopeFilter] = useState<MemoryScope | "">("");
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
      const runs = await data.runDream();
      if (viewRef.current) toast.dismiss(DREAM_BUSY_ID);
      reportNotice({
        kind: "ok",
        text: runs.length > 0
          ? L("已整理记忆", "Memories organized")
          : L("记忆已很整洁，无需整理", "Memories are already clean"),
      });
    } catch (e) {
      reportDreamError(e, viewRef, onOpenDreams, data.loadDreams);
    }
  };
  const staleError = view === "items" ? data.itemsErr : data.dreams.length > 0 && data.dreamsErr;

  return (
    <div className="data-island mem-island">
      {actionsSlot && createPortal(
        <MemoryHeaderActions
          config={config} boundAgentUnavailable={boundAgentUnavailable}
          data={data} summary={summary} staleError={staleError} storageButton={storageButton}
          settingsOpen={settingsOpen} onOpenSettings={() => setSettingsOpen(true)}
          view={view} creating={creating} onToggleCreating={() => setCreating((v) => !v)}
          readyAgent={readyAgent} readyAgentsCount={readyAgents.length} onDream={() => void handleDream()}
        />,
        actionsSlot,
      )}
      <MemoryViewBody
        view={view} data={data} summary={summary} staleError={staleError}
        debounced={debounced} scopeFilter={scopeFilter} agents={agents} projects={projects}
        agentMap={agentMap} projectMap={projectMap} readyAgent={readyAgent} readyAgents={readyAgents}
        creating={creating}
        onOpenSettings={() => setSettingsOpen(true)} onOpenMemberSettings={onOpenMemberSettings}
        onSetCreating={setCreating}
        filters={data.noMemories && !query.trim() && !scopeFilter ? null : <MemoryListFilters query={query} onQueryChange={setQuery} scopeFilter={scopeFilter} onScopeFilterChange={setScopeFilter} />}
        onClearFilters={() => { setQuery(""); setScopeFilter(""); }}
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
