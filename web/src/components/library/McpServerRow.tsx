import { ArrowUpRight, Brain, FolderOpen, Globe, Layers, Pencil, Search, Terminal, Trash2 } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { api, type BrowserStatus, type LibraryDiscoveredMCPGroup, type LibraryMcpObservation, type LibraryMCPServer, type LibraryTargetInfo, type LibraryViewData, type WebSearchStatus } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips } from "./LibraryAgentIcons";
import { type BrowserUninstallState } from "./BrowserMcpModals";
import { McpVariantDiffPanel } from "./DiscoveredMcpSection";
import { collectFailedMcpAgents } from "./mcpDedupHelpers";
import { defaultBrowserUninstallState, resolveBrowserConnState, type LibraryNotice, type RunLibraryMutation } from "./helpers";

interface McpServerTagsProps {
  srv: LibraryMCPServer;
  routerEnabled: boolean;
  routeMode: "router" | "direct";
  toolInfo?: { toolCount: number; status?: string; lastError?: string };
  isBuiltInMemory: boolean;
  isBuiltInBrowser: boolean;
  isBuiltInSearch: boolean;
  isArtifacts: boolean;
  hasLocalDiff?: boolean;
  memoryTags: ReactNode;
  browserStatus: BrowserStatus | null;
  webSearchStatus: WebSearchStatus | null;
  artifactStatus: string;
}

function McpServerTags({
  srv, routerEnabled, routeMode, toolInfo, isBuiltInMemory, isBuiltInBrowser,
  isBuiltInSearch, isArtifacts, hasLocalDiff, memoryTags, browserStatus, webSearchStatus, artifactStatus,
}: McpServerTagsProps) {
  const { L } = useI18n();
  return (
    <div className="lib-name-line">
      <span className="lib-name is-mono-name" title={srv.name}>{srv.name}</span>
      <span className="lib-tag">{srv.transport}</span>
      {routerEnabled && routeMode === "router" && toolInfo && toolInfo.toolCount > 0 && (
        <span className="lib-tag">{L(`${toolInfo.toolCount} 工具`, `${toolInfo.toolCount} tools`)}</span>
      )}
      {routerEnabled && routeMode === "router" && toolInfo?.status === "error" && (
        <span className="lib-tag is-warn" title={toolInfo.lastError || L("探测失败", "Probe failed")}>
          {L("目录探测失败", "Probe failed")}
        </span>
      )}
      {isBuiltInMemory && memoryTags}
      {isBuiltInBrowser && browserStatus && (() => {
        const { embeddedConnected, extensionConnected, extensionNames } = resolveBrowserConnState(browserStatus);
        const extText = extensionNames.join(" / ") || "Chrome / Edge";
        if (embeddedConnected && extensionConnected) {
          return (
            <>
              <span className="lib-tag is-green">{L("内置浏览器", "Built-in browser")}</span>
              <span className="lib-tag is-green">{L(`外置扩展 · ${extText}`, `Extension · ${extText}`)}</span>
            </>
          );
        }
        if (embeddedConnected) {
          return <span className="lib-tag is-green">{L("已连接 · 内置浏览器", "Connected · Built-in")}</span>;
        }
        if (extensionConnected) {
          return <span className="lib-tag is-green">{L(`已连接 ${extText}`, `Connected ${extText}`)}</span>;
        }
        return <span className="lib-tag is-warn">{L("等待扩展连接", "Waiting for extension")}</span>;
      })()}
      {isBuiltInSearch && webSearchStatus && (
        <span className={`lib-tag${webSearchStatus.ready ? " is-green" : " is-warn"}`}>
          {webSearchStatus.ready
            ? L(`免 Key · ${webSearchStatus.activeBackend}`, `Keyless · ${webSearchStatus.activeBackend}`)
            : L("无可用引擎", "No active engine")}
        </span>
      )}
      {isArtifacts && artifactStatus && <span className="lib-tag">{artifactStatus}</span>}
      {hasLocalDiff && (
        <span className="lib-tag is-warn">{L("其他端配置有差异", "Local config differs")}</span>
      )}
      {srv.local && !isArtifacts && !isBuiltInBrowser && !isBuiltInSearch && !isBuiltInMemory && (
        <span className="lib-tag">{L("仅本机", "Local only")}</span>
      )}
    </div>
  );
}

