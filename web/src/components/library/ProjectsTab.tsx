import {
  ChevronRight,
  FolderGit2,
  FolderPlus,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, type LibraryProject, type LibraryViewData, type Project } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips } from "./LibraryAgentIcons";
import { tildePath, type RunLibraryMutation } from "./helpers";
import {
  clearProjectInstrOverride,
  getProjectInstrDraft,
  reconcileProjectInstrOverrides,
  updateProjectInstrOverride,
  type ProjectInstrOverrideMap,
} from "./libraryDrafts";

interface ProjectsTabProps {
  data: LibraryViewData;
  workspaceProjects: Project[];
  busy: boolean;
  runMutation: RunLibraryMutation;
}

interface ProjectRowDetailProps {
  project: LibraryProject;
  data: LibraryViewData;
  draftInstr: string;
  busy: boolean;
  onChangeDraft: (val: string) => void;
  onClearDraft: () => void;
  runMutation: RunLibraryMutation;
}

interface ProjectResourceBlockProps {
  label: string;
  emptyText: string;
  names: string[];
  skillProject?: string;
  problems?: LibraryViewData["problems"];
  targets: LibraryViewData["targets"];
  selectedByName: Record<string, string[]>;
  busy: boolean;
  onChangeItem: (name: string, next: string[]) => void;
}

