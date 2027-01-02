import { PageHeader, PageHeaderTabs } from "../ui/PageHeader";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { AlertTriangle, Download } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type Agent,
  type LibraryProblem,
  type LibraryViewData,
  type Project,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { usePageTab } from "../lib/navHistory";
import { toast } from "../lib/toast";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { LibrarySyncTarget, groupTwinTargets } from "./library/LibraryAgentIcons";
import { InstructionsTab } from "./library/InstructionsTab";
import { LibrarySyncBanner } from "./library/LibrarySyncBanner";
import { MagpieImportModal, type MagpieModalState } from "./library/MagpieImportModal";
import { McpTab } from "./library/McpTab";
import { ProjectsTab } from "./library/ProjectsTab";
import { SkillsTab } from "./library/SkillsTab";
import { type LibraryNotice, type LibraryTab, type RunLibraryMutation } from "./library/helpers";
import { useLibraryProblems } from "./library/useLibraryProblems";
import "./LibraryView.css";
import "./library/LibraryDetail.css";
import "./LibraryRouter.css";
import "./LibraryModals.css";

interface LibraryViewProps {
  workspaceProjects: Project[];
  onSummaryChange?: (count: number) => void;
  agents: Agent[];
  onOpenMemorySettings: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

function normalizeLibraryView(v: LibraryViewData): LibraryViewData {
  return {
    ...v,
    targets: v.targets ?? [],
    instrAgents: v.instrAgents ?? [],
    instrSets: (v.instrSets ?? []).map((s) => ({ ...s, agents: s.agents ?? [] })),
    mcp: (v.mcp ?? []).map((m) => ({ ...m, agents: m.agents ?? [] })),
    discoveredMcpGroups: v.discoveredMcpGroups ?? [],
    builtinMcpResiduals: v.builtinMcpResiduals ?? [],
    skills: (v.skills ?? []).map((sk) => ({ ...sk, agents: sk.agents ?? [] })),
    projects: (v.projects ?? []).map((p) => ({
      ...p,
      instrAgents: p.instrAgents ?? [],
      skills: p.skills ?? {},
      servers: p.servers ?? {},
    })),
  };
}

function useLibrarySync({
  hasCached,
  setData,
  setBusy,
  setNotice,
  onSummaryChange,
  syncPrunedDismissed,
}: {
  hasCached: boolean;
  setData: (view: LibraryViewData) => void;
  setBusy: (busy: boolean | string) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  onSummaryChange?: (count: number) => void;
  syncPrunedDismissed: (problems: LibraryProblem[]) => void;
}) {
  const { L } = useI18n();
  const [loading, setLoading] = useState(!hasCached);

  const applyView = useCallback(
    (v: LibraryViewData) => {
      const normalized = normalizeLibraryView(v);
      setCached(VIEW_CACHE_KEYS.library, normalized);
      setData(normalized);
      syncPrunedDismissed(normalized.problems ?? []);
      const total = normalized.instrSets.length + normalized.skills.length + normalized.mcp.length;
      onSummaryChange?.(total);
    },
    [onSummaryChange, setData, syncPrunedDismissed],
  );

  const load = useCallback(
    async (force = false) => {
      if (!getCached<LibraryViewData>(VIEW_CACHE_KEYS.library)) setLoading(true);
      try {
        const v = await fetchCached(VIEW_CACHE_KEYS.library, () => api.getLibrary(), { force });
        if (getCached(VIEW_CACHE_KEYS.library) !== v) return;
        applyView(v);
        return v;
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setLoading(false);
      }
    },
    [applyView, setNotice],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () =>
      subscribeGlobalEvents({
        onLibraryChanged: async ({ problems, targets }) => {
          const view = await load(true);
          if (!view || problems || !targets?.length) return;
          const names = groupTwinTargets(view.targets)
            .filter((group) => group.ids.some((id) => targets.includes(id)))
            .map((group) => group.primary.name);
          const label = [...new Set(names)].join(", ");
          if (label) {
            setNotice({
              kind: "ok",
              text: L(`已为新增 CLI 同步资源（${label}）`, `Synced resources for ${label}`),
            });
          }
        },
      }),
    [load, L, setNotice],
  );

  const runMutation: RunLibraryMutation = useCallback(
    async (fn, okText, opts) => {
      setBusy(opts?.syncTarget ?? true);
      setNotice(null);
      try {
        const res = await fn();
        const problems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
        applyView({ ...res.view, problems });
        const probCount = problems?.length ?? 0;
        if (probCount === 0 && okText) {
          setNotice({ kind: "ok", text: okText });
        }
        return res;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (opts?.onError) {
          opts.onError(msg);
        } else {
          setNotice({ kind: "err", text: msg });
        }
        return null;
      } finally {
        setBusy(false);
      }
    },
    [applyView, setBusy, setNotice],
  );

  return { loading, applyView, runMutation };
}

/** 超过 400ms 才算慢：弹出处理中的提示，并返回 true；更快的操作不打扰。 */
function useSlowBusy(busy: boolean) {
  const { L } = useI18n();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = window.setTimeout(() => {
      setSlow(true);
      toast.info(L("资源库正在处理，请稍候…", "Processing library changes, please wait…"), { id: "library-busy", durationMs: 0 });
    }, 400);
    return () => {
      window.clearTimeout(timer);
      setSlow(false);
      toast.dismiss("library-busy");
    };
  }, [busy, L]);
  return slow;
}