interface McpServerRowActionsProps {
  srv: LibraryMCPServer;
  isBuiltInBrowser: boolean;
  isBuiltInMemory: boolean;
  isBuiltInSearch: boolean;
  isArtifacts: boolean;
  manage?: () => void;
  routerEnabled: boolean;
  routeMode: "router" | "direct";
  busy: boolean;
  onEdit: (srv: LibraryMCPServer) => void;
  onDelete: () => void;
  onDisable?: () => void;
  onSetMemoryGuide: (where: "library" | undefined) => void;
  runMutation: RunLibraryMutation;
}

function McpServerRowActions({
  srv, isBuiltInBrowser, isBuiltInMemory, isBuiltInSearch, isArtifacts,
  manage, routerEnabled, routeMode, busy, onEdit, onDelete, onDisable, onSetMemoryGuide, runMutation,
}: McpServerRowActionsProps) {
  const { L } = useI18n();
  const deleteTitle = isBuiltInBrowser
    ? L("卸载 Clowder Browser", "Uninstall Clowder Browser")
    : isArtifacts
      ? L("卸载 Clowder Artifacts", "Uninstall Clowder Artifacts")
      : isBuiltInMemory
        ? L("卸载 Clowder Memory", "Uninstall Clowder Memory")
        : isBuiltInSearch
          ? L("卸载 Clowder Web Search", "Uninstall Clowder Web Search")
          : L("删除并从已分配 Agent 撤回", "Delete and remove from assigned agents");

  return (
    <div className="lib-row-end">
      <div className={isBuiltInMemory ? "lib-rowacts is-visible" : "lib-rowacts"}>
        {manage ? (
          <button type="button" className="btn btn-sm" onClick={manage}>{L("管理", "Manage")}</button>
        ) : (
          <button
            type="button"
            className="lib-icon-btn"
            title={L("编辑", "Edit")}
            aria-label={L(`编辑 ${srv.name}`, `Edit ${srv.name}`)}
            onClick={() => onEdit(srv)}
          >
            <Pencil size={13} />
          </button>
        )}
        <button
          type="button"
          className="lib-icon-btn is-danger"
          title={deleteTitle}
          aria-label={
            isArtifacts
              ? L("卸载 Clowder Artifacts", "Uninstall Clowder Artifacts")
              : isBuiltInMemory
                ? L("卸载 Clowder Memory", "Uninstall Clowder Memory")
                : L(`删除 ${srv.name}`, `Delete ${srv.name}`)
          }
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={13} />
        </button>
      </div>

      {routerEnabled && !srv.disabled && (
        <button
          type="button"
          disabled={busy}
          className={`lib-route-pill${routeMode === "router" ? " is-router" : " is-direct"}`}
          title={
            routeMode === "router"
              ? L("已收进聚合路由 · 点击改为直连暴露", "Routed via MCP Router · Click to switch to Direct")
              : L("直连写入各端配置 · 点击收进聚合路由", "Written directly to agents · Click to fold into Router")
          }
          onClick={() =>
            void runMutation(() =>
              api.setLibraryMCPRouteMode(srv.name, routeMode === "router" ? "direct" : "router"),
            )
          }
        >
          {routeMode === "router" ? <Layers size={12} /> : <ArrowUpRight size={12} />}
          <span>{routeMode === "router" ? L("进路由", "Routed") : L("直连", "Direct")}</span>
        </button>
      )}

      <button
        type="button"
        role="switch"
        aria-checked={!srv.disabled}
        aria-label={L(`开关 ${srv.name}`, `Toggle ${srv.name}`)}
        className={`toggle-switch lib-switch${!srv.disabled ? " is-on" : ""}`}
        disabled={busy}
        onClick={async () => {
          if (!srv.disabled && onDisable) {
            onDisable();
            return;
          }
          const res = await runMutation(() => api.toggleLibraryMCP(srv.name, Boolean(srv.disabled)));
          if (res && isBuiltInMemory) onSetMemoryGuide(srv.disabled ? "library" : undefined);
        }}
      />
    </div>
  );
}

