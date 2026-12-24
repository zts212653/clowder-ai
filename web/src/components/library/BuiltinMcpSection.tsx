import {
  Brain,
  FolderOpen,
  Plus,
  Search,
} from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import {
  api,
  type BrowserStatus,
  type LibraryBuiltinMCPResidual,
  type LibraryMCPServer,
  type LibraryTargetInfo,
  type LibraryViewData,
  type WebSearchConfig,
  type WebSearchStatus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { resolveWebSearchSources } from "./WebSearchConfigModal";
import type { BrowserUninstallState } from "./BrowserMcpModals";
import { BuiltinBrowserRow } from "./BuiltinBrowserRow";
import { DetectedAgentBadges } from "./DiscoveredMcpSection";
import { collectFailedMcpAgents, summarizeBatchAddResults, type BatchAddOutcome, type BuiltinResidualProps } from "./mcpDedupHelpers";
import type { LibraryNotice, RunLibraryMutation } from "./helpers";

interface BuiltinMcpSectionProps {
  data: LibraryViewData;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  browserStatus: BrowserStatus | null;
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>;
  browserOpen: boolean;
  setBrowserOpen: Dispatch<SetStateAction<boolean>>;
  idleMinDraft: string;
  setIdleMinDraft: Dispatch<SetStateAction<string>>;
  maxTabsDraft: string;
  setMaxTabsDraft: Dispatch<SetStateAction<string>>;
  setBrowserUninstallModal: Dispatch<SetStateAction<BrowserUninstallState | null>>;
  handleAddBuiltInBrowser: () => Promise<void>;
  handleOpenBrowserGuide: () => Promise<void>;
  webSearchStatus: WebSearchStatus | null;
  webSearchDraft: WebSearchConfig;
  setWebSearchOpen: Dispatch<SetStateAction<boolean>>;
  handleEnableBuiltInWebSearch: () => Promise<void>;
  handleUninstallBuiltInWebSearch: () => Promise<void>;
  memoryServer: LibraryMCPServer | undefined;
  memoryDot: ReactNode;
  memoryTags: ReactNode;
  memoryHint: (where: "library" | "builtin") => ReactNode;
  toggleBuiltInMemory: (enable: boolean) => Promise<void>;
  artifacts: LibraryMCPServer | undefined;
  artifactDot: ReactNode;
  artifactStatus: string;
  syncIssue: { error: string } | undefined;
  magpieActive: boolean | undefined;
  hasCLI: boolean;
  assigned: LibraryTargetInfo[];
  runMutation: RunLibraryMutation;
  toggleArtifacts: (enabled: boolean) => Promise<unknown>;
  locateMagpie: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

interface BuiltinWebSearchRowProps extends BuiltinResidualProps {
  hasWebSearchMCP: boolean;
  busy: boolean;
  webSearchStatus: WebSearchStatus | null;
  webSearchDraft: WebSearchConfig;
  setWebSearchOpen: Dispatch<SetStateAction<boolean>>;
  handleEnableBuiltInWebSearch: () => Promise<void>;
  handleUninstallBuiltInWebSearch: () => Promise<void>;
  targetById: Map<string, LibraryTargetInfo>;
}

function BuiltinWebSearchRow({
  hasWebSearchMCP,
  busy,
  webSearchStatus,
  webSearchDraft,
  setWebSearchOpen,
  handleEnableBuiltInWebSearch,
  handleUninstallBuiltInWebSearch,
  residual,
  targetById,
  failedAgents,
  onCleanupResidual,
}: BuiltinWebSearchRowProps) {
  const { L } = useI18n();
  const wsReady = Boolean(webSearchStatus?.ready);
  const wsActive = webSearchStatus?.activeBackend || L("免 Key", "Keyless");
  const wsSources = resolveWebSearchSources(webSearchDraft, webSearchStatus);
  const wsEnabled = wsSources.filter((s) => s.enabled);
  const wsChainText =
    wsEnabled.length > 0
      ? L(
          `降级链：${wsEnabled.map((s) => s.name).join(" → ")}`,
          `Fallback chain: ${wsEnabled.map((s) => s.name).join(" → ")}`,
        )
      : L("暂无启用的搜索引擎，点击右侧配置搜索源", "No search engines enabled; click Configure on the right");

  return (
    <div className="lib-group-item">
      <div className="lib-row is-clickable" onClick={() => setWebSearchOpen(true)}>
        <span className="lib-glyph lib-browser-glyph">
          <Search size={14} />
          <span className={`lib-browser-dot${wsReady ? " is-on" : ""}`} />
        </span>
        <div className="lib-who">
          <div className="lib-name-line">
            <span className="lib-name">Clowder Web Search</span>
            {wsReady ? (
              <span className="lib-tag is-green">
                {L(`主源 · ${wsActive}`, `Primary · ${wsActive}`)}
              </span>
            ) : (
              <span className="lib-tag is-warn">{L("未启用引擎", "No active engine")}</span>
            )}
            <span className="lib-tag">
              {L(`${wsEnabled.length} / ${wsSources.length} 启用`, `${wsEnabled.length} / ${wsSources.length} enabled`)}
            </span>
            {!hasWebSearchMCP && residual && (
              <span className="lib-tag is-blue">{L("检测到已有配置", "Existing config detected")}</span>
            )}
            {!hasWebSearchMCP && residual?.stalePath && (
              <span className="lib-tag is-warn">{L("原安装路径已失效", "Previous path missing")}</span>
            )}
          </div>
          <div className="lib-sub">{wsChainText}</div>
        </div>

        <div className="lib-browser-acts" onClick={(e) => e.stopPropagation()}>
          {hasWebSearchMCP ? (
            <>
              <button type="button" className="btn btn-sm" onClick={() => setWebSearchOpen(true)}>
                {L("管理", "Manage")}
              </button>
              <button
                type="button"
                className="btn danger-ghost btn-sm"
                disabled={busy}
                onClick={() => void handleUninstallBuiltInWebSearch()}
              >
                {L("卸载", "Uninstall")}
              </button>
            </>
          ) : (
            <>
              {residual && onCleanupResidual ? (
                <button
                  type="button"
                  className="btn danger-ghost btn-sm"
                  disabled={busy}
                  onClick={onCleanupResidual}
                >
                  {L("清理", "Clean up")}
                </button>
              ) : (
                <button type="button" className="btn btn-sm" onClick={() => setWebSearchOpen(true)}>
                  {L("管理", "Manage")}
                </button>
              )}
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={busy}
                onClick={() => void handleEnableBuiltInWebSearch()}
              >
                <Plus size={13} />
                <span>{L("添加", "Add")}</span>
              </button>
            </>
          )}
        </div>
      </div>
      {!hasWebSearchMCP && residual && (
        <div className="lib-residual-foot">
          <DetectedAgentBadges agentIds={residual.agents} targetById={targetById} failedAgents={failedAgents} />
        </div>
      )}
    </div>
  );
}

interface BuiltinMemoryRowProps extends BuiltinResidualProps {
  synced: boolean;
  busy: boolean;
  memoryDot: ReactNode;
  memoryTags: ReactNode;
  memoryHint: (where: "library" | "builtin") => ReactNode;
  toggleBuiltInMemory: (enable: boolean) => Promise<void>;
  onOpenMemory?: () => void;
  targetById: Map<string, LibraryTargetInfo>;
}

function BuiltinMemoryRow({
  synced,
  busy,
  memoryDot,
  memoryTags,
  memoryHint,
  toggleBuiltInMemory,
  onOpenMemory,
  residual,
  targetById,
  failedAgents,
  onCleanupResidual,
}: BuiltinMemoryRowProps) {
  const { L } = useI18n();
  const openMemory = () => onOpenMemory?.();
  return (
    <div className="lib-group-item">
      <div className="lib-row is-clickable lib-memory" onClick={openMemory}>
        <span className="lib-glyph lib-browser-glyph">
          <Brain size={14} />
          {memoryDot}
        </span>
        <div className="lib-who">
          <div className="lib-name-line">
            <span className="lib-name">Clowder Memory</span>
            <span className="lib-tag">{L("内置", "Built-in")}</span>
            {!synced && residual && (
              <span className="lib-tag is-blue">{L("检测到已有配置", "Existing config detected")}</span>
            )}
            {!synced && residual?.stalePath && (
              <span className="lib-tag is-warn">{L("原安装路径已失效", "Previous path missing")}</span>
            )}
            {memoryTags}
          </div>
          <div className="lib-sub">
            {L(
              "伙伴活记忆默认注入固定主题。长尾记忆按需检索，平时不占上下文。本机 CLI 默认可用，添加 MCP 后可供外部 CLI 共享。",
              "Companion living memories load by default. Long-tail memories only use context when retrieved. Local CLI access is built in. Add MCP for external CLIs.",
            )}
          </div>
        </div>
        <div
          className="lib-browser-acts"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {!synced && residual && onCleanupResidual ? (
            <button
              type="button"
              className="btn danger-ghost btn-sm"
              disabled={busy}
              onClick={onCleanupResidual}
            >
              {L("清理", "Clean up")}
            </button>
          ) : (
            <button type="button" className="btn btn-sm" onClick={openMemory}>
              {L("管理", "Manage")}
            </button>
          )}
          {synced ? (
            <button
              type="button"
              className="btn danger-ghost btn-sm"
              disabled={busy}
              onClick={() => void toggleBuiltInMemory(false)}
            >
              {L("卸载", "Uninstall")}
            </button>
          ) : (
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={busy}
              onClick={() => void toggleBuiltInMemory(true)}
            >
              <Plus size={13} />
              <span>{L("添加", "Add")}</span>
            </button>
          )}
        </div>
      </div>
      {!synced && residual && (
        <div className="lib-residual-foot">
          <DetectedAgentBadges agentIds={residual.agents} targetById={targetById} failedAgents={failedAgents} />
        </div>
      )}
      {memoryHint("builtin")}
    </div>
  );
}

interface BuiltinArtifactsRowProps extends BuiltinResidualProps {
  artifacts: LibraryMCPServer | undefined;
  artifactDot: ReactNode;
  artifactStatus: string;
  syncIssue: { error: string } | undefined;
  magpieActive: boolean | undefined;
  hasCLI: boolean;
  assigned: LibraryTargetInfo[];
  busy: boolean;
  runMutation: RunLibraryMutation;
  toggleArtifacts: (enabled: boolean) => Promise<unknown>;
  locateMagpie: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
  targetById: Map<string, LibraryTargetInfo>;
}

function BuiltinArtifactsStatusLines({
  artifacts,
  syncIssue,
  magpieActive,
  hasCLI,
  busy,
  runMutation,
  locateMagpie,
}: Pick<
  BuiltinArtifactsRowProps,
  "artifacts" | "syncIssue" | "magpieActive" | "hasCLI" | "busy" | "runMutation" | "locateMagpie"
>) {
  const { L } = useI18n();
  return (
    <>
      {artifacts?.disabled ? (
        <button
          type="button"
          className="btn ghost btn-sm"
          disabled={busy}
          onClick={() => void runMutation(() => api.toggleLibraryMCP("clowder-artifacts", true))}
        >
          {L("重新启用", "Resume")}
        </button>
      ) : (
        syncIssue && (
          <div className="lib-sub">
            {syncIssue.error}{" "}
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy}
              onClick={() => void runMutation(() => api.syncLibrary())}
            >
              {L("重试同步", "Retry sync")}
            </button>
          </div>
        )
      )}
      {!hasCLI && <div className="lib-sub">{L("暂无可用 CLI", "No CLI available")}</div>}
      {magpieActive && (
        <div className="lib-sub">
          {L("Magpie Artifacts 已启用，作品可能发往 Magpie。", "Magpie Artifacts is enabled and may receive works.")}
          <button type="button" className="btn ghost btn-sm" onClick={locateMagpie}>
            {L("定位 magpie-artifacts", "Locate magpie-artifacts")}
          </button>
        </div>
      )}
    </>
  );
}

function BuiltinArtifactsRow({
  artifacts,
  artifactDot,
  artifactStatus,
  syncIssue,
  magpieActive,
  hasCLI,
  assigned,
  busy,
  runMutation,
  toggleArtifacts,
  locateMagpie,
  onOpenWorks,
  onOpenCLITools,
  residual,
  targetById,
  failedAgents,
  onCleanupResidual,
}: BuiltinArtifactsRowProps) {
  const { L } = useI18n();
  return (
    <div className="lib-group-item">
      <div
        className="lib-row is-clickable lib-artifacts"
        role="button"
        tabIndex={0}
        aria-label={L("管理作品库", "Manage works")}
        onClick={(e) => {
          if (!(e.target as Element).closest("button")) onOpenWorks();
        }}
        onKeyDown={(e) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            onOpenWorks();
          }
        }}
      >
        <span className="lib-glyph lib-browser-glyph">
          <FolderOpen size={14} />
          {artifactDot}
        </span>
        <div className="lib-who">
          <div className="lib-name-line">
            <span className="lib-name">Clowder Artifacts</span>
            <span className="lib-tag">{L("内置", "Built-in")}</span>
            <span className="lib-tag is-green">{L("本机可用", "Available locally")}</span>
            {!artifacts && residual && (
              <span className="lib-tag is-blue">{L("检测到已有配置", "Existing config detected")}</span>
            )}
            {!artifacts && residual?.stalePath && (
              <span className="lib-tag is-warn">{L("原安装路径已失效", "Previous path missing")}</span>
            )}
            {artifactStatus && (
              <span className={syncIssue && !artifacts?.disabled ? "lib-tag is-warn" : "lib-tag"}>
                {artifactStatus}
              </span>
            )}
          </div>
          <div className="lib-sub">
            {artifacts
              ? L("本机作品库和 CLI 仍可用。卸载只撤回外部配置，保留所有作品。", "Local works and CLI remain available. Uninstalling removes only external configuration.")
              : L("本机作品库和 CLI 默认可用。添加后，外部 CLI 可发布、列出、读取、打开和删除作品。", "Local works and CLI are built in. Add MCP to publish, list, read, open and delete works from external CLIs.")}
          </div>
          <BuiltinArtifactsStatusLines
            artifacts={artifacts}
            syncIssue={syncIssue}
            magpieActive={magpieActive}
            hasCLI={hasCLI}
            busy={busy}
            runMutation={runMutation}
            locateMagpie={locateMagpie}
          />
        </div>
        <div className="lib-browser-acts">
          {!artifacts && residual && onCleanupResidual ? (
            <button
              type="button"
              className="btn danger-ghost btn-sm"
              disabled={busy}
              onClick={onCleanupResidual}
            >
              {L("清理", "Clean up")}
            </button>
          ) : (
            <button type="button" className="btn btn-sm" onClick={onOpenWorks}>
              {L("管理", "Manage")}
            </button>
          )}
          {(!hasCLI || (artifacts && artifacts.agents?.length > 0 && !assigned.length)) && (
            <button type="button" className="btn btn-sm" onClick={onOpenCLITools}>
              {L("前往 CLI 工具", "Go to CLI tools")}
            </button>
          )}
          {artifacts ? (
            <button
              type="button"
              className="btn danger-ghost btn-sm"
              disabled={busy}
              onClick={() => void toggleArtifacts(false)}
            >
              {L("卸载", "Uninstall")}
            </button>
          ) : (
            hasCLI && (
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={busy}
                onClick={() => void toggleArtifacts(true)}
              >
                <Plus size={13} />
                {L("添加", "Add")}
              </button>
            )
          )}
        </div>
      </div>
      {!artifacts && residual && (
        <div className="lib-residual-foot">
          <DetectedAgentBadges agentIds={residual.agents} targetById={targetById} failedAgents={failedAgents} />
        </div>
      )}
    </div>
  );
}

