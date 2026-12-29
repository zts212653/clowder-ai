import {
  ChevronDown,
  ChevronRight,
  FileText,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useContext, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  api,
  type LibraryDiscoveredSkillGroup,
  type LibrarySkill,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips, LibrarySyncTarget, SyncFeedback } from "./LibraryAgentIcons";
import { SearchField } from "../../ui/SearchField";
import { SelectField } from "../../ui/SelectField";
import { SkillImportPanel } from "./SkillImportPanel";
import { DiscoveredSkillsSection, SkillVariantDiffPanel } from "./DiscoveredSkillsSection";
import {
  collectFailedSkillAgents,
  filterDiscoveredSkillGroups,
  pruneAuthorizedTakeoverRetries,
  resolveAuthorizedTakeoverRetryAgents,
} from "./skillsDedupHelpers";
import {
  ERR_CODE_SKILL_EXISTS,
  libraryBackupHint,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

interface SkillsTabProps {
  data: LibraryViewData;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (view: LibraryViewData) => void;
  runMutation: RunLibraryMutation;
}

async function submitSkillImport(
  source: string,
  replaceNames: string[] | undefined,
  deps: {
    setBusy: (busy: boolean) => void;
    setNotice: (notice: LibraryNotice | null) => void;
    applyView: (view: LibraryViewData) => void;
    setPendingReplace: (v: { source: string; existing: string[] } | null) => void;
    setSkillSource: (v: string) => void;
    setAddingSkill: (v: boolean) => void;
    L: <T>(zh: T, en: T) => T;
  },
) {
  const trimmed = source.trim();
  if (!trimmed) return;
  deps.setBusy(true);
  deps.setNotice(null);
  try {
    const res = await api.importLibrarySkills(trimmed, [], true, replaceNames);
    const problems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
    deps.applyView({ ...res.view, problems });
    deps.setPendingReplace(null);
    deps.setSkillSource("");
    deps.setAddingSkill(false);
    if ((problems?.length ?? 0) === 0) {
      deps.setNotice({
        kind: "ok",
        text:
          replaceNames && replaceNames.length > 0
            ? replaceNames.length > 3
              ? deps.L(
                  `已备份并更新 ${replaceNames.length} 个技能，分发范围未变。`,
                  `Backed up and updated ${replaceNames.length} skill(s). Distribution scopes unchanged.`,
                )
              : deps.L(
                  `库内 ${replaceNames.join("、")} 已备份并更新，分发范围未变。`,
                  `Backed up and updated ${replaceNames.join(", ")}. Distribution scope unchanged.`,
                )
            : deps.L("技能导入并同步完成", "Skill imported and synced"),
      });
    }
  } catch (e) {
    if (
      e instanceof ApiError &&
      e.status === 409 &&
      e.code === ERR_CODE_SKILL_EXISTS &&
      e.existing &&
      e.existing.length > 0
    ) {
      deps.setPendingReplace({ source: trimmed, existing: e.existing });
    } else {
      deps.setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  } finally {
    deps.setBusy(false);
  }
}

function describeExistingSkillScopeItems(
  skills: LibrarySkill[],
  targetById: Map<string, LibraryTargetInfo>,
  names: string[],
  L: <T>(zh: T, en: T) => T,
) {
  return names.map((name) => {
    const sk = skills.find((s) => s.name === name);
    let scope: string;
    if (!sk) scope = L("默认", "default");
    else if (sk.allAgents) scope = L("全部", "All");
    else if (!sk.agents?.length) scope = L("无", "None");
    else scope = sk.agents.map((id) => targetById.get(id)?.name ?? id).join("、");
    return { name, scope };
  });
}

function describeExistingSkillScope(
  skills: LibrarySkill[],
  targetById: Map<string, LibraryTargetInfo>,
  names: string[],
  L: <T>(zh: T, en: T) => T,
) {
  return [...new Set(describeExistingSkillScopeItems(skills, targetById, names, L).map((x) => x.scope))].join("；");
}

function SkillsToolbar({
  skillQuery,
  skillAgentFilter,
  skillTargets,
  skillMode,
  busy,
  onQueryChange,
  onAgentFilterChange,
  onSetSkillMode,
  onToggleAdding,
}: {
  skillQuery: string;
  skillAgentFilter: string;
  skillTargets: LibraryTargetInfo[];
  skillMode: LibraryViewData["skillMode"];
  busy: boolean;
  onQueryChange: (value: string) => void;
  onAgentFilterChange: (value: string) => void;
  onSetSkillMode: (mode: "link" | "copy") => void;
  onToggleAdding: () => void;
}) {
  const syncing = useContext(LibrarySyncTarget);
  const { L } = useI18n();
  return (
    <div className="lib-toolbar">
      <div className="lib-toolbar-left">
        <SearchField
          variant="card"
          size="sm"
          className="lib-search"
          value={skillQuery}
          onChange={onQueryChange}
          placeholder={L("筛选技能...", "Filter skills...")}
        />
        <SelectField
          variant="filter"
          defaultValue="all"
          ariaLabel={L("按 Agent 筛选", "Filter by agent")}
          value={skillAgentFilter}
          options={[
            { value: "all", label: L("全部 Agent", "All Agents") },
            ...skillTargets.map((t) => ({
              value: t.id,
              label: L(`已分配给 ${t.name}`, `Assigned to ${t.name}`),
            })),
          ]}
          onChange={onAgentFilterChange}
        />
      </div>

      <div className="lib-toolbar-right">
        <div className="seg seg-sm" role="group" aria-label={L("技能写入方式", "Skill install mode")}>
          <button
            type="button"
            className={`seg-btn${skillMode !== "copy" ? " is-active" : ""}`}
            disabled={busy}
            onClick={() => onSetSkillMode("link")}
          >
            {L("软链", "Symlink")} {syncing === "mode:link" && <SyncFeedback />}
          </button>
          <button
            type="button"
            className={`seg-btn${skillMode === "copy" ? " is-active" : ""}`}
            disabled={busy}
            onClick={() => onSetSkillMode("copy")}
          >
            {L("复制", "Copy")} {syncing === "mode:copy" && <SyncFeedback />}
          </button>
        </div>
        <button type="button" className="btn btn-sm" onClick={onToggleAdding}>
          <Plus size={13} />
          <span>{L("导入技能", "Import skill")}</span>
        </button>
      </div>
    </div>
  );
}

function SkillRow({
  skill: sk,
  skillTargets,
  diffGroup,
  targetById,
  failedAgents,
  backupRoot,
  busy,
  setBusy,
  setNotice,
  applyView,
  onPreview,
  onRetrySync,
  onDelete,
  onChangeAgents,
}: {
  skill: LibrarySkill;
  skillTargets: LibraryTargetInfo[];
  diffGroup?: LibraryDiscoveredSkillGroup;
  targetById: Map<string, LibraryTargetInfo>;
  failedAgents: Set<string>;
  backupRoot: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  onPreview: (name: string) => void;
  onRetrySync: () => void;
  onDelete: (name: string) => void;
  onChangeAgents: (name: string, next: string[], all?: boolean) => void;
}) {
  const { L } = useI18n();
  const [showDiff, setShowDiff] = useState(false);
  return (
    <div className="lib-group-item">
      <div className="lib-row is-stacked lib-skill-row">
        <div className="lib-row-main">
          <span className="lib-glyph">
            <Sparkles size={13} />
          </span>
          <div className="lib-who">
            <div className="lib-name-line">
              <button
                type="button"
                className="lib-name-btn"
                title={sk.name}
                onClick={() => onPreview(sk.name)}
              >
                {sk.name}
              </button>
              {sk.source && <span className="lib-tag" title={sk.source}>{sk.source}</span>}
              {diffGroup && (
                <span className="lib-tag is-warn">
                  {L(`${diffGroup.agents.length} 端有差异`, `${diffGroup.agents.length} agent diff`)}
                </span>
              )}
            </div>
            {sk.description && <div className="lib-sub is-clamp2">{sk.description}</div>}
          </div>

          <div className="lib-row-end">
            <div className="lib-rowacts">
              {failedAgents.size > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={onRetrySync}
                >
                  {L("重试", "Retry")}
                </button>
              )}
              {diffGroup && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowDiff((v) => !v)}
                >
                  <span>{showDiff ? L("收起", "Collapse") : L("查看差异", "Compare")}</span>
                  {showDiff ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>
              )}
              <button
                type="button"
                className="lib-icon-btn"
                title={L("查看 SKILL.md", "View SKILL.md")}
                aria-label={L(`查看 ${sk.name} 的 SKILL.md`, `View SKILL.md for ${sk.name}`)}
                onClick={() => onPreview(sk.name)}
              >
                <FileText size={13} />
              </button>
              <button
                type="button"
                className="lib-icon-btn is-danger"
                title={L("删除技能（自动备份）", "Delete skill (auto-backed up)")}
                aria-label={L(`删除技能 ${sk.name}`, `Delete skill ${sk.name}`)}
                disabled={busy}
                onClick={() => onDelete(sk.name)}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        </div>

        <div className="lib-row-foot">
          <AgentHandChips
            targets={skillTargets}
            selected={sk.agents}
            allAgents={Boolean(sk.allAgents)}
            syncTarget={`skill:${sk.name}`}
            failedAgents={failedAgents}
            disabled={busy}
            onChange={(next, all) => onChangeAgents(sk.name, next, all)}
          />
        </div>
      </div>
      {diffGroup && showDiff && (
        <SkillVariantDiffPanel
          group={diffGroup}
          targetById={targetById}
          backupRoot={backupRoot}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={(v) => applyView(v)}
        />
      )}
    </div>
  );
}