interface McpServerRowProps {
  srv: LibraryMCPServer;
  artifacts: LibraryMCPServer | undefined;
  routerEnabled: boolean;
  routeMode: "router" | "direct";
  toolInfo?: { toolCount: number; status?: string; lastError?: string };
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  browserStatus: BrowserStatus | null;
  webSearchStatus: WebSearchStatus | null;
  memoryDot: ReactNode;
  memoryTags: ReactNode;
  memoryHint: (where: "library" | "builtin") => ReactNode;
  artifactDot: ReactNode;
  artifactStatus: string;
  onManageBrowser: () => void;
  onManageSearch: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onEdit: (srv: LibraryMCPServer) => void;
  onUninstallBrowser: (opts: BrowserUninstallState) => void;
  onToggleArtifacts: (enabled: boolean) => Promise<unknown>;
  onToggleBuiltInMemory: (enable: boolean) => Promise<void>;
  onUninstallWebSearch: () => Promise<void>;
  onSetMemoryGuide: (where: "library" | undefined) => void;
  runMutation: RunLibraryMutation;
  localDiff?: LibraryDiscoveredMCPGroup;
  observation?: LibraryMcpObservation;
  onCleanupExternal?: (name: string) => void;
  onRequestExternalConfirm?: (action: "disable" | "delete", name: string) => void;
  problems?: LibraryViewData["problems"];
  libraryDir: string;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
}

