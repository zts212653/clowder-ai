import { ChevronLeft } from "lucide-react";
import { api, type LibraryMCPServer, type LibraryViewData } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentBrandIcon, type TargetGroup } from "./LibraryAgentIcons";
import type { RunLibraryMutation } from "./helpers";

interface McpRouterSubpageProps {
  data: LibraryViewData;
  mcpTargetGroups: TargetGroup[];
  activeServers: LibraryMCPServer[];
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct";
  busy: boolean;
  onBack: () => void;
  runMutation: RunLibraryMutation;
}

interface McpRouterAgentRowProps {
  group: TargetGroup;
  routerAgents: Record<string, string>;
  nativeLazy: Record<string, boolean>;
  serverTools: Record<string, { toolCount?: number }>;
  activeServers: LibraryMCPServer[];
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct";
  busy: boolean;
  runMutation: RunLibraryMutation;
}

function McpRouterAgentRow({
  group: g,
  routerAgents,
  nativeLazy,
  serverTools,
  activeServers,
  effectiveRouteMode,
  busy,
  runMutation,
}: McpRouterAgentRowProps) {
  const { L } = useI18n();
  const id = g.primary.id;
  const mode = (routerAgents[id] as "ondemand" | "passthrough" | "direct" | undefined) ??
    (nativeLazy[id] ? "passthrough" : "ondemand");
  const isLazy = Boolean(nativeLazy[id]);
  const assigned = activeServers.filter(
    (s) => s.allAgents || g.ids.some((gid) => s.agents.includes(gid)),
  );
  const routedForAgent = mode === "direct" ? [] : assigned.filter((s) => effectiveRouteMode(s) === "router");
  const directForAgent = mode === "direct" ? assigned : assigned.filter((s) => effectiveRouteMode(s) === "direct");
  const configEntries = directForAgent.length + (routedForAgent.length > 0 ? 1 : 0);
  const knownTools = routedForAgent.reduce((sum, s) => sum + (serverTools[s.name]?.toolCount ?? 0), 0);

  return (
    <div className="lib-row">
      <span className="lib-glyph" style={{ background: "transparent" }}>
        <AgentBrandIcon id={id} name={g.primary.name} iconUrl={g.primary.iconUrl} size={18} />
      </span>
      <div className="lib-who">
        <div className="lib-name-line">
          <span className="lib-name">{g.label}</span>
          <span className="lib-tag">
            {isLazy
              ? L("原生懒加载", "Native lazy-load")
              : L("全量注入工具定义", "Full schema injection")}
          </span>
        </div>
        <div className="lib-sub">
          {mode === "direct"
            ? L(`写入 ${configEntries} 条直连配置`, `Writes ${configEntries} direct entry(s)`)
            : L(
                `写入 ${configEntries} 条配置 · 聚合 ${routedForAgent.length} 服务${knownTools > 0 ? `（${knownTools} 工具）` : ""}${directForAgent.length > 0 ? ` · 直连 ${directForAgent.length} 服务` : ""}`,
                `Writes ${configEntries} entry(s) · ${routedForAgent.length} routed${knownTools > 0 ? ` (${knownTools} tools)` : ""}${directForAgent.length > 0 ? ` · ${directForAgent.length} direct` : ""}`,
              )}
        </div>
      </div>
      <div className="lib-row-end">
        <div className="seg seg-sm" role="radiogroup" aria-label={L(`${g.label} 路由策略`, `${g.label} routing mode`)}>
          {(
            [
              { id: "ondemand", label: L("按需搜索", "On-demand") },
              { id: "passthrough", label: L("聚合透传", "Passthrough") },
              { id: "direct", label: L("全部直连", "Direct") },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              disabled={busy}
              className={`seg-btn${mode === opt.id ? " is-active" : ""}`}
              onClick={() => void runMutation(() => api.setLibraryMCPRouterAgentMode(id, opt.id))}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function McpRouterSubpage({
  data,
  mcpTargetGroups,
  activeServers,
  effectiveRouteMode,
  busy,
  onBack,
  runMutation,
}: McpRouterSubpageProps) {
  const { L } = useI18n();
  const routerView = data.mcpRouter;
  const routerAgents = routerView?.agents ?? {};
  const nativeLazy = routerView?.nativeLazy ?? {};
  const serverTools = routerView?.serverTools ?? {};

  return (
    <>
      <div className="lib-subpage-head">
        <button type="button" className="lib-subpage-back" onClick={onBack}>
          <ChevronLeft size={14} />
          <span>MCP</span>
        </button>
        <span className="lib-subpage-crumb">/</span>
        <span className="lib-subpage-title">{L("按端路由策略", "Per-Agent Routing")}</span>
        <span className="lib-group-right">
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={busy}
            onClick={() =>
              void runMutation(
                () => api.resetLibraryMCPRouterAgents(),
                L("已恢复推荐默认策略", "Reset agent routing to defaults"),
              )
            }
          >
            {L("恢复推荐默认", "Reset defaults")}
          </button>
        </span>
      </div>

      <p className="lib-intro" style={{ marginTop: 0 }}>
        {L(
          "决定每个本机 CLI 如何接收库内 MCP：无原生懒加载的端推荐「按需搜索」，只暴露 find_tools + call_tool；自带懒加载的端可选「聚合透传」或「全部直连」。",
          "Choose how each local CLI receives library MCPs: CLIs without native lazy loading work best with On-Demand (find_tools + call_tool); lazy-loading CLIs can use Passthrough or Direct.",
        )}
      </p>

      <div className="lib-card">
        {mcpTargetGroups.length === 0 ? (
          <div className="lib-empty">
            <b>{L("未检测到支持 MCP 的本机 CLI", "No MCP-capable local CLIs detected")}</b>
          </div>
        ) : (
          mcpTargetGroups.map((g) => (
            <McpRouterAgentRow
              key={g.key}
              group={g}
              routerAgents={routerAgents}
              nativeLazy={nativeLazy}
              serverTools={serverTools}
              activeServers={activeServers}
              effectiveRouteMode={effectiveRouteMode}
              busy={busy}
              runMutation={runMutation}
            />
          ))
        )}
      </div>
    </>
  );
}