function ProjectResourceBlock({
  label,
  emptyText,
  names,
  targets,
  selectedByName,
  skillProject,
  problems,
  busy,
  onChangeItem,
}: ProjectResourceBlockProps) {
  const { L } = useI18n();
  const errors = new Map<string, string>();
  if (skillProject) {
    for (const p of problems ?? []) {
      if (p.kind === "project" && p.scope === skillProject && p.item?.includes("/skills/")) {
        errors.set(p.item.slice(p.item.lastIndexOf("/") + 1), p.error);
      }
    }
  }
  return (
    <div className="lib-detail-block">
      <span className="lib-lab">{label}</span>
      {names.length > 0 ? (
        <div className="lib-subcard">
          {names.map((name) => {
            const error = errors.get(name);
            return (
              <div key={name} className="lib-row is-compact">
                <div className="lib-who">
                  <div className="lib-name">{name}</div>
                  {error && (
                    <div className="lib-sub lib-skill-error">
                      {error}{" "}
                      <button type="button" className="btn ghost btn-sm" disabled={busy}
                        onClick={() => onChangeItem(name, selectedByName[name] ?? [])}>
                        {L("重试", "Retry")}
                      </button>
                    </div>
                  )}
                </div>
                <AgentHandChips
                  targets={targets}
                  syncTarget={skillProject && `project:${skillProject}/${name}`}
                  selected={selectedByName[name] ?? []}
                  disabled={busy}
                  onChange={(next) => onChangeItem(name, next)}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <div className="lib-aside">{emptyText}</div>
      )}
    </div>
  );
}

function ProjectRowDetail({
  project: p,
  data,
  draftInstr,
  busy,
  onChangeDraft,
  onClearDraft,
  runMutation,
}: ProjectRowDetailProps) {
  const { L } = useI18n();
  const projInstrTargets = (data.targets ?? []).filter((t) => Boolean(t.projectInstr));
  const projSkillTargets = (data.targets ?? []).filter((t) => Boolean(t.projectSkills));
  const projMcpTargets = (data.targets ?? []).filter((t) => Boolean(t.projectMcp));

  return (
    <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
      <div className="lib-detail-block">
        <div className="lib-detail-row-head">
          <span className="lib-lab">{L("项目专属指令（安全写回仓库 AGENTS.md / CLAUDE.md 标记块）", "Project instructions (written inside marker blocks in AGENTS.md / CLAUDE.md)")}</span>
          <AgentHandChips
            targets={projInstrTargets}
            selected={p.instrAgents}
            disabled={busy}
            onChange={async (next) => {
              const res = await runMutation(() => api.setLibraryProjectInstr(p.dir, draftInstr, next));
              if (res) onClearDraft();
            }}
          />
        </div>
        <textarea
          className="lib-textarea"
          style={{ minHeight: 110 }}
          value={draftInstr}
          placeholder={L("只适用于这个项目的规则（保留仓库原有 AGENTS.md / CLAUDE.md 内容）...", "Rules for this project only (preserves existing AGENTS.md / CLAUDE.md content)...")}
          onChange={(e) => onChangeDraft(e.target.value)}
        />
        <div className="lib-detail-acts" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn subtle btn-sm"
            disabled={busy || draftInstr === p.instr}
            onClick={async () => {
              const res = await runMutation(
                () => api.setLibraryProjectInstr(p.dir, draftInstr, p.instrAgents),
                L("已保存并同步项目指令", "Saved and synced project instructions"),
              );
              if (res) onClearDraft();
            }}
          >
            {L("保存项目指令", "Save project instructions")}
          </button>
        </div>
      </div>

      <ProjectResourceBlock
        label={L("项目专属 Skills", "Project Skills")}
        emptyText={L("先在 Skills 页导入技能，即可按项目分发。", "Import skills in the Skills tab first to assign them per project.")}
        names={data.skills.map((sk) => sk.name)}
        targets={projSkillTargets}
        skillProject={p.dir}
        problems={data.problems}
        selectedByName={p.skills}
        busy={busy}
        onChangeItem={(name, next) =>
          void runMutation(() => api.setLibraryProjectSkill(p.dir, name, next), undefined, { syncTarget: `project:${p.dir}/${name}` })
        }
      />

      <ProjectResourceBlock
        label={L("项目专属 MCP 服务器", "Project MCP Servers")}
        emptyText={L("先在 MCP 页添加服务器，即可按项目分发。", "Add servers in the MCP tab first to assign them per project.")}
        names={data.mcp.map((srv) => srv.name)}
        targets={projMcpTargets}
        selectedByName={p.servers}
        busy={busy}
        onChangeItem={(name, next) =>
          void runMutation(() => api.setLibraryProjectMCP(p.dir, name, next))
        }
      />
    </div>
  );
}

interface ProjectRowProps {
  project: LibraryProject;
  data: LibraryViewData;
  isOpen: boolean;
  draftInstr: string;
  busy: boolean;
  onToggleOpen: () => void;
  onChangeDraft: (val: string) => void;
  onClearDraft: () => void;
  runMutation: RunLibraryMutation;
}

function ProjectRow({
  project: p,
  data,
  isOpen,
  draftInstr,
  busy,
  onToggleOpen,
  onChangeDraft,
  onClearDraft,
  runMutation,
}: ProjectRowProps) {
  const { L } = useI18n();
  const instrCount = (p.instrAgents ?? []).length;
  const skillCount = Object.keys(p.skills ?? {}).length;
  const mcpCount = Object.keys(p.servers ?? {}).length;

  return (
    <div className="lib-group-item">
      <div
        className={`lib-row is-clickable${isOpen ? " is-open" : ""}`}
        onClick={onToggleOpen}
      >
        <span className="lib-glyph">
          <FolderGit2 size={14} />
        </span>
        <div className="lib-who">
          <div className="lib-name-line">
            <span className="lib-name">{p.name}</span>
            {p.inGit && <span className="lib-tag is-green">.git/info/exclude</span>}
            {!p.exists && <span className="lib-tag is-warn">{L("目录不存在", "Folder missing")}</span>}
          </div>
          <div className="lib-sub is-mono">{tildePath(p.dir)}</div>
        </div>
        <div className="lib-rowacts" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="icon-btn is-danger"
            title={L("移除项目配置并安全清理已写入文件", "Remove project overrides and clean up synced files")}
            aria-label={L(`移除项目 ${p.name}`, `Remove project ${p.name}`)}
            disabled={busy}
            onClick={() =>
              void runMutation(() => api.deleteLibraryProject(p.dir), L(`已清理并移除项目「${p.name}」`, `Cleaned up and removed project "${p.name}"`))
            }
          >
            <Trash2 size={13} />
          </button>
        </div>
        <div className="lib-tags">
          <span className="lib-tag">
            {L(`指令 ${instrCount} · Skills ${skillCount} · MCP ${mcpCount}`, `Instr ${instrCount} · Skills ${skillCount} · MCP ${mcpCount}`)}
          </span>
        </div>
        <span className="lib-chev">
          <ChevronRight size={13} />
        </span>
      </div>

      {isOpen && (
        <ProjectRowDetail
          project={p}
          data={data}
          draftInstr={draftInstr}
          busy={busy}
          onChangeDraft={onChangeDraft}
          onClearDraft={onClearDraft}
          runMutation={runMutation}
        />
      )}
    </div>
  );
}

interface ProjectAddCardProps {
  projPathInput: string;
  setProjPathInput: (val: string) => void;
  quickCandidates: Project[];
  busy: boolean;
  onAdded: (dir: string) => void;
  runMutation: RunLibraryMutation;
}

function ProjectAddCard({
  projPathInput,
  setProjPathInput,
  quickCandidates,
  busy,
  onAdded,
  runMutation,
}: ProjectAddCardProps) {
  const { L } = useI18n();
  return (
    <div className="lib-card">
      <div className="lib-find-row">
        <input
          className="lib-input lib-setname-grow"
          value={projPathInput}
          onChange={(e) => setProjPathInput(e.target.value)}
          placeholder={L("输入本机项目绝对路径...", "Enter absolute local project path...")}
        />
        <button
          type="button"
          className="btn ghost btn-sm"
          onClick={async () => {
            try {
              const r = await api.pickFolder();
              if (r.path) setProjPathInput(r.path);
            } catch {
              // user cancelled
            }
          }}
        >
          <FolderPlus size={13} />
          <span>{L("选目录", "Browse")}</span>
        </button>
        <button
          type="button"
          className="btn subtle btn-sm"
          disabled={busy || !projPathInput.trim()}
          onClick={async () => {
            const dir = projPathInput.trim();
            const res = await runMutation(() => api.addLibraryProject(dir), L("已添加项目", "Project added"));
            if (res) {
              onAdded(dir);
              setProjPathInput("");
            }
          }}
        >
          {L("添加项目", "Add project")}
        </button>
      </div>

      {quickCandidates.length > 0 && (
        <div className="lib-quick-row">
          <span className="lib-lab">{L("从猫咖项目快选：", "Quick add from Clowder projects:")}</span>
          {quickCandidates.map((wp) => (
            <button
              key={wp.id}
              type="button"
              className="lib-quick-pill"
              disabled={busy}
              onClick={async () => {
                const res = await runMutation(
                  () => api.addLibraryProject(wp.path),
                  L(`已加入项目「${wp.name}」`, `Added project "${wp.name}"`),
                );
                if (res) onAdded(wp.path);
              }}
            >
              <Plus size={11} />
              <span>{wp.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ProjectsTab({
  data,
  workspaceProjects,
  busy,
  runMutation,
}: ProjectsTabProps) {
  const { L } = useI18n();
  const [openProjectDir, setOpenProjectDir] = useState<string | null>(null);
  const [projPathInput, setProjPathInput] = useState("");
  const [projInstrOverrides, setProjInstrOverrides] = useState<ProjectInstrOverrideMap>({});

  useEffect(() => {
    setProjInstrOverrides((prev) => reconcileProjectInstrOverrides(prev, data.projects));
  }, [data.projects]);

  const quickCandidates = workspaceProjects.filter(
    (wp) => !data.projects.some((lp) => lp.dir === wp.path),
  );

  return (
    <>
      <p className="lib-intro">
        {L(
          <>为指定仓库配置项目级指令、Skills 与 MCP；新建的文件与链接自动写入 <span className="lib-mono">.git/info/exclude</span>，绝不污染项目 Git 历史。</>,
          <>Configure per-repo instructions, Skills, and MCPs. Generated files and symlinks are added to <span className="lib-mono">.git/info/exclude</span> automatically without touching Git history.</>,
        )}
      </p>

      <ProjectAddCard
        projPathInput={projPathInput}
        setProjPathInput={setProjPathInput}
        quickCandidates={quickCandidates}
        busy={busy}
        onAdded={setOpenProjectDir}
        runMutation={runMutation}
      />

      {data.projects.length === 0 ? (
        <div className="lib-empty">
          <b>{L("还没有配置项目级覆盖", "No project overrides yet")}</b>
          <p>{L("可从上方快选猫咖项目，或直接输入任意本机仓库目录。", "Pick a Clowder project above or enter any local repo directory.")}</p>
        </div>
      ) : (
        <div className="lib-card">
          {data.projects.map((p) => (
            <ProjectRow
              key={p.dir}
              project={p}
              data={data}
              isOpen={openProjectDir === p.dir}
              draftInstr={getProjectInstrDraft(p, projInstrOverrides)}
              busy={busy}
              onToggleOpen={() => setOpenProjectDir(openProjectDir === p.dir ? null : p.dir)}
              onChangeDraft={(val) =>
                setProjInstrOverrides((prev) => updateProjectInstrOverride(prev, p, val))
              }
              onClearDraft={() =>
                setProjInstrOverrides((prev) => clearProjectInstrOverride(prev, p.dir))
              }
              runMutation={runMutation}
            />
          ))}
        </div>
      )}
    </>
  );
}