async function runAddAllBuiltinResiduals(
  pendingResiduals: LibraryBuiltinMCPResidual[],
  props: BuiltinMcpSectionProps & { applyView: (v: LibraryViewData) => void },
  L: (zh: string, en: string) => string,
) {
  props.setBusy(true);
  props.setNotice(null);
  const outcomes: BatchAddOutcome[] = [];
  let latestView: LibraryViewData | null = null;
  try {
    for (const r of pendingResiduals) {
      try {
        if (r.name === "clowder-browser") {
          const res = await api.enableBrowserMCP(false);
          latestView = res.view;
          props.setBrowserStatus(res.status);
          const bad = (res.view.problems ?? []).filter((p) => p.kind === "mcp");
          outcomes.push(bad.length ? { name: r.name, ok: false, error: bad[0].error } : { name: r.name, ok: true });
        } else if (r.name === "clowder-web-search") {
          const res = await api.enableWebSearchMCP();
          latestView = res.view;
          const bad = (res.view.problems ?? []).filter((p) => p.kind === "mcp");
          outcomes.push(bad.length ? { name: r.name, ok: false, error: bad[0].error } : { name: r.name, ok: true });
        } else if (r.name === "clowder-memory") {
          const res = await api.setMemoryMCP(true);
          if (res.view) latestView = res.view;
          const bad = (res.view?.problems ?? []).filter((p) => p.kind === "mcp");
          outcomes.push(bad.length ? { name: r.name, ok: false, error: bad[0].error } : { name: r.name, ok: true });
        } else if (r.name === "clowder-artifacts") {
          const res = await api.setArtifactsMCP(true);
          if (res.view) latestView = res.view;
          const bad = (res.view?.problems ?? []).filter((p) => p.kind === "mcp");
          outcomes.push(bad.length ? { name: r.name, ok: false, error: bad[0].error } : { name: r.name, ok: true });
        }
      } catch (e) {
        outcomes.push({ name: r.name, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (latestView) props.applyView(latestView);
    const summary = summarizeBatchAddResults(outcomes);
    props.setNotice(
      summary.kind === "ok"
        ? { kind: "ok", text: L(`已全部添加 ${summary.okCount} 个内置 MCP 并完成同步`, `Added all ${summary.okCount} built-in MCP server(s) and synced`) }
        : { kind: "err", text: L(`已添加 ${summary.okCount}/${outcomes.length} 个内置 MCP，${summary.failed.length} 项存在失败：${summary.detail}`, `Added ${summary.okCount}/${outcomes.length} built-in MCP server(s); ${summary.failed.length} failed: ${summary.detail}`) },
    );
  } finally {
    props.setBusy(false);
  }
}

export function BuiltinMcpSection(props: BuiltinMcpSectionProps & { applyView: (v: LibraryViewData) => void }) {
  const { L } = useI18n();
  const hasBrowserMCP = props.data.mcp.some((m) => m.name === "clowder-browser");
  const hasWebSearchMCP = props.data.mcp.some((m) => m.name === "clowder-web-search");
  const targetById = new Map(props.data.targets.map((t) => [t.id, t]));
  const residualsByName = new Map(
    (props.data.builtinMcpResiduals ?? []).map((r) => [r.name, r]),
  );
  const failedFor = (name: string, candidateAgents?: string[]) =>
    collectFailedMcpAgents(props.data.problems, props.data.targets, name, candidateAgents);

  const pendingResiduals = [
    !hasBrowserMCP && residualsByName.get("clowder-browser"),
    !hasWebSearchMCP && residualsByName.get("clowder-web-search"),
    !props.memoryServer && residualsByName.get("clowder-memory"),
    !props.artifacts && residualsByName.get("clowder-artifacts"),
  ].filter(Boolean) as LibraryBuiltinMCPResidual[];

  const handleCleanup = async (name: string) => {
    props.setBusy(true);
    props.setNotice(null);
    try {
      const res = await api.cleanupBuiltinMCPResidual(name);
      props.applyView(res.view);
      const failedCount = Object.keys(res.result.failed ?? {}).length;
      const backupNote = res.result.backupPaths?.length
        ? L(` · 已备份至 ${res.result.backupPaths[0]}`, ` · Backed up to ${res.result.backupPaths[0]}`)
        : "";
      if (failedCount > 0) {
        props.setNotice({
          kind: "err",
          text: L(
            `清理「${name}」残留时有 ${failedCount} 端失败${backupNote}`,
            `Cleanup for "${name}" failed on ${failedCount} agent(s)${backupNote}`,
          ),
        });
      } else {
        props.setNotice({
          kind: "ok",
          text: L(
            `已清理「${name}」残留配置（${(res.result.removed ?? []).length} 端）${backupNote}`,
            `Cleaned up "${name}" residual (${(res.result.removed ?? []).length} agent(s))${backupNote}`,
          ),
        });
      }
    } catch (e) {
      props.setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      props.setBusy(false);
    }
  };

  const handleAddAllResiduals = async () => {
    if (props.busy || pendingResiduals.length === 0) return;
    await runAddAllBuiltinResiduals(pendingResiduals, props, L);
  };

  return (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("猫咖内置 MCP", "Built-in Clowder MCP")}</span>
        <span className="lib-group-right">
          {pendingResiduals.length >= 2 && (
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={props.busy}
              onClick={() => void handleAddAllResiduals()}
            >
              <Plus size={12} />
              <span>{L(`全部添加（${pendingResiduals.length}）`, `Add all (${pendingResiduals.length})`)}</span>
            </button>
          )}
          <span>{L("随猫咖自带 · 一键添加、引导安装与完整卸载", "Bundled with Clowder · one-click install, setup & removal")}</span>
        </span>
      </div>
      <div className="lib-card">
        <BuiltinBrowserRow
          hasBrowserMCP={hasBrowserMCP}
          busy={props.busy}
          setBusy={props.setBusy}
          setNotice={props.setNotice}
          browserStatus={props.browserStatus}
          setBrowserStatus={props.setBrowserStatus}
          browserOpen={props.browserOpen}
          setBrowserOpen={props.setBrowserOpen}
          idleMinDraft={props.idleMinDraft}
          setIdleMinDraft={props.setIdleMinDraft}
          maxTabsDraft={props.maxTabsDraft}
          setMaxTabsDraft={props.setMaxTabsDraft}
          setBrowserUninstallModal={props.setBrowserUninstallModal}
          handleAddBuiltInBrowser={props.handleAddBuiltInBrowser}
          handleOpenBrowserGuide={props.handleOpenBrowserGuide}
          residual={residualsByName.get("clowder-browser")}
          targetById={targetById}
          failedAgents={failedFor("clowder-browser", residualsByName.get("clowder-browser")?.agents)}
          onCleanupResidual={() => void handleCleanup("clowder-browser")}
        />
        <BuiltinWebSearchRow
          hasWebSearchMCP={hasWebSearchMCP}
          busy={props.busy}
          webSearchStatus={props.webSearchStatus}
          webSearchDraft={props.webSearchDraft}
          setWebSearchOpen={props.setWebSearchOpen}
          handleEnableBuiltInWebSearch={props.handleEnableBuiltInWebSearch}
          handleUninstallBuiltInWebSearch={props.handleUninstallBuiltInWebSearch}
          residual={residualsByName.get("clowder-web-search")}
          targetById={targetById}
          failedAgents={failedFor("clowder-web-search", residualsByName.get("clowder-web-search")?.agents)}
          onCleanupResidual={() => void handleCleanup("clowder-web-search")}
        />
        <BuiltinMemoryRow
          synced={Boolean(props.memoryServer)}
          busy={props.busy}
          memoryDot={props.memoryDot}
          memoryTags={props.memoryTags}
          memoryHint={props.memoryHint}
          toggleBuiltInMemory={props.toggleBuiltInMemory}
          onOpenMemory={props.onOpenMemory}
          residual={residualsByName.get("clowder-memory")}
          targetById={targetById}
          failedAgents={failedFor("clowder-memory", residualsByName.get("clowder-memory")?.agents)}
          onCleanupResidual={() => void handleCleanup("clowder-memory")}
        />
        <BuiltinArtifactsRow
          artifacts={props.artifacts}
          artifactDot={props.artifactDot}
          artifactStatus={props.artifactStatus}
          syncIssue={props.syncIssue}
          magpieActive={props.magpieActive}
          hasCLI={props.hasCLI}
          assigned={props.assigned}
          busy={props.busy}
          runMutation={props.runMutation}
          toggleArtifacts={props.toggleArtifacts}
          locateMagpie={props.locateMagpie}
          onOpenWorks={props.onOpenWorks}
          onOpenCLITools={props.onOpenCLITools}
          residual={residualsByName.get("clowder-artifacts")}
          targetById={targetById}
          failedAgents={failedFor("clowder-artifacts", residualsByName.get("clowder-artifacts")?.agents)}
          onCleanupResidual={() => void handleCleanup("clowder-artifacts")}
        />
      </div>
    </>
  );
}