export function McpServerRow({
  srv, artifacts, routerEnabled, routeMode, toolInfo, mcpTargets, busy,
  browserStatus, webSearchStatus, memoryDot, memoryTags, memoryHint,
  artifactDot, artifactStatus, onManageBrowser, onManageSearch, onOpenMemory,
  onOpenWorks, onEdit, onUninstallBrowser, onToggleArtifacts,
  onToggleBuiltInMemory, onUninstallWebSearch, onSetMemoryGuide, runMutation,
  localDiff, observation, onCleanupExternal, onRequestExternalConfirm, problems, libraryDir, setBusy, setNotice, applyView,
}: McpServerRowProps) {
  const { L } = useI18n();
  const [diffOpen, setDiffOpen] = useState(false);
  const targetById = useMemo(() => new Map(mcpTargets.map((t) => [t.id, t])), [mcpTargets]);
  const failedAgents = useMemo(
    () =>
      collectFailedMcpAgents(
        problems,
        mcpTargets,
        srv.name,
        srv.allAgents ? undefined : srv.agents,
      ),
    [problems, mcpTargets, srv.name, srv.allAgents, srv.agents],
  );
  const backupRoot = `${libraryDir.replace(/[\\/]+$/, "")}/backups/`;
  const isRemote = srv.transport === "http" || srv.transport === "sse";
  const isBuiltInBrowser = srv.name === "clowder-browser";
  const isArtifacts = srv === artifacts;
  const isBuiltInMemory = srv.name === "clowder-memory";
  const isBuiltInSearch = srv.name === "clowder-web-search";
  const manage = isBuiltInBrowser
    ? onManageBrowser
    : isBuiltInSearch
      ? onManageSearch
      : isBuiltInMemory
        ? onOpenMemory
        : isArtifacts
          ? onOpenWorks
          : undefined;
  const note =
    srv.note ||
    (isBuiltInMemory && L("本机记忆可按需读写，自动摘要需单独设置。", "Local memory is available on demand. Set up auto summary separately."));
  const summary = isRemote ? srv.url : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");

  const browserConn = resolveBrowserConnState(browserStatus);
  const isBuiltIn = isBuiltInBrowser || isArtifacts || isBuiltInMemory || isBuiltInSearch;
  const unmanagedExt = !isBuiltIn && Boolean(observation?.states.includes("external_unmanaged"));
  const handleDelete = () => {
    if (isBuiltInBrowser) {
      onUninstallBrowser(defaultBrowserUninstallState(browserConn.extensionConnected));
      return;
    }
    if (isArtifacts) { void onToggleArtifacts(false); return; }
    if (isBuiltInMemory) { void onToggleBuiltInMemory(false); return; }
    if (isBuiltInSearch) { void onUninstallWebSearch(); return; }
    if (unmanagedExt && onRequestExternalConfirm) {
      onRequestExternalConfirm("delete", srv.name);
      return;
    }
    void runMutation(() => api.deleteLibraryMCP(srv.name), L(`已删除 MCP「${srv.name}」`, `Deleted MCP "${srv.name}"`));
  };

  return (
    <div
      id={srv.name === "magpie-artifacts" ? "lib-magpie-artifacts" : undefined}
      onClick={manage ? (e) => {
        if (!(e.target as Element).closest("button, a, input, label, .lib-row-foot")) manage();
      } : undefined}
      className={`lib-row is-stacked lib-mcp-row${isBuiltInMemory ? " lib-memory-server" : ""}${manage ? " is-clickable" : ""}${srv.disabled ? " is-off" : ""}`}
    >
      <div className="lib-row-main">
        <span className={`lib-glyph${isBuiltInBrowser || isBuiltInSearch || isBuiltInMemory || isArtifacts ? " lib-browser-glyph" : ""}`}>
          {isArtifacts ? <><FolderOpen size={14} />{artifactDot}</>
            : isBuiltInMemory ? <Brain size={14} />
              : isBuiltInSearch ? <Search size={14} />
                : isBuiltInBrowser || isRemote ? <Globe size={14} />
                  : <Terminal size={14} />}
          {isBuiltInMemory && memoryDot}
          {isBuiltInBrowser && <span className={`lib-browser-dot${browserStatus?.connected ? " is-on" : ""}`} />}
          {isBuiltInSearch && <span className={`lib-browser-dot${webSearchStatus?.ready ? " is-on" : ""}`} />}
        </span>
        <div className="lib-who">
          <McpServerTags
            srv={srv} routerEnabled={routerEnabled} routeMode={routeMode} toolInfo={toolInfo}
            isBuiltInMemory={isBuiltInMemory} isBuiltInBrowser={isBuiltInBrowser}
            isBuiltInSearch={isBuiltInSearch} isArtifacts={isArtifacts}
            hasLocalDiff={Boolean(localDiff)}
            memoryTags={memoryTags} browserStatus={browserStatus}
            webSearchStatus={webSearchStatus} artifactStatus={artifactStatus}
          />
          <div className="lib-sub is-mono" title={summary}>{summary}</div>
          {note && <div className="lib-sub" title={note}>{note}</div>}
        </div>
        <McpServerRowActions
          srv={srv} isBuiltInBrowser={isBuiltInBrowser} isBuiltInMemory={isBuiltInMemory}
          isBuiltInSearch={isBuiltInSearch} isArtifacts={isArtifacts} manage={manage}
          routerEnabled={routerEnabled} routeMode={routeMode} busy={busy}
          onEdit={onEdit} onDelete={handleDelete}
          onDisable={unmanagedExt && onRequestExternalConfirm ? () => onRequestExternalConfirm("disable", srv.name) : undefined}
          onSetMemoryGuide={onSetMemoryGuide}
          runMutation={runMutation}
        />
      </div>

      {isBuiltInMemory && memoryHint("library")}
      {srv.disabled ? (
        <div className="lib-row-foot">
          <span>{L("已停用", "Disabled")}</span>
          {onCleanupExternal && observation?.states.includes("external_present") && (
            <button type="button" className="btn ghost btn-sm" disabled={busy} onClick={() => onCleanupExternal(srv.name)}>
              {failedAgents.size > 0 ? L("重试清理", "Retry cleanup") : L("清理外部配置", "Clean external")}
            </button>
          )}
        </div>
      ) : (
        <div className="lib-row-foot">
          <AgentHandChips
            targets={mcpTargets}
            selected={srv.agents}
            allAgents={Boolean(srv.allAgents)}
            disabled={busy}
            failedAgents={failedAgents}
            onChange={(next, all) =>
              void runMutation(() => api.setLibraryMCPAgents(srv.name, next, all))
            }
          />
          {failedAgents.size > 0 && (
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy}
              onClick={() => void runMutation(() => api.syncLibrary())}
            >
              {L("重试同步", "Retry sync")}
            </button>
          )}
          {localDiff && (
            <button
              type="button"
              className="btn ghost btn-sm"
              onClick={() => setDiffOpen((v) => !v)}
            >
              <span>{diffOpen ? L("收起差异", "Hide diff") : L("查看差异", "View diff")}</span>
            </button>
          )}
        </div>
      )}
      {localDiff && diffOpen && (
        <McpVariantDiffPanel
          group={localDiff}
          targetById={targetById}
          backupRoot={backupRoot}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={applyView}
          onDone={() => setDiffOpen(false)}
        />
      )}
    </div>
  );
}