function useMagpieImport(
  applyView: (v: LibraryViewData) => void,
  setBusy: (busy: boolean) => void,
  setNotice: (notice: LibraryNotice | null) => void,
) {
  const { L } = useI18n();
  const [magpieModal, setMagpieModal] = useState<MagpieModalState | null>(null);
  const [importSeq, setImportSeq] = useState(0);

  const handleOpenMagpieImport = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importMagpieLibrary({ dryRun: true, takeover: false });
      setMagpieModal({ preview: res.result, takeover: true });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmMagpieImport = async () => {
    if (!magpieModal) return;
    const takeover = magpieModal.takeover;
    setMagpieModal(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importMagpieLibrary({ dryRun: false, takeover });
      applyView(res.view);
      setImportSeq((seq) => seq + 1);
      if ((res.view.problems?.length ?? 0) === 0) {
        setNotice({
          kind: "ok",
          text: L(
            `已从 Magpie 导入：${res.result.setsImported} 套指令、${res.result.mcpImported} 个 MCP、${res.result.skillsImported} 个技能${takeover ? "，并完成接管同步" : ""}`,
            `Imported from Magpie: ${res.result.setsImported} instruction set(s), ${res.result.mcpImported} MCP(s), ${res.result.skillsImported} skill(s)${takeover ? " and took over sync" : ""}`,
          ),
        });
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return { magpieModal, setMagpieModal, importSeq, handleOpenMagpieImport, handleConfirmMagpieImport };
}

interface LibraryTopbarProps {
  tab: LibraryTab;
  data: LibraryViewData | null;
  busy: boolean;
  loading: boolean;
  showReopenButton: boolean;
  problemCount: number;
  onSelectTab: (tab: LibraryTab) => void;
  onReopenProblems: () => void;
  onOpenMagpieImport: () => void;
  onSyncNow: () => void;
}

function LibraryTopbar({
  tab, data, busy, loading, showReopenButton, problemCount,
  onSelectTab, onReopenProblems, onOpenMagpieImport, onSyncNow,
}: LibraryTopbarProps) {
  const { L } = useI18n();
  return (
    <PageHeader
      title={L("资源库", "Library")}
      tabs={
        <PageHeaderTabs
          ariaLabel={L("资源类型", "Library sections")}
          items={[
            { id: "instructions", label: L("指令集", "Instructions"), count: data?.instrSets.length },
            { id: "skills", label: "Skills", count: data?.skills.length },
            { id: "mcp", label: "MCP", count: data?.mcp.length },
            { id: "projects", label: L("项目", "Projects"), count: data?.projects.length },
          ]}
          value={tab}
          onChange={onSelectTab}
        />
      }
    >
      {showReopenButton && (
        <button
          type="button"
          className="btn ghost btn-sm lib-warn-pill"
          onClick={onReopenProblems}
        >
          <AlertTriangle size={13} />
          <span>{L(`同步提醒 (${problemCount})`, `Sync alerts (${problemCount})`)}</span>
        </button>
      )}
      {data?.magpieDetected && !data.magpieImported && (
        <button
          type="button"
          className="btn btn-sm lib-magpie-btn"
          disabled={busy}
          onClick={onOpenMagpieImport}
          title={L("从 ~/.config/magpie 导入指令集、MCP 与 Skills", "Import instructions, MCPs, and Skills from ~/.config/magpie")}
        >
          <Download size={13} />
          <span>{L("从 Magpie 导入", "Import from Magpie")}</span>
        </button>
      )}
      <button
        type="button"
        className="btn primary btn-sm"
        disabled={busy || loading}
        onClick={onSyncNow}
      >
        <RefreshSpinner active={busy} size={13} />
        <span>{L("立即同步", "Sync now")}</span>
      </button>
    </PageHeader>
  );
}

interface LibraryTabContentProps {
  tab: LibraryTab;
  data: LibraryViewData | null;
  loading: boolean;
  busy: boolean;
  importSeq: number;
  agents: Agent[];
  workspaceProjects: Project[];
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (view: LibraryViewData) => void;
  runMutation: RunLibraryMutation;
  onOpenMemorySettings: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

function LibraryTabContent({
  tab, data, loading, busy, importSeq, agents, workspaceProjects,
  setBusy, setNotice, applyView, runMutation,
  onOpenMemorySettings, onOpenMemory, onOpenWorks, onOpenCLITools,
}: LibraryTabContentProps) {
  const { L } = useI18n();
  if (loading && !data) {
    return <div className="lib-empty">{L("正在读取本机 Agent 与资源库...", "Loading local agents and library...")}</div>;
  }
  if (!data) {
    return <div className="lib-empty">{L("无法加载资源库", "Unable to load library")}</div>;
  }
  return (
    <>
      {tab === "instructions" && (
        <InstructionsTab
          key={`instructions-${importSeq}`}
          data={data}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={applyView}
          runMutation={runMutation}
        />
      )}
      {tab === "skills" && (
        <SkillsTab
          data={data}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={applyView}
          runMutation={runMutation}
        />
      )}
      {tab === "mcp" && (
        <McpTab
          data={data}
          agents={agents}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={applyView}
          runMutation={runMutation}
          onOpenMemorySettings={onOpenMemorySettings}
          onOpenMemory={onOpenMemory}
          onOpenWorks={onOpenWorks}
          onOpenCLITools={onOpenCLITools}
        />
      )}
      {tab === "projects" && (
        <ProjectsTab
          key={`projects-${importSeq}`}
          data={data}
          workspaceProjects={workspaceProjects}
          busy={busy}
          runMutation={runMutation}
        />
      )}
    </>
  );
}

export function LibraryView({
  agents,
  onOpenMemorySettings,
  workspaceProjects,
  onSummaryChange,
  onOpenMemory,
  onOpenWorks,
  onOpenCLITools,
}: LibraryViewProps) {
  const { L } = useI18n();
  const cachedView = getCached<LibraryViewData>(VIEW_CACHE_KEYS.library) ?? null;
  const [tab, setTab] = usePageTab<LibraryTab>("library", "instructions");
  const [data, setData] = useState<LibraryViewData | null>(cachedView);
  const [operation, setBusy] = useState<boolean | string>(false);
  const busy = Boolean(operation);
  const slow = useSlowBusy(busy);
  const bannerRef = useRef<HTMLElement | null>(null);

  const setNotice = useCallback((next: LibraryNotice | null) => {
    if (!next) return;
    const opts = next.action
      ? { action: { label: next.action.label, onClick: next.action.onClick } }
      : undefined;
    if (next.kind === "err") toast.error(next.text, opts);
    else if (next.kind === "warn") toast.warning(next.text, opts);
    else toast.success(next.text, opts);
  }, []);

  const {
    visibleProblems,
    problemCount,
    showReopenButton,
    syncPrunedDismissed,
    handleDismissProblems,
    handleReopenProblems,
  } = useLibraryProblems(data, tab, setTab, bannerRef);

  const { loading, applyView, runMutation } = useLibrarySync({
    hasCached: Boolean(cachedView),
    setData,
    setBusy,
    setNotice,
    onSummaryChange,
    syncPrunedDismissed,
  });

  const { magpieModal, setMagpieModal, importSeq, handleOpenMagpieImport, handleConfirmMagpieImport } =
    useMagpieImport(applyView, setBusy, setNotice);

  return (
    <div className="lib-island">
      <LibraryTopbar
        tab={tab}
        data={data}
        busy={operation === true || slow}
        loading={loading}
        showReopenButton={showReopenButton}
        problemCount={problemCount}
        onSelectTab={setTab}
        onReopenProblems={handleReopenProblems}
        onOpenMagpieImport={() => {
          if (!busy) void handleOpenMagpieImport();
        }}
        onSyncNow={() => {
          if (!busy) void runMutation(() => api.syncLibrary(), L("全量同步完成", "Full sync complete"));
        }}
      />

      <LibrarySyncTarget.Provider value={typeof operation === "string" ? operation : ""}>
      <div className={`lib-body${busy ? " is-busy" : ""}`}>
        <div className="lib-inner">
          {data && data.targets.length === 0 && (
            <div className="lib-banner">
              <span>{L("尚未检测到可用的 CLI", "No available CLI detected")}</span>
              <button type="button" className="btn btn-sm" onClick={onOpenCLITools}>{L("前往安装 CLI", "Install CLI")}</button>
            </div>
          )}

          {data && visibleProblems.length > 0 && (
            <LibrarySyncBanner
              data={data}
              problems={visibleProblems}
              busy={busy}
              isSkillsTab={tab === "skills"}
              bannerRef={bannerRef}
              onDismiss={handleDismissProblems}
              setBusy={setBusy}
              setNotice={setNotice}
              applyView={applyView}
              runMutation={runMutation}
            />
          )}

          <LibraryTabContent
            tab={tab}
            data={data}
            loading={loading}
            busy={busy}
            importSeq={importSeq}
            agents={agents}
            workspaceProjects={workspaceProjects}
            setBusy={setBusy}
            setNotice={setNotice}
            applyView={applyView}
            runMutation={runMutation}
            onOpenMemorySettings={onOpenMemorySettings}
            onOpenMemory={onOpenMemory}
            onOpenWorks={onOpenWorks}
            onOpenCLITools={onOpenCLITools}
          />
        </div>
      </div>

      </LibrarySyncTarget.Provider>

      <MagpieImportModal
        magpieModal={magpieModal}
        setMagpieModal={setMagpieModal}
        onConfirm={handleConfirmMagpieImport}
      />
    </div>
  );
}
