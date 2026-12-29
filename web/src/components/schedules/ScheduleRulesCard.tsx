import { ArrowUpRight, Check, FolderPlus, Terminal, X } from "lucide-react";
import type { Agent, Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SelectField } from "../../ui/SelectField";
import { ScheduleTimeEditor } from "./ScheduleTimeEditor";
import type { TimeGateState } from "./scheduleEditorGuards";
import { tildePath, type DraftState } from "./scheduleUtils";

export interface ScheduleRulesCardProps {
  draft: DraftState;
  checkSectionOpen: boolean;
  availableAgents: Agent[];
  topics: Topic[];
  topicMap: Map<string, Topic>;
  projects: Project[];
  onOpenCheckSection: () => void;
  onUpdateImmediate: (updater: (prev: DraftState) => DraftState) => void;
  onCommitTime: (originScheduleId: string, next: { cronExpr?: string; timezone?: string }) => void;
  onTimeGateChange: (gate: TimeGateState) => void;
  onRegisterFocusTimeError: (fn: (() => void) | null) => void;
  onPickProjectDir: () => void;
  onJumpToTopic: (topicId: string) => void;
}

function ScheduleTopicTargetRows({
  draft, topics, topicMap, onUpdateImmediate, onJumpToTopic,
}: Pick<ScheduleRulesCardProps, "draft" | "topics" | "topicMap" | "onUpdateImmediate" | "onJumpToTopic">) {
  const { L } = useI18n();
  return (
    <>
      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">
          {L("目标话题", "Target Topic")}
          <span className="sched-inset-hint">
            {draft.topicMode === "reuse"
              ? (draft.freshSession ? L("每轮重置 CLI 会话", "Reset CLI session each run") : L("延续话题上下文", "Keep topic context"))
              : L("按日期新建话题", "Create a new topic by date")}
          </span>
        </span>
        <div className="sched-inset-ctrl">
          <div className="seg seg-sm" role="group" aria-label={L("目标话题模式", "Target topic mode")}>
            <button type="button" className={`seg-btn${draft.topicMode === "reuse" ? " is-active" : ""}`} onClick={() => onUpdateImmediate((prev) => ({ ...prev, topicMode: "reuse" }))}>{L("复用固定话题", "Reuse Topic")}</button>
            <button type="button" className={`seg-btn${draft.topicMode === "new" ? " is-active" : ""}`} onClick={() => onUpdateImmediate((prev) => ({ ...prev, topicMode: "new" }))}>{L("每次新建话题", "New Topic Each Run")}</button>
          </div>
          {draft.topicMode === "reuse" && (
            <button
              type="button" className={`sched-toggle-chip${draft.freshSession ? " is-on" : ""}`}
              onClick={() => onUpdateImmediate((prev) => ({ ...prev, freshSession: !prev.freshSession }))}
              title={L("保留同一话题聊天时间线，但每轮清空 CLI --resume 防止上下文膨胀", "Keep the same topic timeline while resetting CLI --resume each run to prevent context bloat")}
            >
              {draft.freshSession ? L("✓ 每轮新会话", "✓ Fresh session") : L("延续会话", "Continue session")}
            </button>
          )}
        </div>
      </div>

      {draft.topicMode === "reuse" && (
        <>
          <div className="sched-inset-div" />
          <div className="sched-inset-row">
            <span className="sched-inset-label">{L("指定到话题", "Bound Topic")}</span>
            <div className="sched-inset-ctrl">
              <SelectField
                variant="inset" defaultValue="" ariaLabel={L("指定到话题", "Bound Topic")} value={draft.topicId}
                options={[
                  { value: "", label: L("首次触发自动新建专属话题", "Auto-create dedicated topic on first run") },
                  ...(draft.topicId && !topicMap.has(draft.topicId) ? [{ value: draft.topicId, label: L("当前绑定话题（已归档）", "Bound topic (archived)") }] : []),
                  ...topics.map((t) => ({ value: t.id, label: t.title })),
                ]}
                onChange={(next) => onUpdateImmediate((prev) => ({ ...prev, topicId: next }))}
              />
              {draft.topicId && (
                <button type="button" className="sched-link" onClick={() => onJumpToTopic(draft.topicId)}>
                  <span>{L("打开", "Open")}</span><ArrowUpRight size={13} />
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

function ScheduleProjectsRow({
  draft, projects, onUpdateImmediate, onPickProjectDir,
}: Pick<ScheduleRulesCardProps, "draft" | "projects" | "onUpdateImmediate" | "onPickProjectDir">) {
  const { L } = useI18n();
  return (
    <>
      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">{L("关联项目", "Projects")}</span>
        <div className="sched-inset-ctrl">
          {draft.projectPaths.map((p) => (
            <span key={p} className="sched-path-tag" title={p}>
              <span>{tildePath(p)}</span>
              <button type="button" className="sched-path-del" aria-label={L(`移除 ${p}`, `Remove ${p}`)} onClick={() => onUpdateImmediate((prev) => ({ ...prev, projectPaths: prev.projectPaths.filter((x) => x !== p) }))}>
                <X size={12} />
              </button>
            </span>
          ))}
          {projects.some((p) => !draft.projectPaths.includes(p.path)) && (
            <SelectField
              variant="action" placeholder={L("+ 工作区项目…", "+ Workspace project…")} ariaLabel={L("添加工作区项目", "Add workspace project")} maxWidth={172} value=""
              options={projects.filter((p) => !draft.projectPaths.includes(p.path)).map((p) => ({ value: p.path, label: p.name }))}
              onChange={(p) => { if (p && !draft.projectPaths.includes(p)) onUpdateImmediate((prev) => ({ ...prev, projectPaths: [...prev.projectPaths, p] })); }}
            />
          )}
          <button type="button" className="btn btn-sm" onClick={onPickProjectDir}>
            <FolderPlus size={13} /><span>{L("目录", "Folder")}</span>
          </button>
        </div>
      </div>
    </>
  );
}

export function ScheduleRulesCard(props: ScheduleRulesCardProps) {
  const {
    draft, checkSectionOpen, availableAgents,
    onOpenCheckSection, onUpdateImmediate, onCommitTime, onTimeGateChange, onRegisterFocusTimeError,
  } = props;
  const { L } = useI18n();

  return (
    <div className="sched-inset-group">
      <ScheduleTimeEditor
        key={draft.id}
        scheduleId={draft.id}
        cronExpr={draft.cronExpr}
        timezone={draft.timezone}
        onCommitTime={onCommitTime}
        onTimeGateChange={onTimeGateChange}
        onRegisterFocusError={onRegisterFocusTimeError}
      />

      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">
          {L("执行成员", "Members")}
          {draft.agentIds.length === 0 && <span className="sched-inset-hint">{L("未指定时按话题默认成员", "Uses topic default when unset")}</span>}
        </span>
        <div className="sched-inset-ctrl">
          <div className="sched-av-grid" role="group" aria-label={L("选择执行成员", "Select members")}>
            {availableAgents.map((a) => {
              const active = draft.agentIds.includes(a.id);
              const hasAny = draft.agentIds.length > 0;
              return (
                <button
                  key={a.id} type="button" className={`sched-av-btn${active ? " is-active" : hasAny ? " is-dim" : " is-idle"}`}
                  aria-pressed={active}
                  title={active ? L(`${a.displayName}（已选 · 点击取消）`, `${a.displayName} (Selected · Click to remove)`) : L(`${a.displayName}（点击加入）`, `${a.displayName} (Click to add)`)}
                  onClick={() => onUpdateImmediate((prev) => ({ ...prev, agentIds: prev.agentIds.includes(a.id) ? prev.agentIds.filter((id) => id !== a.id) : [...prev.agentIds, a.id] }))}
                >
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                  {active && <span className="sched-av-check" aria-hidden="true"><Check size={8} strokeWidth={3} /></span>}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <ScheduleTopicTargetRows {...props} />
      <ScheduleProjectsRow {...props} />

      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">
          {L("完工提醒", "Completion Alerts")}
          <span className="sched-inset-hint">
            {draft.silent
              ? L("正常跑完不弹窗不响铃，出错或 @你 仍提醒", "Stay quiet on completion; errors & pings still alert")
              : L("跟随全局通知设置", "Follow global notification settings")}
          </span>
        </span>
        <div className="sched-inset-ctrl">
          <div className="seg seg-sm" role="group" aria-label={L("完工提醒", "Completion alerts")}>
            <button
              type="button"
              className={`seg-btn${!draft.silent ? " is-active" : ""}`}
              onClick={() => onUpdateImmediate((prev) => ({ ...prev, silent: false }))}
            >
              {L("默认提醒", "Default")}
            </button>
            <button
              type="button"
              className={`seg-btn${draft.silent ? " is-active" : ""}`}
              onClick={() => onUpdateImmediate((prev) => ({ ...prev, silent: true }))}
            >
              {L("静默完工", "Silent")}
            </button>
          </div>
        </div>
      </div>

      {!checkSectionOpen && !draft.checkCmd.trim() && (
        <>
          <div className="sched-inset-div" />
          <div className="sched-inset-row">
            <span className="sched-inset-label">
              {L("前置条件", "Pre-flight Check")}
              <span className="sched-inset-hint">{L("先跑脚本，命中条件再唤醒成员", "Run a script first; only wake members if matched")}</span>
            </span>
            <div className="sched-inset-ctrl">
              <button type="button" className="sched-link" onClick={onOpenCheckSection}>
                <Terminal size={12} /><span>{L("添加条件脚本", "Add Check Script")}</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