function SkillPreviewModal({
  skillPreview,
  onClose,
}: {
  skillPreview: { name: string; content: string } | null;
  onClose: () => void;
}) {
  if (!skillPreview) return null;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head lib-modal-head">
          <span className="modal-title">{skillPreview.name} · SKILL.md</span>
          <button type="button" className="lib-icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body lib-modal-body">
          <pre className="lib-pre">{skillPreview.content}</pre>
        </div>
      </div>
    </div>
  );
}

function SkillListSection({
  totalSkills,
  filteredSkills,
  skillTargets,
  diffGroupsByName,
  targetById,
  data,
  backupRoot,
  busy,
  setBusy,
  setNotice,
  applyView,
  onPreview,
  onRetrySync,
  onDelete,
  onChangeAgents,
}: {
  totalSkills: number;
  filteredSkills: LibrarySkill[];
  skillTargets: LibraryTargetInfo[];
  diffGroupsByName: Map<string, LibraryDiscoveredSkillGroup>;
  targetById: Map<string, LibraryTargetInfo>;
  data: LibraryViewData;
  backupRoot: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
  onPreview: (name: string) => void;
  onRetrySync: (name: string) => void;
  onDelete: (name: string) => void;
  onChangeAgents: (name: string, next: string[], all?: boolean) => void;
}) {
  const { L } = useI18n();
  if (filteredSkills.length === 0) {
    return (
      <div className="lib-empty">
        <b>{totalSkills === 0 ? L("还没有技能", "No skills yet") : L("没有匹配的技能", "No matching skills")}</b>
        <p>
          {totalSkills === 0
            ? data.magpieDetected && !data.magpieImported
              ? L("点击上方「导入技能」添加本地或 GitHub 技能，或直接从 Magpie 导入。", "Click \"Import skill\" above to add local or GitHub skills, or import from Magpie.")
              : L("点击上方「导入技能」添加本地或 GitHub 技能。", "Click \"Import skill\" above to add local or GitHub skills.")
            : L("换个关键词或清空 Agent 筛选试试。", "Try another keyword or clear the agent filter.")}
        </p>
      </div>
    );
  }
  return (
    <div className="lib-card">
      {filteredSkills.map((sk) => (
        <SkillRow
          key={sk.name}
          skill={sk}
          skillTargets={skillTargets}
          diffGroup={diffGroupsByName.get(sk.name)}
          targetById={targetById}
          failedAgents={collectFailedSkillAgents(data.problems, data.targets, sk.name)}
          backupRoot={backupRoot}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={applyView}
          onPreview={onPreview}
          onRetrySync={() => onRetrySync(sk.name)}
          onDelete={onDelete}
          onChangeAgents={onChangeAgents}
        />
      ))}
    </div>
  );
}

