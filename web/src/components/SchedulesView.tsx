import { ArrowUpRight, Check, Clock, Play, Plus, X } from "lucide-react";
import { useCallback, useMemo } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type PaseoSchedulePreview,
  type Project,
  type Schedule,
  type Topic,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { toast } from "../lib/toast";
import { PageHeader } from "../ui/PageHeader";
import { WorkingIndicator } from "../ui/WorkingIndicator";
import { ScheduleCheckCard } from "./schedules/ScheduleCheckCard";
import { ScheduleRail } from "./schedules/ScheduleRail";
import { ScheduleRulesCard } from "./schedules/ScheduleRulesCard";
import { ScheduleRunsList } from "./schedules/ScheduleRunsList";
import { buildScheduleSubtitle, statusDotClass } from "./schedules/scheduleUtils";
import { useScheduleEditor } from "./schedules/useScheduleEditor";
import "./SchedulesView.css";

export { humanizeCron } from "./schedules/scheduleUtils";

interface SchedulesViewProps {
  agents: Agent[];
  projects: Project[];
  topics: Topic[];
  schedules: Schedule[];
  paseoAvailable: PaseoSchedulePreview[];
  refreshRevision: number;
  onRefresh: () => Promise<void>;
  onJumpToTopic: (topicId: string, messageId?: string) => void;
}

function SchedulesTopbar({
  schedulesCount, activeCount, saveState, saveError, unimportedPaseoCount, importing, onImportPaseo, onStartNew,
}: {
  schedulesCount: number;
  activeCount: number;
  saveState: "idle" | "saving" | "saved" | "error";
  saveError: string;
  unimportedPaseoCount: number;
  importing: boolean;
  onImportPaseo: () => void;
  onStartNew: () => void;
}) {
  const { L } = useI18n();
  return (
    <PageHeader
      title={L("定时任务", "Schedules")}
      meta={schedulesCount > 0 ? L(`${activeCount} / ${schedulesCount} 项启用中`, `${activeCount} / ${schedulesCount} active`) : L("共 0 项", "0 schedules")}
    >
      {saveState === "saving" && <span className="sched-save-pill">{L("保存中…", "Saving…")}</span>}
      {saveState === "saved" && <span className="sched-save-pill is-ok"><Check size={12} /><span>{L("已自动保存", "Saved")}</span></span>}
      {saveState === "error" && <span className="sched-save-pill is-error" title={saveError}>{saveError}</span>}
      {unimportedPaseoCount > 0 && (
        <button type="button" className="btn btn-sm" disabled={importing} onClick={onImportPaseo}>
          {L(`导入 Paseo (${unimportedPaseoCount})`, `Import Paseo (${unimportedPaseoCount})`)}
        </button>
      )}
      <button type="button" className="btn primary btn-sm" onClick={onStartNew}>
        <Plus size={14} /><span>{L("新建定时任务", "New Schedule")}</span>
      </button>
    </PageHeader>
  );
}

