import { ChevronDown, ChevronRight, Globe, Plus, Terminal } from "lucide-react";
import { useState } from "react";
import {
  api,
  type LibraryDiscoveredMCPGroup,
  type LibraryDiscoveredMCPVariant,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { Checkbox } from "../../ui/Checkbox";
import { AgentBrandIcon } from "./LibraryAgentIcons";
import { canTakeoverVariant, safeVariantAgents } from "./mcpDedupHelpers";
import type { LibraryNotice } from "./helpers";
import "./DiscoveredMcpSection.css";

function variantSummaryLine(v: LibraryDiscoveredMCPVariant): string {
  if (v.transport === "http" || v.transport === "sse") {
    return v.url || "";
  }
  return [v.command, ...(v.args ?? [])].filter(Boolean).join(" ");
}

function formatRedactedEntries(map?: Record<string, string>): string {
  if (!map) return "";
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, val]) => `${k}=${val}`)
    .join(", ");
}

export function DetectedAgentBadges({
  agentIds,
  targetById,
  failedAgents,
  labelSuffix,
}: {
  agentIds: string[];
  targetById: Map<string, LibraryTargetInfo>;
  failedAgents?: Set<string>;
  labelSuffix?: string;
}) {
  const { L } = useI18n();
  const safeIds = Array.isArray(agentIds) ? agentIds : [];
  if (safeIds.length === 0) return null;
  return (
    <div className="lib-agents is-hand">
      {safeIds.map((id) => {
        const t = targetById.get(id);
        const name = t?.name ?? id;
        const failed = failedAgents?.has(id);
        const title = failed
          ? L(`${name} · 写回失败`, `${name} · Write-back failed`)
          : L(
              `${name} · ${labelSuffix ?? "检测到已有配置"}`,
              `${name} · ${labelSuffix ?? "Existing config detected"}`,
            );
        return (
          <span
            key={id}
            className={`lib-ag lib-ag-static${failed ? " is-err" : " is-detected"}`}
            title={title}
            aria-label={title}
          >
            <AgentBrandIcon id={id} name={name} iconUrl={t?.iconUrl} size={14} />
          </span>
        );
      })}
    </div>
  );
}

export function setTakeoverNotice({
  name,
  failedCount,
  adoptedCount,
  backupPath,
  setNotice,
  onDone,
  L,
}: {
  name: string;
  failedCount: number;
  adoptedCount: number;
  backupPath?: string;
  setNotice: (n: LibraryNotice | null) => void;
  onDone?: () => void;
  L: (zh: string, en: string) => string;
}) {
  const backupNote = backupPath
    ? L(` · 已备份至 ${backupPath}`, ` · Backed up to ${backupPath}`)
    : "";
  if (failedCount > 0) {
    setNotice({
      kind: "err",
      text: L(
        `「${name}」部分端写回失败（${failedCount} 端），请检查权限后重试${backupNote}`,
        `"${name}" failed on ${failedCount} agent(s); check permissions and retry${backupNote}`,
      ),
    });
  } else {
    setNotice({
      kind: "ok",
      text: L(
        `已接管「${name}」（${adoptedCount} 端）${backupNote}`,
        `Adopted "${name}" (${adoptedCount} agent(s))${backupNote}`,
      ),
    });
    onDone?.();
  }
}

export function DiffPanelHeader({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="lib-diff-head">
      <span className="lib-diff-title">{title}</span>
      <span className="lib-diff-hint">{hint}</span>
    </div>
  );
}

export function DiffVariantRadioLabel({
  showRadio,
  radioName,
  checked,
  disabled,
  label,
  onChange,
}: {
  showRadio: boolean;
  radioName: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <label className="lib-diff-radio">
      {showRadio && (
        <input
          type="radio"
          name={radioName}
          checked={checked}
          disabled={disabled}
          onChange={onChange}
        />
      )}
      <span>{label}</span>
    </label>
  );
}

