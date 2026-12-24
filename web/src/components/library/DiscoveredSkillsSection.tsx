import { ChevronDown, ChevronRight, FileText, Plus, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  type LibraryDiscoveredSkillGroup,
  type LibraryDiscoveredSkillPreview,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  DetectedAgentBadges,
  DiffPanelHeader,
  DiffTargetFooter,
  DiffVariantRadioLabel,
  setTakeoverNotice,
  useDiffTakeoverSelection,
  variantBadgeLabel,
} from "./DiscoveredMcpSection";
import {
  canTakeoverSkillVariant,
  collectFailedSkillAgents,
  formatSkillSize,
  safeSkillVariantAgents,
} from "./skillsDedupHelpers";
import type { LibraryNotice } from "./helpers";
import "./DiscoveredMcpSection.css";
import "./DiscoveredSkillsSection.css";

function SkillPreviewBox({ preview }: { preview: LibraryDiscoveredSkillPreview }) {
  const { L } = useI18n();
  return (
    <div className="lib-skill-preview-box">
      {preview.files.length > 0 && (
        <div className="lib-skill-preview-files">
          <span>{L("文件清单：", "Files:")}</span>
          {preview.files.slice(0, 12).map((f) => (
            <code key={f}>{f}</code>
          ))}
          {preview.files.length > 12 && <span>+{preview.files.length - 12}</span>}
        </div>
      )}
      {preview.hasSkillMd ? (
        <>
          <pre className="lib-pre lib-skill-preview-pre">{preview.content}</pre>
          {preview.truncated && (
            <span className="lib-diff-hint">
              {L("内容超过预览上限，已截断展示。", "Content exceeds preview limit and was truncated.")}
            </span>
          )}
        </>
      ) : (
        <span className="lib-diff-hint">
          {L("该目录没有 SKILL.md 文件。", "This directory has no SKILL.md file.")}
        </span>
      )}
    </div>
  );
}

interface SkillVariantDiffPanelProps {
  group: LibraryDiscoveredSkillGroup;
  targetById: Map<string, LibraryTargetInfo>;
  backupRoot: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  onTakeoverPartialFailure?: (name: string, failedAgents: string[]) => void;
  onDone?: () => void;
}