function ScheduleDetailHeader({
  draft, selectedSchedule, subtitleText, subtitleIsError, editor,
}: {
  draft: NonNullable<ReturnType<typeof useScheduleEditor>["draft"]>;
  selectedSchedule: Schedule | null;
  subtitleText: string;
  subtitleIsError: boolean;
  editor: ReturnType<typeof useScheduleEditor>;
}) {
  const { L } = useI18n();
  const dismissLabel = L("知道了，关闭此提示", "Dismiss error notice");
  return (
    <div className="sched-detail-head">
      <div className="sched-title-col">
        <div className="sched-name-wrap">
          {selectedSchedule?.lastStatus === "running"
            ? <WorkingIndicator size={12} />
            : <span className={selectedSchedule ? statusDotClass(selectedSchedule) : "sched-dot is-enabled"} />}
          <input
            className="sched-name-input" value={draft.name}
            placeholder={L("输入定时任务名称（如：每日夜间教训复盘）", "Schedule name (e.g. Nightly retrospective)")}
            onChange={(e) => editor.updateDraftDebounced((prev) => ({ ...prev, name: e.target.value }))}
            onBlur={editor.handleFlushText}
          />
        </div>
        <div className={`sched-subtitle${subtitleIsError ? " is-error" : ""}`}>
          <span className="sched-subtitle-text">{subtitleText}</span>
          {subtitleIsError && (
            <button type="button" className="sched-path-del sched-error-dismiss" title={dismissLabel} aria-label={dismissLabel}
              disabled={editor.dismissingError} onClick={editor.handleDismissError}>
              <X size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="sched-head-actions">
        {!draft.isNew && (
          <button type="button" className="btn btn-sm" disabled={editor.runningNow} onClick={() => void editor.handleRunNow(false)}>
            <Play size={12} /><span>{editor.runningNow ? L("执行中…", "Running…") : L("立即跑一次", "Run Now")}</span>
          </button>
        )}
        <button
          type="button" className={`toggle-switch sched-switch${draft.enabled ? " is-on" : ""}`}
          aria-label={draft.enabled ? L("暂停定时任务", "Pause schedule") : L("启用定时任务", "Enable schedule")}
          onClick={() => editor.updateDraftImmediate((prev) => ({ ...prev, enabled: !prev.enabled }))}
        />
        <button type="button" className={`btn btn-sm${editor.confirmDelete ? " danger" : " ghost"}`} onClick={() => void editor.handleDelete()}>
          <span>{draft.isNew ? L("取消", "Cancel") : editor.confirmDelete ? L("确认删除", "Confirm Delete") : L("删除", "Delete")}</span>
        </button>
      </div>
    </div>
  );
}

function SchedulesEmptyDetail({
  unimportedPaseoCount,
  onImportPaseo,
  onStartNew,
}: {
  unimportedPaseoCount: number;
  onImportPaseo: () => void;
  onStartNew: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="empty-stage sched-empty">
      <div className="empty-stage-ico"><Clock size={20} /></div>
      <div className="empty-stage-title">{L("还没有定时任务", "No schedules yet")}</div>
      <div className="empty-stage-desc">
        {L(
          "到点后会自动往对应话题发送指令并唤醒成员，运行中在左栏亮蓝点、完成后亮未读提醒。",
          "Sends prompts and wakes members in the target topic on schedule — shows a live dot while running and an unread badge when done.",
        )}
      </div>
      <div className="sched-inset-ctrl">
        {unimportedPaseoCount > 0 && (
          <button type="button" className="btn btn-sm" onClick={onImportPaseo}>
            {L(`导入 Paseo (${unimportedPaseoCount})`, `Import Paseo (${unimportedPaseoCount})`)}
          </button>
        )}
        <button type="button" className="btn primary btn-sm" onClick={onStartNew}>
          <Plus size={14} /><span>{L("新建定时任务", "New Schedule")}</span>
        </button>
      </div>
    </div>
  );
}

function SchedulePromptCard({
  draft,
  boundTopicTitle,
  onJumpToTopic,
  onChangePrompt,
  onFlushText,
}: {
  draft: NonNullable<ReturnType<typeof useScheduleEditor>["draft"]>;
  boundTopicTitle: string;
  onJumpToTopic: (topicId: string) => void;
  onChangePrompt: (prompt: string) => void;
  onFlushText: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="sched-inset-group">
      <div className="sched-prompt-wrap">
        <div className="sched-prompt-head">
          <span>{draft.isNew ? L("指令 Prompt", "Prompt") : L("指令 Prompt（即时自动保存）", "Prompt (auto-saved)")}</span>
          {draft.topicMode === "reuse" && draft.topicId && (
            <button type="button" className="sched-link" onClick={() => onJumpToTopic(draft.topicId)}>
              <span>{L(`打开「${boundTopicTitle}」`, `Open “${boundTopicTitle}”`)}</span><ArrowUpRight size={13} />
            </button>
          )}
        </div>
        <textarea
          className="sched-prompt-ta" value={draft.prompt}
          placeholder={L("定时到达时发给成员的执行指令（以主人一等指令执行）", "Prompt sent to members when triggered (runs as a direct user instruction)")}
          onChange={(e) => onChangePrompt(e.target.value)}
          onBlur={onFlushText}
        />
      </div>
    </div>
  );
}

export function SchedulesView({
  agents, projects, topics, schedules, paseoAvailable, refreshRevision, onRefresh, onJumpToTopic,
}: SchedulesViewProps) {
  const { L, resolvedLocale } = useI18n();
  const editor = useScheduleEditor({ agents, projects, schedules, refreshRevision, onRefresh });
  const availableAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const topicMap = useMemo(() => new Map(topics.map((t) => [t.id, t])), [topics]);
  const unimportedPaseoCount = useMemo(() => paseoAvailable.filter((p) => !p.alreadyImported).length, [paseoAvailable]);
  const activeCount = useMemo(() => schedules.filter((s) => s.enabled).length, [schedules]);

  const { draft, selectedSchedule } = editor;
  const boundTopicTitle = draft?.topicId ? topicMap.get(draft.topicId)?.title || L("绑定话题", "Bound topic") : "";
  const subtitleIsError = Boolean(!draft?.isNew && selectedSchedule?.lastStatus !== "running" && (selectedSchedule?.lastStatus === "error" || selectedSchedule?.lastCheckStatus === "error"));
  const subtitleText = useMemo(() => buildScheduleSubtitle(draft, selectedSchedule, L, resolvedLocale), [draft, selectedSchedule, L, resolvedLocale]);

  const handleToggleScheduleEnabled = useCallback(
    (s: Schedule) => {
      if (draft && !draft.isNew && draft.id === s.id) {
        editor.updateDraftImmediate((prev) => ({ ...prev, enabled: !prev.enabled }));
        return;
      }
      void api
        .updateSchedule(s.id, { enabled: !s.enabled })
        .then(() => onRefresh())
        .then(() => {
          toast.success(
            s.enabled ? L("已暂停定时任务", "Schedule paused") : L("已启用定时任务", "Schedule enabled"),
          );
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : L("更新失败", "Update failed"));
        });
    },
    [draft, editor, onRefresh, L],
  );

  const handleRunScheduleNow = useCallback(
    (s: Schedule) => {
      if (draft && !draft.isNew && draft.id === s.id) {
        void editor.handleRunNow(false);
        return;
      }
      void api
        .runScheduleNow(s.id, { skipCheck: false })
        .then(() => onRefresh())
        .then(() => {
          toast.success(L("已触发定时任务", "Schedule triggered"));
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : L("触发失败", "Run failed"));
        });
    },
    [draft, editor, onRefresh, L],
  );

  return (
    <section className="sched-island" aria-label={L("定时任务", "Schedules")}>
      <SchedulesTopbar
        schedulesCount={schedules.length} activeCount={activeCount} saveState={editor.saveState}
        saveError={editor.saveError} unimportedPaseoCount={unimportedPaseoCount}
        importing={editor.importing} onImportPaseo={() => void editor.handleImportPaseo()} onStartNew={editor.handleStartNew}
      />
      <div className="sched-layout">
        <ScheduleRail
          draft={draft}
          schedules={schedules}
          selectedId={editor.selectedId}
          agentMap={agentMap}
          onSelect={editor.handleSelect}
          onRunScheduleNow={handleRunScheduleNow}
          onToggleScheduleEnabled={handleToggleScheduleEnabled}
          onJumpToTopic={onJumpToTopic}
        />
        <div className="sched-detail">
          {!draft ? (
            <SchedulesEmptyDetail
              unimportedPaseoCount={unimportedPaseoCount}
              onImportPaseo={() => void editor.handleImportPaseo()}
              onStartNew={editor.handleStartNew}
            />
          ) : (
            <>
              <ScheduleDetailHeader draft={draft} selectedSchedule={selectedSchedule} subtitleText={subtitleText} subtitleIsError={subtitleIsError} editor={editor} />
              <ScheduleRulesCard
                draft={draft}
                checkSectionOpen={editor.checkSectionOpen} availableAgents={availableAgents}
                topics={topics} topicMap={topicMap} projects={projects}
                onOpenCheckSection={() => editor.setCheckSectionOpen(true)}
                onUpdateImmediate={editor.updateDraftImmediate}
                onCommitTime={editor.commitTime}
                onTimeGateChange={editor.setTimeGate}
                onRegisterFocusTimeError={editor.registerFocusTimeError}
                onPickProjectDir={() => void editor.handlePickProjectDir()} onJumpToTopic={onJumpToTopic}
              />
              {(editor.checkSectionOpen || Boolean(draft.checkCmd.trim())) && (
                <ScheduleCheckCard
                  draft={draft} testingCheck={editor.testingCheck} runningNow={editor.runningNow}
                  testResult={editor.testResult} testResultFromRun={editor.testResultFromRun}
                  onChangeTimeout={(next) => editor.setDraft((prev) => (prev ? { ...prev, checkTimeoutSec: next } : prev))}
                  onCommitTimeout={(next) => editor.updateDraftImmediate((prev) => ({ ...prev, checkTimeoutSec: next }))}
                  onChangeCmd={(cmd) => editor.updateDraftDebounced((prev) => ({ ...prev, checkCmd: cmd }))}
                  onFlushText={editor.handleFlushText} onTestCheck={() => void editor.handleTestCheck()}
                  onRemoveCheck={() => {
                    editor.setTestResult(null);
                    editor.setTestResultFromRun(false);
                    editor.setCheckSectionOpen(false);
                    if (draft.checkCmd.trim()) editor.updateDraftImmediate((prev) => ({ ...prev, checkCmd: "" }));
                  }}
                  onSkipCheckAndRun={() => void editor.handleRunNow(true)}
                  onDismissResult={() => { editor.setTestResult(null); editor.setTestResultFromRun(false); }}
                />
              )}
              <SchedulePromptCard
                draft={draft} boundTopicTitle={boundTopicTitle} onJumpToTopic={onJumpToTopic}
                onChangePrompt={(prompt) => editor.updateDraftDebounced((prev) => ({ ...prev, prompt }))}
                onFlushText={editor.handleFlushText}
              />
              {draft.isNew && (
                <div className="sched-create-bar">
                  <button type="button" className="btn btn-sm" onClick={() => void editor.handleDelete()}>{L("取消", "Cancel")}</button>
                  <button type="button" className="btn primary btn-sm" disabled={editor.saveState === "saving"} onClick={() => void editor.handleCreateNew()}>
                    {editor.saveState === "saving" ? L("创建中…", "Creating…") : L("创建定时任务", "Create Schedule")}
                  </button>
                </div>
              )}
              {!draft.isNew && <ScheduleRunsList runs={editor.runs} onJumpToTopic={onJumpToTopic} />}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