export function SkillsTab({
  data,
  busy,
  setBusy,
  setNotice,
  applyView,
  runMutation,
}: SkillsTabProps) {
  const { L } = useI18n();
  const [skillQuery, setSkillQuery] = useState("");
  const [skillAgentFilter, setSkillAgentFilter] = useState<string>("all");
  const [addingSkill, setAddingSkill] = useState(false);
  const [skillSource, setSkillSource] = useState("");
  const [pendingReplace, setPendingReplace] = useState<{ source: string; existing: string[] } | null>(null);
  const [skillPreview, setSkillPreview] = useState<{ name: string; content: string } | null>(null);
  const [authorizedRetries, setAuthorizedRetries] = useState<Record<string, string[]>>({});

  useEffect(() => {
    setAuthorizedRetries((prev) =>
      pruneAuthorizedTakeoverRetries(prev, data.skills, data.problems, data.targets),
    );
  }, [data.skills, data.problems, data.targets]);

  const skillTargets = useMemo(() => data.targets.filter((t) => t.canSkills), [data]);
  const targetById = useMemo(() => new Map(data.targets.map((t) => [t.id, t])), [data.targets]);
  const diffGroupsByName = useMemo(() => {
    const map = new Map<string, LibraryDiscoveredSkillGroup>();
    for (const g of data.discoveredSkillGroups ?? []) {
      if (g.inLibrary) map.set(g.name, g);
    }
    return map;
  }, [data.discoveredSkillGroups]);
  const backupPath = libraryBackupHint(data.dir);

  const handleImportSkills = (source: string, replaceNames?: string[]) =>
    submitSkillImport(source, replaceNames, {
      setBusy, setNotice, applyView, setPendingReplace, setSkillSource, setAddingSkill, L,
    });

  const handlePreviewSkill = async (name: string) => {
    try {
      setSkillPreview(await api.getLibrarySkillContent(name));
    } catch {
      setNotice({ kind: "warn", text: L(`技能 ${name} 没有 SKILL.md`, `Skill ${name} has no SKILL.md`) });
    }
  };

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    return (data.skills ?? []).filter((sk) => {
      if (skillAgentFilter !== "all" && !sk.allAgents && !(sk.agents ?? []).includes(skillAgentFilter)) {
        return false;
      }
      if (!q) return true;
      return (sk.name ?? "").toLowerCase().includes(q) || (sk.description ?? "").toLowerCase().includes(q);
    });
  }, [data, skillQuery, skillAgentFilter]);

  const filteredDiscoveredGroups = useMemo(
    () => filterDiscoveredSkillGroups(data.discoveredSkillGroups, skillQuery, skillAgentFilter),
    [data.discoveredSkillGroups, skillQuery, skillAgentFilter],
  );

  return (
    <>
      <p className="lib-intro">
        {L("统一存放与分发技能目录，点击下方图标可快速切换每个 Agent 的启用状态。", "Store and distribute skill directories in one place. Click agent icons below to toggle per-agent sync.")}
      </p>

      <SkillsToolbar
        skillQuery={skillQuery}
        skillAgentFilter={skillAgentFilter}
        skillTargets={skillTargets}
        skillMode={data.skillMode}
        busy={busy}
        onQueryChange={setSkillQuery}
        onAgentFilterChange={setSkillAgentFilter}
        onSetSkillMode={(mode) =>
          void runMutation(
            () => api.setLibrarySkillMode(mode),
            mode === "link"
              ? L("已切换为软链分发", "Switched to symlink distribution")
              : L("已切换为复制分发", "Switched to copy distribution"),
            { syncTarget: `mode:${mode}` },
          )
        }
        onToggleAdding={() => {
          setAddingSkill((v) => !v);
          setPendingReplace(null);
        }}
      />

      {addingSkill && (
        <SkillImportPanel
          skillSource={skillSource}
          pendingReplace={pendingReplace}
          backupPath={backupPath}
          busy={busy}
          existingScopeText={pendingReplace ? describeExistingSkillScope(data.skills, targetById, pendingReplace.existing, L) : ""}
          existingScopeItems={pendingReplace ? describeExistingSkillScopeItems(data.skills, targetById, pendingReplace.existing, L) : undefined}
          onSourceChange={(value) => {
            setSkillSource(value);
            if (pendingReplace) setPendingReplace(null);
          }}
          onImport={(source, replaceNames) => void handleImportSkills(source, replaceNames)}
          onCancelPending={() => setPendingReplace(null)}
          onClose={() => {
            setPendingReplace(null);
            setAddingSkill(false);
          }}
        />
      )}

      <SkillListSection
        totalSkills={data.skills.length}
        filteredSkills={filteredSkills}
        skillTargets={skillTargets}
        diffGroupsByName={diffGroupsByName}
        targetById={targetById}
        data={data}
        backupRoot={backupPath}
        busy={busy}
        setBusy={setBusy}
        setNotice={setNotice}
        applyView={applyView}
        onPreview={(name) => void handlePreviewSkill(name)}
        onRetrySync={(name) => {
          const retryAgents = resolveAuthorizedTakeoverRetryAgents(
            authorizedRetries,
            data.problems,
            data.targets,
            name,
          );
          if (retryAgents.length > 0) {
            void runMutation(
              () => api.takeoverLibrarySkill(name, retryAgents),
              L(
                `已重试接管「${name}」（${retryAgents.length} 端）`,
                `Retried takeover for "${name}" (${retryAgents.length})`,
              ),
              { syncTarget: `skill:${name}` },
            );
            return;
          }
          void runMutation(() => api.syncLibrary(), L("已重试同步", "Retry sync complete"), { syncTarget: `skill:${name}` });
        }}
        onDelete={(name) =>
          void runMutation(
            () => api.deleteLibrarySkill(name),
            L(`已删除技能「${name}」`, `Deleted skill "${name}"`),
          )
        }
        onChangeAgents={(name, next, all) =>
          void runMutation(() => api.setLibrarySkillAgents(name, next, all), undefined, { syncTarget: `skill:${name}` })
        }
      />

      <DiscoveredSkillsSection
        groups={filteredDiscoveredGroups}
        data={data}
        backupRoot={backupPath}
        busy={busy}
        setBusy={setBusy}
        setNotice={setNotice}
        applyView={(v) => applyView(v)}
        onTakeoverPartialFailure={(name, failedAgents) => {
          if (failedAgents.length === 0) return;
          setAuthorizedRetries((prev) => ({ ...prev, [name]: [...new Set(failedAgents)] }));
        }}
      />

      <SkillPreviewModal skillPreview={skillPreview} onClose={() => setSkillPreview(null)} />
    </>
  );
}