export function variantBadgeLabel(
  isRef: boolean,
  isReadOnly: boolean,
  idx: number,
  refLabel: string,
  L: (zh: string, en: string) => string,
): string {
  return isRef ? refLabel : L(`版本 ${idx + (isReadOnly ? 0 : 1)}`, `Variant ${idx + (isReadOnly ? 0 : 1)}`);
}

export function useDiffTakeoverSelection<T extends { id: string }>(
  groupAgents: string[] | undefined,
  selectableVariants: T[],
) {
  const [selectedVariantId, setSelectedVariantId] = useState<string>(
    () => selectableVariants[0]?.id ?? "",
  );
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() => [...(groupAgents ?? [])]);
  const activeVariant =
    selectableVariants.find((v) => v.id === selectedVariantId) ?? selectableVariants[0];
  const validTargets = selectedAgents.filter((id) => (groupAgents ?? []).includes(id));
  const toggleAgent = (id: string) => {
    setSelectedAgents((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };
  return { setSelectedVariantId, selectedAgents, activeVariant, validTargets, toggleAgent };
}

export function DiffTargetFooter({
  agents,
  validTargets,
  targetById,
  backupRoot,
  canSubmit,
  backupLabel,
  onToggleAgent,
  onSubmit,
}: {
  agents: string[];
  validTargets: string[];
  targetById: Map<string, LibraryTargetInfo>;
  backupRoot: string;
  canSubmit: boolean;
  backupLabel: string;
  onToggleAgent: (id: string) => void;
  onSubmit: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="lib-diff-targets">
        <div className="lib-diff-title">
          {L("要接管并同步的 Agent（未勾选端保持原样）", "Agents to adopt & sync (unchecked stay untouched)")}
        </div>
        <div className="lib-diff-checks">
          {agents.map((id) => {
            const t = targetById.get(id);
            const name = t?.name ?? id;
            const checked = validTargets.includes(id);
            return (
              <label key={id} className={`lib-diff-pill${checked ? " is-checked" : ""}`}>
                <Checkbox
                  size="sm"
                  checked={checked}
                  onChange={() => onToggleAgent(id)}
                />
                <AgentBrandIcon id={id} name={name} iconUrl={t?.iconUrl} size={14} />
                <span>{name}</span>
              </label>
            );
          })}
        </div>
      </div>

      <div className="lib-diff-footer">
        <span className="lib-diff-backup">
          {backupLabel}
          <code>{backupRoot}</code>
        </span>
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={!canSubmit}
          onClick={onSubmit}
        >
          <Plus size={12} />
          <span>{L(`以所选版本接管（${validTargets.length} 端）`, `Adopt selected (${validTargets.length})`)}</span>
        </button>
      </div>
    </>
  );
}

interface McpVariantDiffPanelProps {
  group: LibraryDiscoveredMCPGroup;
  targetById: Map<string, LibraryTargetInfo>;
  backupRoot: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  onDone?: () => void;
}

export function McpVariantDiffPanel({
  group,
  targetById,
  backupRoot,
  busy,
  setBusy,
  setNotice,
  applyView,
  onDone,
}: McpVariantDiffPanelProps) {
  const { L } = useI18n();
  const isReadOnly = Boolean(group.inLibrary);
  const selectableVariants = isReadOnly
    ? []
    : group.variants.filter((v) => !v.parseIncomplete && !v.sameAsLibrary);
  const { setSelectedVariantId, selectedAgents, activeVariant, validTargets, toggleAgent } =
    useDiffTakeoverSelection(group.agents, selectableVariants);
  const sourceAgentId = safeVariantAgents(activeVariant)[0] ?? "";
  const canSubmit = canTakeoverVariant(group, activeVariant, selectedAgents, busy) && Boolean(sourceAgentId);

  const handleTakeover = async () => {
    if (!canSubmit || !activeVariant || !sourceAgentId) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.takeoverDiscoveredMCP(group.name, sourceAgentId, validTargets, activeVariant.id);
      applyView(res.view);
      setTakeoverNotice({
        name: group.name,
        failedCount: Object.keys(res.result.failed ?? {}).length,
        adoptedCount: (res.result.agents ?? validTargets).length,
        backupPath: res.result.backupPaths?.[0],
        setNotice,
        onDone,
        L,
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lib-detail">
      <DiffPanelHeader
        title={
          isReadOnly
            ? L("已入库配置与本地其他端差异（只读）", "Differences between library and local agents (read-only)")
            : L("选择基准配置并接管范围", "Select baseline config and target agents")
        }
        hint={
          isReadOnly
            ? L("凭据已脱敏；如需统一覆盖请在上方库内行编辑或调整分配端", "Credentials redacted; edit or reassign the library entry above to unify")
            : L("凭据已脱敏；服务端直读原文件入库", "Credentials redacted; server reads original file directly")
        }
      />

      <div className="lib-diff-variants">
        {group.variants.map((v, idx) => {
          const isRef = Boolean(v.sameAsLibrary);
          const isDisabled = isReadOnly || isRef || Boolean(v.parseIncomplete);
          const isSelected = !isDisabled && activeVariant?.id === v.id;
          const envText = formatRedactedEntries(v.envSummary);
          const hdrText = formatRedactedEntries(v.headerSummary);
          const summary = variantSummaryLine(v);
          const vAgents = safeVariantAgents(v);
          return (
            <div key={v.id} className={`lib-diff-card${isSelected ? " is-selected" : ""}`}>
              <div className="lib-diff-card-top">
                <DiffVariantRadioLabel showRadio={!isReadOnly && !isRef} radioName={`mcp-baseline-${group.name}`} checked={isSelected} disabled={isDisabled} label={variantBadgeLabel(isRef, isReadOnly, idx, L("库内当前配置", "Current library config"), L)} onChange={() => setSelectedVariantId(v.id)} />
                {v.parseIncomplete && (
                  <span className="lib-tag is-warn">{L("解析不完整 · 不可自动覆盖", "Incomplete parse · manual review")}</span>
                )}
                {vAgents.length > 0 && (
                  <DetectedAgentBadges agentIds={vAgents} targetById={targetById} />
                )}
              </div>
              <div className="lib-diff-kv">
                <div><code>{v.transport}</code> {summary && <code>{summary}</code>}</div>
                {envText && <div>{L("环境变量：", "Env: ")}<code>{envText}</code></div>}
                {hdrText && <div>{L("请求头：", "Headers: ")}<code>{hdrText}</code></div>}
              </div>
            </div>
          );
        })}
      </div>

      {!isReadOnly && selectableVariants.length > 0 && (
        <DiffTargetFooter agents={group.agents ?? []} validTargets={validTargets} targetById={targetById} backupRoot={backupRoot} canSubmit={canSubmit} backupLabel={L("写回前自动备份至 ", "Backed up before write to ")} onToggleAgent={toggleAgent} onSubmit={() => void handleTakeover()} />
      )}
    </div>
  );
}

interface DiscoveredMcpSectionProps {
  groups: LibraryDiscoveredMCPGroup[];
  targets: LibraryTargetInfo[];
  libraryDir: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
}

export function DiscoveredMcpSection({
  groups,
  targets,
  libraryDir,
  busy,
  setBusy,
  setNotice,
  applyView,
}: DiscoveredMcpSectionProps) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const externalGroups = groups.filter((g) => !g.inLibrary);
  if (externalGroups.length === 0) return null;

  const targetById = new Map(targets.map((t) => [t.id, t]));
  const backupRoot = `${libraryDir.replace(/[\\/]+$/, "")}/backups/`;

  const toggleExpand = (name: string) =>
    setExpanded((prev) => ({ ...prev, [name]: !prev[name] }));

  const handleQuickImport = async (g: LibraryDiscoveredMCPGroup) => {
    const first = g.variants[0];
    const sourceAgentId = safeVariantAgents(first)[0];
    if (!first || !sourceAgentId || g.parseIncomplete || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.takeoverDiscoveredMCP(g.name, sourceAgentId, g.agents);
      applyView(res.view);
      const failedCount = Object.keys(res.result.failed ?? {}).length;
      const backupNote = res.result.backupPaths?.length
        ? L(` · 已备份至 ${res.result.backupPaths[0]}`, ` · Backed up to ${res.result.backupPaths[0]}`)
        : "";
      if (failedCount > 0) {
        setNotice({
          kind: "err",
          text: L(
            `「${g.name}」部分端写回失败（${failedCount} 端）${backupNote}`,
            `"${g.name}" failed on ${failedCount} agent(s)${backupNote}`,
          ),
        });
      } else {
        setNotice({
          kind: "ok",
          text: L(
            `已收入库中「${g.name}」（${(res.result.agents ?? g.agents).length} 端）${backupNote}`,
            `Added "${g.name}" (${(res.result.agents ?? g.agents).length} agent(s))${backupNote}`,
          ),
        });
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("在本机 Agent 中发现", "Discovered in Local Agents")}</span>
        <span className="lib-group-count">{externalGroups.length}</span>
        <span className="lib-group-right">{L("未入库 · 猫咖绝不主动修改", "Not in library · untouched by Clowder")}</span>
      </div>
      <div className="lib-card">
        {externalGroups.map((g) => {
          const isDiff = Boolean(g.hasDiff || g.parseIncomplete);
          const isOpen = Boolean(expanded[g.name]);
          const first = g.variants[0];
          const isRemote = g.transport === "http" || g.transport === "sse";
          const summary = first ? variantSummaryLine(first) : "";
          return (
            <div key={g.name} className="lib-group-item">
              <div className={`lib-row is-stacked lib-mcp-row${isOpen ? " is-open" : ""}`}>
                <div className="lib-row-main">
                  <span className="lib-glyph">
                    {isRemote ? <Globe size={14} /> : <Terminal size={14} />}
                  </span>
                  <div className="lib-who">
                    <div className="lib-name-line">
                      <span className="lib-name is-mono-name" title={g.name}>{g.name}</span>
                      <span className="lib-tag">{g.transport}</span>
                      {g.parseIncomplete ? (
                        <span className="lib-tag is-warn">{L("配置待核对", "Needs review")}</span>
                      ) : g.hasDiff ? (
                        <span className="lib-tag is-warn">
                          {L(`配置有差异（${g.variants.length} 个版本）`, `Diff (${g.variants.length} variants)`)}
                        </span>
                      ) : (
                        <span className="lib-tag is-blue">
                          {L(`检测到 ${g.agents.length} 端配置`, `Detected in ${g.agents.length}`)}
                        </span>
                      )}
                    </div>
                    {!isDiff && summary && (
                      <div className="lib-sub is-mono" title={summary}>{summary}</div>
                    )}
                    {isDiff && (
                      <div className="lib-sub">
                        {g.parseIncomplete
                          ? L("部分配置无法完整解析，请展开核对后再决定是否接管。", "Some fields could not be fully parsed; expand to inspect.")
                          : L("不同 Agent 的本地配置不一致，请展开选择基准与接管范围。", "Local configs differ across agents; expand to pick baseline.")}
                      </div>
                    )}
                  </div>
                  <div className="lib-row-end">
                    {isDiff ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => toggleExpand(g.name)}
                      >
                        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <span>{isOpen ? L("收起", "Collapse") : L("展开对比", "Compare")}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void handleQuickImport(g)}
                      >
                        <Plus size={12} />
                        <span>{L("收入库中", "Add to library")}</span>
                      </button>
                    )}
                  </div>
                </div>
                <div className="lib-row-foot">
                  <DetectedAgentBadges agentIds={g.agents} targetById={targetById} />
                </div>
              </div>
              {isDiff && isOpen && (
                <McpVariantDiffPanel
                  group={g}
                  targetById={targetById}
                  backupRoot={backupRoot}
                  busy={busy}
                  setBusy={setBusy}
                  setNotice={setNotice}
                  applyView={applyView}
                  onDone={() => setExpanded((prev) => ({ ...prev, [g.name]: false }))}
                />
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}
