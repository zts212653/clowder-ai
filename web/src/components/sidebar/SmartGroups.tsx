import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import {
  api,
  isAgentReady,
  type Agent,
  type SuggestTask,
  type Project,
  type Topic,
  type GroupChanges,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import {
  targetRange,
  suggestMember,
  lightMember,
  previewChanges,
  previewNames,
  type Grain,
  type Suggestion,
} from "../../lib/smartGroups";
import {
  SmartGroupsConfigView,
  SmartGroupsFooter,
  SmartGroupsPreviewView,
  SmartGroupsProgressView,
} from "./SmartGroupsViews";
import "./SmartGroups.css";

export type SmartContext = {
  agents: Agent[];
  topics: Topic[];
  onOpenMemberSettings: (id?: string) => void;
};

type Props = SmartContext & {
  task?: SuggestTask;
  beginTask: () => void;
  updateTask: (v?: SuggestTask) => void;
  project: Project;
  close: () => void;
  newTopic: () => void;
  apply: (changes: GroupChanges) => void;
  busy: boolean;
  error: string;
  clearError: () => void;
};

function useSmartGroupsElapsed(task: SuggestTask | undefined, loading: boolean) {
  const [elapsed, setElapsed] = useState(task?.elapsedMs ?? 0);
  useEffect(() => {
    if (!task) return;
    const start = Date.now() - task.elapsedMs;
    setElapsed(task.elapsedMs);
    if (!loading) return;
    const timer = setInterval(() => setElapsed(Date.now() - start), 1000);
    return () => clearInterval(timer);
  }, [task, loading]);
  return elapsed;
}

function useSmartGroupsPreviewDraft(
  task: SuggestTask | undefined,
  updateTask: (v?: SuggestTask) => void,
) {
  const { L } = useI18n();
  const [other, setOther] = useState(L("其他", "Other"));
  const [noMatch, setNoMatch] = useState(false);
  const [rows, setRows] = useState<Suggestion[]>();
  const [names, setNames] = useState(new Map<string, string>());
  const [order, setOrder] = useState<string[]>([]);
  const [expanded, setExpanded] = useState("");
  const loaded = useRef<string>("");

  function preview(result: SuggestTask) {
    loaded.current = result.runId;
    if (!result.assignments.length) {
      setNoMatch(true);
      updateTask();
      return;
    }
    setOther(result.otherGroup);
    setOrder([...new Set(result.assignments.map((r) => r.groupName))]);
    setNames(new Map());
    setExpanded(result.assignments[0].groupName);
    setRows(result.assignments.map((r) => ({ ...r, selected: true })));
  }

  useEffect(() => {
    if (task && loaded.current !== task.runId) {
      if (task.status === "done") preview(task);
      else setRows(undefined);
    }
  }, [task]);

  return {
    other, noMatch, setNoMatch, rows, setRows, names, setNames, order, expanded, setExpanded, preview,
  };
}

function useSmartGroupsState({
  agents,
  task,
  beginTask,
  updateTask,
  topics,
  project,
  clearError,
}: Pick<Props, "agents" | "task" | "beginTask" | "updateTask" | "topics" | "project" | "clearError">) {
  const available = agents.filter(isAgentReady);
  const [member, setMember] = useState(
    () => task?.agentId ?? localStorage.getItem("smartGroups.member") ?? "",
  );
  const agent = suggestMember(available, member);
  const fast = available.find(lightMember);
  const active = agents.find((a) => a.id === task?.agentId);
  const [all, setAll] = useState(task?.options.scope === "all");
  const [only, setOnly] = useState(task?.options.mode === "existing_only");
  const [grain, setGrain] = useState<Grain>(task?.options.granularity ?? "auto");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");

  const loading = task?.status === "running";
  const failed = task?.status === "error" || task?.status === "partial_error";
  const partial = task?.status === "partial_error";
  const settings =
    ["auth_or_quota", "agent_unavailable"].includes(task?.errorCode ?? "") || !agent;
  const elapsed = useSmartGroupsElapsed(task, loading);
  const draft = useSmartGroupsPreviewDraft(task, updateTask);

  const existing = project.topicGroups ?? [];
  const fixed = only && existing.length > 0;
  const pool = topics.filter((t) => !t.archived && t.projects[0]?.id === project.id);
  const count = pool.filter((t) => all || !t.groupName).length;
  const range = targetRange(count, grain).map((n) => (fixed ? Math.min(n, existing.length) : n));

  async function generate(existingOnly = fixed, selected = agent) {
    if (!selected) return;
    draft.setNoMatch(false);
    beginTask();
    setPending(true);
    setFailure("");
    clearError();
    setMember(selected.id);
    try {
      const v = await api.startSuggestGroups(project.id, {
        agentId: selected.id,
        scope: all ? "all" : "ungrouped",
        mode: existingOnly ? "existing_only" : "prefer_existing",
        granularity: grain,
        resume: partial,
      });
      updateTask(v);
      localStorage.setItem("smartGroups.member", selected.id);
    } catch (e) {
      setFailure(String(e));
    } finally {
      setPending(false);
    }
  }

  async function cancel() {
    try {
      updateTask(await api.cancelSuggestGroups(project.id));
      setFailure("");
    } catch (e) {
      setFailure(String(e));
    }
  }

  return {
    available, setMember, agent, fast, active, all, setAll, setOnly, grain, setGrain,
    pending, loading, failed, partial, settings, elapsed, failure, existing, fixed,
    pool, count, range, generate, cancel, ...draft,
  };
}

function SmartGroupsAlerts({
  invalid,
  noMatch,
  errorText,
  onAllowNewGroups,
}: {
  invalid: boolean;
  noMatch: boolean;
  errorText: string;
  onAllowNewGroups: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {invalid && (
        <div role="alert">
          {L("组名不能为空或重复", "Group names must be unique and nonempty")}
        </div>
      )}
      {noMatch && (
        <div role="status">
          {L("当前已有分组中没有匹配项", "No existing groups match.")}
          <button type="button" className="sg-link" onClick={onAllowNewGroups}>
            {L("允许推荐新分组并重新生成", "Allow new groups and retry")}
          </button>
        </div>
      )}
      {errorText && <div role="alert">{errorText}</div>}
    </>
  );
}

function SmartGroupsBody({
  props,
  s,
  groups,
  titles,
  choices,
  updateRow,
}: {
  props: Props;
  s: ReturnType<typeof useSmartGroupsState>;
  groups: string[];
  titles: Map<string, string>;
  choices: { value: string; label: string }[];
  updateRow: (key: string, patch: Partial<Suggestion>) => void;
}) {
  if (props.task && !s.rows && (s.loading || s.failed)) {
    return (
      <SmartGroupsProgressView
        task={props.task}
        active={s.active}
        loading={s.loading}
        failed={s.failed}
        partial={s.partial}
        elapsed={s.elapsed}
        available={s.available}
        agent={s.agent}
        fast={s.fast}
        pending={s.pending}
        onSelectMember={s.setMember}
        onSwitchFast={() => void s.generate(s.fixed, s.fast)}
      />
    );
  }
  if (!s.rows) {
    return (
      <SmartGroupsConfigView
        project={props.project}
        count={s.count}
        poolLength={s.pool.length}
        all={s.all}
        setAll={s.setAll}
        setNoMatch={s.setNoMatch}
        available={s.available}
        agent={s.agent}
        fast={s.fast}
        onSelectMember={s.setMember}
        existing={s.existing}
        fixed={s.fixed}
        setOnly={s.setOnly}
        grain={s.grain}
        setGrain={s.setGrain}
        range={s.range}
        close={props.close}
        newTopic={props.newTopic}
        onOpenMemberSettings={props.onOpenMemberSettings}
      />
    );
  }
  return (
    <SmartGroupsPreviewView
      task={props.task}
      active={s.active}
      count={s.count}
      rows={s.rows}
      groups={groups}
      expanded={s.expanded}
      existing={s.existing}
      names={s.names}
      titles={titles}
      choices={choices}
      setExpanded={s.setExpanded}
      setNames={s.setNames}
      setRows={s.setRows}
      onUpdateRow={updateRow}
    />
  );
}

function computeSmartGroupsPreview(s: ReturnType<typeof useSmartGroupsState>) {
  const groups = [...new Set([...s.order, ...(s.rows ?? []).map((r) => r.groupName)])].filter(
    (n) => s.rows?.some((r) => r.groupName === n),
  );
  const { invalid, choices } = previewNames(
    groups,
    s.existing,
    s.names,
    s.fixed ? undefined : s.other,
  );
  const changes = previewChanges(s.rows ?? [], s.names, s.existing);
  const titles = new Map(s.pool.map((t) => [t.id, getTopicDisplayTitle(t.title)]));
  return { groups, invalid, choices, changes, titles };
}

export function SmartGroups(props: Props) {
  const { task, updateTask, onOpenMemberSettings, close, apply, busy, error } = props;
  const { L } = useI18n();
  const s = useSmartGroupsState(props);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (s.loading) closeButton.current?.focus();
  }, [s.loading]);

  const { groups, invalid, choices, changes, titles } = computeSmartGroupsPreview(s);
  const updateRow = (key: string, patch: Partial<Suggestion>) =>
    s.setRows((prev) => prev?.map((r) => (r.topicId === key ? { ...r, ...patch } : r)));

  return createPortal(
    <div
      className="modal-backdrop sg-mask"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <section role="dialog" aria-modal="true" aria-labelledby="sg-title" className="modal sg">
        <header>
          <h3 id="sg-title">
            {s.rows ? L("分组建议", "Group suggestions") : L("智能分组", "Smart groups")}
          </h3>
          <button
            type="button"
            ref={closeButton}
            autoFocus
            disabled={busy}
            onClick={close}
            aria-label={L("关闭", "Close")}
          >
            <X size={16} />
          </button>
        </header>
        <SmartGroupsBody
          props={props}
          s={s}
          groups={groups}
          titles={titles}
          choices={choices}
          updateRow={updateRow}
        />
        <SmartGroupsAlerts
          invalid={invalid}
          noMatch={s.noMatch}
          errorText={s.rows ? error : s.failure}
          onAllowNewGroups={() => {
            s.setOnly(false);
            void s.generate(false);
          }}
        />
        <SmartGroupsFooter
          rows={s.rows}
          changes={changes}
          busy={busy}
          invalid={invalid}
          error={error}
          partial={s.partial}
          loading={s.loading}
          failed={s.failed}
          task={task}
          agent={s.agent}
          fast={s.fast}
          active={s.active}
          pending={s.pending}
          settings={s.settings}
          fixed={s.fixed}
          count={s.count}
          failure={s.failure}
          onBackFromPreview={() => {
            s.setRows(undefined);
            if (!s.partial) updateTask();
          }}
          onApply={apply}
          onCancel={() => void s.cancel()}
          onClose={close}
          onClearTask={() => updateTask()}
          onPreviewTask={s.preview}
          onGenerate={(ex, sel) => void s.generate(ex, sel)}
          onOpenMemberSettings={onOpenMemberSettings}
        />
      </section>
    </div>,
    document.body,
  );
}