export function SkillVariantDiffPanel({
  group,
  targetById,
  backupRoot,
  busy,
  setBusy,
  setNotice,
  applyView,
  onTakeoverPartialFailure,
  onDone,
}: SkillVariantDiffPanelProps) {
  const { L } = useI18n();
  const isReadOnly = Boolean(group.inLibrary);
  const selectableVariants = isReadOnly
    ? []
    : group.variants.filter((v) => !v.compareIncomplete && !v.sameAsLibrary);
  const { setSelectedVariantId, selectedAgents, activeVariant, validTargets, toggleAgent } =
    useDiffTakeoverSelection(group.agents, selectableVariants);
  const [previewMap, setPreviewMap] = useState<Record<string, LibraryDiscoveredSkillPreview | "loading">>({});
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  const handleTakeoverRef = useRef<() => Promise<void>>(async () => {});
  const ownsRetryNoticeRef = useRef(false);

  const sourceAgent = safeSkillVariantAgents(activeVariant)[0] ?? "";
  const canSubmit = canTakeoverSkillVariant(group, activeVariant, selectedAgents, busy) && Boolean(sourceAgent);
  const selectionKey = `${activeVariant?.id ?? ""}|${sourceAgent}|${validTargets.join(",")}`;

  // Keep the top banner retry button synced with the latest variant/target selection.
  useEffect(() => {
    if (!failedMessage) {
      ownsRetryNoticeRef.current = false;
      return;
    }
    ownsRetryNoticeRef.current = true;
    setNotice({
      kind: "err",
      text: failedMessage,
      action: {
        label: L("重试接管", "Retry"),
        disabled: !canSubmit,
        onClick: () => void handleTakeoverRef.current(),
      },
    });
  }, [canSubmit, failedMessage, selectionKey]);

  // Clear the owned retry banner when the diff panel collapses or unmounts.
  useEffect(() => {
    return () => {
      if (ownsRetryNoticeRef.current) {
        ownsRetryNoticeRef.current = false;
        setNotice(null);
      }
    };
  }, []);

  const handlePreview = async (variantId: string, agent: string) => {
    if (!agent) return;
    if (previewMap[variantId] && previewMap[variantId] !== "loading") {
      setPreviewMap((prev) => {
        const next = { ...prev };
        delete next[variantId];
        return next;
      });
      return;
    }
    setPreviewMap((prev) => ({ ...prev, [variantId]: "loading" }));
    try {
      const data = await api.previewDiscoveredSkill(group.name, agent, variantId);
      setPreviewMap((prev) => ({ ...prev, [variantId]: data }));
    } catch (e) {
      setPreviewMap((prev) => {
        const next = { ...prev };
        delete next[variantId];
        return next;
      });
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  };

  const handleTakeover = async () => {
    if (!canSubmit || !activeVariant || !sourceAgent) return;
    setBusy(true);
    setNotice(null);
    setFailedMessage(null);
    try {
      const res = await api.takeoverDiscoveredSkill(group.name, sourceAgent, activeVariant.id, validTargets);
      applyView(res.view);
      const failedAgents = Object.keys(res.result.failed ?? {});
      if (failedAgents.length > 0) {
        onTakeoverPartialFailure?.(group.name, failedAgents);
      }
      setTakeoverNotice({
        name: group.name,
        failedCount: failedAgents.length,
        adoptedCount: (res.result.agents ?? validTargets).length,
        backupPath: res.result.backupDir,
        setNotice,
        onDone,
        L,
      });
    } catch (e) {
      setFailedMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  handleTakeoverRef.current = handleTakeover;

  return (
    <div className="lib-detail">
      <DiffPanelHeader
        title={
          isReadOnly
            ? L("库内技能与本地其他端差异（只读）", "Differences between library skill and local agents (read-only)")
            : L("选择基准版本并勾选接管范围", "Select baseline variant and target agents")
        }
        hint={
          isReadOnly
            ? L("如需统一覆盖，请先调整库内版本或通过冲突处理入口操作", "Adjust library version or resolve conflicts above to unify")
            : L("接管前自动完整备份勾选端原目录", "Selected agent directories are backed up before replacing")
        }
      />

      <div className="lib-diff-variants">
        {group.variants.map((v, idx) => {
          const isRef = Boolean(v.sameAsLibrary);
          const isDisabled = isReadOnly || isRef || Boolean(v.compareIncomplete);
          const isSelected = !isDisabled && activeVariant?.id === v.id;
          const vAgents = safeSkillVariantAgents(v);
          const preview = previewMap[v.id];
          return (
            <div key={v.id} className={`lib-diff-card${isSelected ? " is-selected" : ""}`}>
              <div className="lib-diff-card-top">
                <DiffVariantRadioLabel showRadio={!isReadOnly && !isRef} radioName={`skill-baseline-${group.name}`} checked={isSelected} disabled={isDisabled} label={variantBadgeLabel(isRef, isReadOnly, idx, L("库内当前版本", "Current library version"), L)} onChange={() => setSelectedVariantId(v.id)} />
                <span className="lib-skill-meta">
                  {v.fileCount} {L("个文件", "files")} · {formatSkillSize(v.totalBytes)}
                </span>
                {v.compareIncomplete && (
                  <span className="lib-tag is-warn">{L("超出比对上限 · 待核对", "Exceeds limit · review")}</span>
                )}
                {vAgents.length > 0 && (
                  <DetectedAgentBadges agentIds={vAgents} targetById={targetById} />
                )}
                {!isRef && vAgents.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={preview === "loading"}
                    onClick={() => void handlePreview(v.id, vAgents[0])}
                  >
                    <FileText size={12} />
                    <span>
                      {preview === "loading"
                        ? L("读取中…", "Loading…")
                        : preview
                          ? L("收起预览", "Hide preview")
                          : L("预览 SKILL.md", "Preview SKILL.md")}
                    </span>
                  </button>
                )}
              </div>
              {v.description && <div className="lib-sub is-clamp2">{v.description}</div>}
              {preview && preview !== "loading" && <SkillPreviewBox preview={preview} />}
            </div>
          );
        })}
      </div>

      {!isReadOnly && selectableVariants.length > 0 && (
        <DiffTargetFooter agents={group.agents ?? []} validTargets={validTargets} targetById={targetById} backupRoot={backupRoot} canSubmit={canSubmit} backupLabel={L("接管前自动备份至 ", "Backed up before replace to ")} onToggleAgent={toggleAgent} onSubmit={() => void handleTakeover()} />
      )}
    </div>
  );
}

interface DiscoveredSkillsSectionProps {
  groups: LibraryDiscoveredSkillGroup[];
  data: LibraryViewData;
  backupRoot: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  onTakeoverPartialFailure?: (name: string, failedAgents: string[]) => void;
}

export function DiscoveredSkillsSection({
  groups,
  data,
  backupRoot,
  busy,
  setBusy,
  setNotice,
  applyView,
  onTakeoverPartialFailure,
}: DiscoveredSkillsSectionProps) {
  const { L } = useI18n();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  if (groups.length === 0) return null;

  const targetById = new Map(data.targets.map((t) => [t.id, t]));
  const toggleOpen = (name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const quickAdopt = async (g: LibraryDiscoveredSkillGroup) => {
    const v = g.variants[0];
    const srcAgent = safeSkillVariantAgents(v)[0];
    if (!v || !srcAgent || !canTakeoverSkillVariant(g, v, g.agents, busy)) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.takeoverDiscoveredSkill(g.name, srcAgent, v.id, g.agents);
      applyView(res.view);
      const failedAgents = Object.keys(res.result.failed ?? {});
      if (failedAgents.length > 0) {
        onTakeoverPartialFailure?.(g.name, failedAgents);
      }
      setTakeoverNotice({
        name: g.name,
        failedCount: failedAgents.length,
        adoptedCount: (res.result.agents ?? g.agents).length,
        backupPath: res.result.backupDir,
        setNotice,
        L,
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lib-group">
      <div className="lib-group-head">
        <span>{L("本地外部发现（未入库）", "Discovered locally (not in library)")}</span>
        <span className="lib-group-count">{groups.length}</span>
      </div>
      <div className="lib-card">
        {groups.map((g) => {
          const isOpen = expanded.has(g.name);
          const needsDiff = Boolean(g.hasDiff || g.compareIncomplete);
          const failedAgents = collectFailedSkillAgents(data.problems, data.targets, g.name, g.agents);
          const firstDesc = g.variants[0]?.description;
          return (
            <div key={g.name} className="lib-group-item lib-skill-group-item">
              <div className={`lib-row is-stacked${isOpen ? " is-open" : ""}`}>
                <div className="lib-row-main">
                  <span className="lib-glyph">
                    <Sparkles size={13} />
                  </span>
                  <div className="lib-who">
                    <div className="lib-name-line">
                      <span className="lib-name">{g.name}</span>
                      {g.compareIncomplete ? (
                        <span className="lib-tag is-warn">{L("待核对", "Needs review")}</span>
                      ) : g.hasDiff ? (
                        <span className="lib-tag is-warn">
                          {L(`${g.variants.length} 个版本有差异`, `${g.variants.length} variants differ`)}
                        </span>
                      ) : (
                        <span className="lib-tag is-blue">{L("内容一致", "Identical")}</span>
                      )}
                    </div>
                    {firstDesc && <div className="lib-sub is-clamp2">{firstDesc}</div>}
                  </div>
                  <div className="lib-browser-acts">
                    {needsDiff ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => toggleOpen(g.name)}
                      >
                        <span>{isOpen ? L("收起", "Collapse") : L("查看差异", "Compare")}</span>
                        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => toggleOpen(g.name)}
                        >
                          <span>{isOpen ? L("收起", "Hide") : L("预览", "Preview")}</span>
                        </button>
                        <button
                          type="button"
                          className="btn primary btn-sm"
                          disabled={busy || !canTakeoverSkillVariant(g, g.variants[0], g.agents, busy)}
                          onClick={() => void quickAdopt(g)}
                        >
                          <Plus size={12} />
                          <span>{L("收入库中", "Add to library")}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="lib-row-foot">
                  <DetectedAgentBadges
                    agentIds={g.agents}
                    targetById={targetById}
                    failedAgents={failedAgents}
                  />
                </div>
              </div>
              {isOpen && (
                <SkillVariantDiffPanel
                  group={g}
                  targetById={targetById}
                  backupRoot={backupRoot}
                  busy={busy}
                  setBusy={setBusy}
                  setNotice={setNotice}
                  applyView={applyView}
                  onTakeoverPartialFailure={onTakeoverPartialFailure}
                  onDone={() => toggleOpen(g.name)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
