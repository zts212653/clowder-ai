import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { Plus } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { api, type Agent, type LibraryDiscoveredMCPGroup, type LibraryMCPServer, type LibraryTargetInfo, type LibraryViewData } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useDialogFocusTrap } from "../../lib/useDialogFocusTrap";
import { groupTwinTargets } from "./LibraryAgentIcons";
import { WebSearchConfigModal } from "./WebSearchConfigModal";
import { BrowserMcpModals } from "./BrowserMcpModals";
import { BuiltinMcpSection } from "./BuiltinMcpSection";
import { McpFormModal, type McpFormTarget } from "./McpFormModal";
import { McpRouterCard } from "./McpRouterCard";
import { DiscoveredMcpSection } from "./DiscoveredMcpSection";
import { McpRouterSubpage } from "./McpRouterSubpage";
import { type LibraryNotice, type RunLibraryMutation } from "./helpers";
import { useArtifactsMcpState, useBrowserMcpState, useMemoryMcpState, useWebSearchMcpState } from "./useMcpBuiltins";

import { McpServerRow } from "./McpServerRow";
import { McpObservationPanel } from "./McpObservationPanel";
import type { LibraryMCPCleanupResult } from "../../lib/api";

type ExternalConfirmState = { action: "disable" | "delete"; name: string };
interface McpTabProps {
  data: LibraryViewData;
  agents: Agent[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  runMutation: RunLibraryMutation;
  onOpenMemorySettings: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

interface McpLibraryServersSectionProps {
  data: LibraryViewData;
  routerEnabled: boolean;
  routerRefreshing: boolean;
  serverTools: NonNullable<LibraryViewData["mcpRouter"]>["serverTools"];
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct";
  browser: ReturnType<typeof useBrowserMcpState>;
  webSearch: ReturnType<typeof useWebSearchMcpState>;
  memory: ReturnType<typeof useMemoryMcpState>;
  art: ReturnType<typeof useArtifactsMcpState>;
  onRefreshCatalog: () => void;
  onAddNew: () => void;
  onEdit: (srv: LibraryMCPServer) => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onCleanupExternal: (name: string) => void;
  onRequestExternalConfirm: (action: "disable" | "delete", name: string) => void;
  runMutation: RunLibraryMutation;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
}

function McpLibraryServersSection({
  data, routerEnabled, routerRefreshing, serverTools, mcpTargets, busy,
  effectiveRouteMode, browser, webSearch, memory, art,
  onRefreshCatalog, onAddNew, onEdit, onOpenMemory, onOpenWorks,
  onCleanupExternal, onRequestExternalConfirm, runMutation,
  setBusy, setNotice, applyView,
}: McpLibraryServersSectionProps) {
  const { L } = useI18n();
  const libDiffByName = useMemo(() => {
    const map = new Map<string, LibraryDiscoveredMCPGroup>();
    for (const g of data.discoveredMcpGroups ?? []) {
      if (g.inLibrary) map.set(g.name, g);
    }
    return map;
  }, [data.discoveredMcpGroups]);
  const obsByName = useMemo(
    () => new Map((data.mcpObservations ?? []).map((o) => [o.name, o])),
    [data.mcpObservations],
  );
  return (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("库内服务器", "Library Servers")}</span>
        {routerEnabled && (
          <span className="lib-group-note">
            {L("点击行尾标签可一键切换「进路由 / 直连」", "Click a row pill to switch between Router and Direct")}
          </span>
        )}
        <span className="lib-group-right">
          {routerEnabled && (
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy || routerRefreshing}
              title={L("重新探测已收进路由的服务工具目录", "Re-probe tool catalog for routed servers")}
              onClick={onRefreshCatalog}
            >
              <RefreshSpinner active={routerRefreshing} size={12} />
              <span>{routerRefreshing ? L("刷新中…", "Refreshing…") : L("刷新目录", "Refresh catalog")}</span>
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={onAddNew}>
            <Plus size={13} />
            <span>{L("添加 MCP", "Add MCP")}</span>
          </button>
        </span>
      </div>

      {data.mcp.length === 0 ? (
        <div className="lib-empty">
          <b>{L("还没有 MCP 服务器", "No MCP servers yet")}</b>
          <p>{L("点击右上角「添加 MCP」，或从下方「猫咖内置 MCP」一键启用。", "Click \"Add MCP\" above, or enable a built-in Clowder MCP below.")}</p>
        </div>
      ) : (
        <div className="lib-card">
          {data.mcp.map((srv) => (
            <McpServerRow
              key={srv.name}
              srv={srv}
              artifacts={art.artifacts}
              routerEnabled={routerEnabled}
              routeMode={effectiveRouteMode(srv)}
              toolInfo={serverTools?.[srv.name]}
              mcpTargets={mcpTargets}
              busy={busy}
              browserStatus={browser.browserStatus}
              webSearchStatus={webSearch.webSearchStatus}
              memoryDot={memory.memoryDot}
              memoryTags={memory.memoryTags}
              memoryHint={memory.memoryHint}
              artifactDot={art.artifactDot}
              artifactStatus={art.artifactStatus}
              onManageBrowser={() => {
                browser.setBrowserOpen(true);
                document.getElementById("lib-built-in-browser")?.scrollIntoView({ block: "start" });
              }}
              onManageSearch={() => webSearch.setWebSearchOpen(true)}
              onOpenMemory={onOpenMemory}
              onOpenWorks={onOpenWorks}
              onEdit={onEdit}
              onUninstallBrowser={browser.setBrowserUninstallModal}
              onToggleArtifacts={art.toggleArtifacts}
              onToggleBuiltInMemory={memory.toggleBuiltInMemory}
              onUninstallWebSearch={webSearch.handleUninstallBuiltInWebSearch}
              onSetMemoryGuide={memory.setMemoryGuide}
              runMutation={runMutation}
              localDiff={libDiffByName.get(srv.name)}
              observation={obsByName.get(srv.name)}
              onCleanupExternal={onCleanupExternal}
              onRequestExternalConfirm={onRequestExternalConfirm}
              problems={data.problems}
              libraryDir={data.dir}
              setBusy={setBusy}
              setNotice={setNotice}
              applyView={applyView}
            />
          ))}
        </div>
      )}
    </>
  );
}

interface McpTabModalsProps {
  data: LibraryViewData;
  mcpTargets: LibraryTargetInfo[];
  mcpFormTarget: McpFormTarget | null;
  setMcpFormTarget: (t: McpFormTarget | null) => void;
  busy: boolean;
  setNotice: (notice: LibraryNotice | null) => void;
  runMutation: RunLibraryMutation;
  browser: ReturnType<typeof useBrowserMcpState>;
  webSearch: ReturnType<typeof useWebSearchMcpState>;
}

function McpTabModals({
  data, mcpTargets, mcpFormTarget, setMcpFormTarget, busy, setNotice, runMutation, browser, webSearch,
}: McpTabModalsProps) {
  return (
    <>
      <McpFormModal
        target={mcpFormTarget}
        data={data}
        mcpTargets={mcpTargets}
        busy={busy}
        onClose={() => setMcpFormTarget(null)}
        runMutation={runMutation}
      />
      <BrowserMcpModals
        browserGuideOpen={browser.browserGuideOpen}
        setBrowserGuideOpen={browser.setBrowserGuideOpen}
        browserStatus={browser.browserStatus}
        setBrowserStatus={browser.setBrowserStatus}
        browserOpenResult={browser.browserOpenResult}
        setBrowserOpenResult={browser.setBrowserOpenResult}
        selectedBrowserId={browser.selectedBrowserId}
        setSelectedBrowserId={browser.setSelectedBrowserId}
        guideCopiedKey={browser.guideCopiedKey}
        copyGuideText={browser.copyGuideText}
        browserUninstallModal={browser.browserUninstallModal}
        setBrowserUninstallModal={browser.setBrowserUninstallModal}
        handleConfirmUninstallBrowser={browser.handleConfirmUninstallBrowser}
        setNotice={setNotice}
        busy={busy}
      />
      <WebSearchConfigModal
        open={webSearch.webSearchOpen}
        status={webSearch.webSearchStatus}
        config={webSearch.webSearchDraft}
        saving={webSearch.webSearchSaving}
        onSaveConfig={webSearch.handleSaveWebSearchConfig}
        onClose={() => webSearch.setWebSearchOpen(false)}
      />
    </>
  );
}

function computeMcpRouterSummary(
  data: LibraryViewData,
  mcpTargetGroups: ReturnType<typeof groupTwinTargets>,
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct",
) {
  const routerView = data.mcpRouter;
  const routerEnabled = Boolean(routerView?.enabled);
  const routerAgents = routerView?.agents ?? {};
  const nativeLazy = routerView?.nativeLazy ?? {};
  const serverTools = routerView?.serverTools ?? {};
  const activeServers = data.mcp.filter((m) => !m.disabled);
  const routedServers = activeServers.filter((m) => effectiveRouteMode(m) === "router");
  const directServers = activeServers.filter((m) => effectiveRouteMode(m) === "direct");
  const cachedRoutedTools = routedServers.reduce((sum, m) => sum + (serverTools[m.name]?.toolCount ?? 0), 0);
  const onDemandGroupCount = mcpTargetGroups.filter(
    (g) => (routerAgents[g.primary.id] ?? "ondemand") === "ondemand",
  ).length;
  return {
    routerEnabled,
    routerAgents,
    nativeLazy,
    serverTools,
    activeServers,
    routedServers,
    directServers,
    cachedRoutedTools,
    onDemandGroupCount,
  };
}

interface McpTabMainContentProps {
  data: LibraryViewData;
  busy: boolean;
  setBusy: (v: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  routerRefreshing: boolean;
  summary: ReturnType<typeof computeMcpRouterSummary>;
  mcpTargets: LibraryViewData["targets"];
  mcpTargetGroups: ReturnType<typeof groupTwinTargets>;
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct";
  browser: ReturnType<typeof useBrowserMcpState>;
  webSearch: ReturnType<typeof useWebSearchMcpState>;
  memory: ReturnType<typeof useMemoryMcpState>;
  art: ReturnType<typeof useArtifactsMcpState>;
  onOpenRouterSubpage: () => void;
  onCloseRouterSubpage: () => void;
  onRefreshCatalog: () => void;
  onOpenNewMCPForm: () => void;
  onOpenEditMCPForm: (server: LibraryMCPServer) => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
  onCleanupExternal: (name: string) => void;
  onRequestExternalConfirm: (action: "disable" | "delete", name: string) => void;
  applyView: (v: LibraryViewData) => void;
  runMutation: RunLibraryMutation;
}

function McpTabMainContent({
  data, busy, setBusy, setNotice, routerRefreshing, summary,
  mcpTargets, mcpTargetGroups, effectiveRouteMode,
  browser, webSearch, memory, art,
  onOpenRouterSubpage, onCloseRouterSubpage, onRefreshCatalog,
  onOpenNewMCPForm, onOpenEditMCPForm,
  onOpenMemory, onOpenWorks, onOpenCLITools,
  onCleanupExternal, onRequestExternalConfirm, applyView, runMutation,
}: McpTabMainContentProps) {
  const { L } = useI18n();
  return (
    <>
      <p className="lib-intro">
        {L(
          "添加一次，按各 Agent 原生格式安全写回（Claude JSON / Codex TOML / DSH YAML Patch 等），绝不覆盖自有配置。",
          "Add once — safely synced in each agent's native format (Claude JSON, Codex TOML, DSH YAML Patch, etc.) without overwriting your own entries.",
        )}
      </p>

      <McpRouterCard
        routerEnabled={summary.routerEnabled} routedServers={summary.routedServers}
        directServers={summary.directServers} cachedRoutedTools={summary.cachedRoutedTools}
        onDemandGroupCount={summary.onDemandGroupCount} mcpTargetGroups={mcpTargetGroups}
        routerAgents={summary.routerAgents} nativeLazy={summary.nativeLazy}
        busy={busy} onOpenSubpage={onOpenRouterSubpage}
        onCloseSubpage={onCloseRouterSubpage} runMutation={runMutation}
      />

      <McpObservationPanel observations={data.mcpObservations} />

      <McpLibraryServersSection
        data={data} routerEnabled={summary.routerEnabled} routerRefreshing={routerRefreshing}
        serverTools={summary.serverTools} mcpTargets={mcpTargets} busy={busy}
        effectiveRouteMode={effectiveRouteMode} browser={browser} webSearch={webSearch}
        memory={memory} art={art} onRefreshCatalog={onRefreshCatalog}
        onAddNew={() => onOpenNewMCPForm()} onEdit={onOpenEditMCPForm}
        onOpenMemory={onOpenMemory} onOpenWorks={onOpenWorks}
        onCleanupExternal={onCleanupExternal}
        onRequestExternalConfirm={onRequestExternalConfirm}
        runMutation={runMutation}
        setBusy={setBusy} setNotice={setNotice} applyView={applyView}
      />

      <DiscoveredMcpSection
        groups={data.discoveredMcpGroups ?? []}
        targets={data.targets}
        libraryDir={data.dir}
        busy={busy}
        setBusy={setBusy}
        setNotice={setNotice}
        applyView={applyView}
      />

      <BuiltinMcpSection
        data={data} busy={busy} setBusy={setBusy} setNotice={setNotice}
        applyView={applyView}
        browserStatus={browser.browserStatus} setBrowserStatus={browser.setBrowserStatus}
        browserOpen={browser.browserOpen} setBrowserOpen={browser.setBrowserOpen}
        idleMinDraft={browser.idleMinDraft} setIdleMinDraft={browser.setIdleMinDraft}
        maxTabsDraft={browser.maxTabsDraft} setMaxTabsDraft={browser.setMaxTabsDraft}
        setBrowserUninstallModal={browser.setBrowserUninstallModal}
        handleAddBuiltInBrowser={browser.handleAddBuiltInBrowser}
        handleOpenBrowserGuide={browser.handleOpenBrowserGuide}
        webSearchStatus={webSearch.webSearchStatus} webSearchDraft={webSearch.webSearchDraft}
        setWebSearchOpen={webSearch.setWebSearchOpen}
        handleEnableBuiltInWebSearch={webSearch.handleEnableBuiltInWebSearch}
        handleUninstallBuiltInWebSearch={webSearch.handleUninstallBuiltInWebSearch}
        memoryServer={memory.memoryServer} memoryDot={memory.memoryDot}
        memoryTags={memory.memoryTags} memoryHint={memory.memoryHint}
        toggleBuiltInMemory={memory.toggleBuiltInMemory}
        artifacts={art.artifacts} artifactDot={art.artifactDot}
        artifactStatus={art.artifactStatus} syncIssue={art.syncIssue}
        magpieActive={art.magpieActive} hasCLI={art.hasCLI} assigned={art.assigned}
        runMutation={runMutation} toggleArtifacts={art.toggleArtifacts}
        locateMagpie={art.locateMagpie} onOpenMemory={onOpenMemory}
        onOpenWorks={onOpenWorks} onOpenCLITools={onOpenCLITools}
      />
    </>
  );
}

export function McpTab({
  data, agents, busy, setBusy, setNotice, applyView, runMutation,
  onOpenMemorySettings, onOpenMemory, onOpenWorks, onOpenCLITools,
}: McpTabProps) {
  const { L } = useI18n();
  const [routerSubpage, setRouterSubpage] = useState(false);
  const [routerRefreshing, setRouterRefreshing] = useState(false);
  const [mcpFormTarget, setMcpFormTarget] = useState<McpFormTarget | null>(null);
  const [externalConfirm, setExternalConfirm] = useState<ExternalConfirmState | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(confirmDialogRef, { active: Boolean(externalConfirm) });

  const mcpTargets = useMemo(() => data.targets.filter((t) => t.canMcp), [data]);
  const mcpTargetGroups = useMemo(() => groupTwinTargets(mcpTargets), [mcpTargets]);

  const browser = useBrowserMcpState({ setBusy, setNotice, applyView });
  const webSearch = useWebSearchMcpState({ setBusy, setNotice, applyView });
  const memory = useMemoryMcpState({ data, agents, mcpTargets, busy, runMutation, onOpenMemorySettings });
  const art = useArtifactsMcpState(data, mcpTargets, runMutation);

  const effectiveRouteMode = useCallback((srv: LibraryMCPServer): "router" | "direct" => {
    if (srv.routeMode === "direct") return "direct";
    if (srv.routeMode === "router") return "router";
    return srv.name === "clowder-browser" ? "direct" : "router";
  }, []);

  const handleRefreshRouterCatalog = useCallback(async () => {
    setRouterRefreshing(true);
    setNotice(null);
    try {
      const res = await api.refreshLibraryMCPRouter();
      applyView(res.view);
      setNotice({ kind: "ok", text: L("已刷新聚合路由工具目录", "Refreshed MCP router tool catalog") });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRouterRefreshing(false);
    }
  }, [applyView, L, setNotice]);

  const notifyCleanup = useCallback((r: LibraryMCPCleanupResult, onRetry: () => void) => {
    const removed = r.removed?.length ?? 0;
    const failed = Object.keys(r.failed ?? {}).length;
    const bp = r.backupPaths?.[0];
    const bNote = bp ? L(` · 备份：${bp}`, ` · Backup: ${bp}`) : "";
    const copy = bp ? { label: L("复制备份路径", "Copy backup"), onClick: () => void navigator.clipboard?.writeText(bp) } : undefined;
    setNotice(failed > 0
      ? { kind: "err", text: L(`清理「${r.name}」${failed} 端失败，${removed} 端已处理（条目已保留）${bNote}`, `Cleanup "${r.name}": ${failed} failed, ${removed} done (entry kept)${bNote}`), action: { label: L("重试清理", "Retry cleanup"), onClick: onRetry } }
      : { kind: "ok", text: L(`已清理「${r.name}」（${removed} 端）${bNote} · 新会话生效`, `Cleaned "${r.name}" (${removed} agent(s))${bNote} · New sessions only`), action: copy });
  }, [L, setNotice]);

  const handleCleanupExternal = useCallback(async (name: string) => {
    const res = await runMutation(() => api.cleanupBuiltinMCPResidual(name));
    if (res && "result" in res && res.result) notifyCleanup(res.result as LibraryMCPCleanupResult, () => void handleCleanupExternal(name));
  }, [notifyCleanup, runMutation]);

  const executeExternalAction = useCallback(async (action: "disable" | "delete", name: string, cleanupExternal: boolean) => {
    setExternalConfirm(null);
    const keepMsg = action === "disable" ? L(`已停用「${name}」（保留外部）`, `Disabled "${name}" (kept external)`) : L(`已删除「${name}」（保留外部）`, `Deleted "${name}" (kept external)`);
    const res = await runMutation(() => action === "disable" ? api.toggleLibraryMCP(name, false, cleanupExternal) : api.deleteLibraryMCP(name, cleanupExternal), cleanupExternal ? undefined : keepMsg);
    if (res?.sync?.cleanup) notifyCleanup(res.sync.cleanup, () => void executeExternalAction(action, name, cleanupExternal));
  }, [L, notifyCleanup, runMutation]);

  const openNewMCPForm = () => setMcpFormTarget({ mode: "new" });
  const openEditMCPForm = (server: LibraryMCPServer) => setMcpFormTarget({ mode: "edit", server });
  const summary = computeMcpRouterSummary(data, mcpTargetGroups, effectiveRouteMode);

  return (
    <>
      {routerSubpage && summary.routerEnabled ? (
        <McpRouterSubpage
          data={data} mcpTargetGroups={mcpTargetGroups} activeServers={summary.activeServers}
          effectiveRouteMode={effectiveRouteMode} busy={busy}
          onBack={() => setRouterSubpage(false)} runMutation={runMutation}
        />
      ) : (
        <McpTabMainContent
          data={data} busy={busy} setBusy={setBusy} setNotice={setNotice}
          routerRefreshing={routerRefreshing} summary={summary}
          mcpTargets={mcpTargets} mcpTargetGroups={mcpTargetGroups}
          effectiveRouteMode={effectiveRouteMode}
          browser={browser} webSearch={webSearch} memory={memory} art={art}
          onOpenRouterSubpage={() => setRouterSubpage(true)}
          onCloseRouterSubpage={() => setRouterSubpage(false)}
          onRefreshCatalog={() => void handleRefreshRouterCatalog()}
          onOpenNewMCPForm={openNewMCPForm} onOpenEditMCPForm={openEditMCPForm}
          onOpenMemory={onOpenMemory} onOpenWorks={onOpenWorks}
          onOpenCLITools={onOpenCLITools}
          onCleanupExternal={(name) => void handleCleanupExternal(name)}
          onRequestExternalConfirm={(action, name) => setExternalConfirm({ action, name })}
          applyView={applyView} runMutation={runMutation}
        />
      )}

      <McpTabModals
        data={data} mcpTargets={mcpTargets} mcpFormTarget={mcpFormTarget}
        setMcpFormTarget={setMcpFormTarget} busy={busy} setNotice={setNotice}
        runMutation={runMutation} browser={browser} webSearch={webSearch}
      />

      {externalConfirm && (
        <div className="modal-backdrop" onClick={() => !busy && setExternalConfirm(null)} onKeyDown={(e) => { if (e.key === "Escape" && !busy) setExternalConfirm(null); }}>
          <div ref={confirmDialogRef} className="lib-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head lib-modal-head">
              <span className="modal-title">{externalConfirm.action === "disable" ? L(`停用「${externalConfirm.name}」`, `Disable "${externalConfirm.name}"`) : L(`移除「${externalConfirm.name}」`, `Remove "${externalConfirm.name}"`)}</span>
            </div>
            <div className="modal-body lib-modal-body">
              <p className="lib-sub" style={{ whiteSpace: "normal", overflow: "visible", textOverflow: "clip" }}>
                {L("检测到部分本机 Agent 仍有同名外部配置。是否先备份，再删除各端同名配置（即使配置内容不同也会一并删除）？读取或解析失败的文件会原样保留并报错，不会删除库内记录。", "Some local agents still have external entries with this name. Back up and delete all same-name entries (even if their config differs)? Files that fail to read or parse stay untouched with an error, and the library entry is kept.")}
              </p>
            </div>
            <div className="modal-foot lib-modal-foot is-split">
              <span />
              <div className="lib-modal-foot-acts">
                <button type="button" className="btn ghost btn-sm" onClick={() => setExternalConfirm(null)}>{L("取消", "Cancel")}</button>
                <button type="button" className="btn ghost btn-sm" onClick={() => void executeExternalAction(externalConfirm.action, externalConfirm.name, false)}>{externalConfirm.action === "disable" ? L("仅停用（保留外部）", "Disable only") : L("仅移除（保留外部）", "Remove only")}</button>
                <button type="button" className={externalConfirm.action === "delete" ? "btn danger-fill btn-sm" : "btn primary btn-sm"} onClick={() => void executeExternalAction(externalConfirm.action, externalConfirm.name, true)}>{L("备份并同时清理", "Back up & clean")}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
