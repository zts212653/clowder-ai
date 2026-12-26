import { AutoGroups } from "./AutoGroups";
import { ChevronRight, Trash2 } from "lucide-react";
import type { Agent, GroupChanges, Project, SuggestTask } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  elapsedClock,
  needsAutoDowngrade,
  lightMember,
  previewChanges,
  type Grain,
  type Suggestion,
} from "../../lib/smartGroups";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { SelectField } from "../../ui/SelectField";

const STAGES = ["preparing", "starting_member", "generating", "merging"] as const;

export function SmartGroupsAgentPicker({
  available,
  agent,
  onSelect,
}: {
  available: Agent[];
  agent: Agent | undefined;
  onSelect: (id: string) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="sg-agents">
      {available.map((a) => (
        <button
          type="button"
          key={a.id}
          aria-pressed={agent === a}
          onClick={() => onSelect(a.id)}
        >
          <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
          {a.displayName || a.name}
          {lightMember(a) && <small className="sg-fast">{L("快", "Fast")}</small>}
        </button>
      ))}
    </div>
  );
}

function getSmartGroupErrorMessage(
  errorCode: string | undefined,
  L: (zh: string, en: string) => string,
) {
  const messages: Record<string, string> = {
    timeout: L("等待响应超时，可重试或改用更快成员", "Response timed out. Retry or switch to a faster member."),
    auth_or_quota: L("请检查成员登录状态与可用额度", "Check member sign-in and quota."),
    context_overflow: L("归组内容超出上下文上限，请减少话题后重试", "Context limit exceeded. Retry with fewer topics."),
    agent_unavailable: L("当前成员或模型不可用", "Member or model unavailable."),
    network: L("连接暂时中断，请重试", "Connection interrupted. Please retry."),
    parse_failed: L("建议格式无效，请重试", "Invalid suggestions. Please retry."),
    runner_error: L("成员运行失败，请重试或更换成员", "Member failed. Retry or switch members."),
  };
  return messages[errorCode ?? ""] ?? messages.runner_error;
}

interface SmartGroupsProgressViewProps {
  task: SuggestTask;
  active: Agent | undefined;
  loading: boolean;
  failed: boolean;
  partial: boolean;
  elapsed: number;
  available: Agent[];
  agent: Agent | undefined;
  fast: Agent | undefined;
  pending: boolean;
  onSelectMember: (id: string) => void;
  onSwitchFast: () => void;
}

export function SmartGroupsProgressView({
  task,
  active,
  loading,
  failed,
  partial,
  elapsed,
  available,
  agent,
  fast,
  pending,
  onSelectMember,
  onSwitchFast,
}: SmartGroupsProgressViewProps) {
  const { L } = useI18n();
  const labels = [
    L("准备候选", "Preparing"),
    L("连接成员", "Connecting"),
    L("模型生成", "Generating"),
    L("校验合并", "Validating"),
  ];
  const remaining = (task.estimatedRemainingMs ?? 0) - (elapsed - (task.elapsedMs ?? 0));
  const stageIdx = STAGES.indexOf(task.stage as (typeof STAGES)[number]);

  return (
    <div className="sg-config">
      <div className={"sg-progress" + (partial ? " sg-partial" : failed ? " sg-failed" : "")}>
        <div className="sg-line">
          {active && <AgentAvatar agent={active} size={AVATAR_SIZE.control} />}{" "}
          {active?.displayName || active?.name || task.agentId}
          {loading && <span className="dot is-breathing" />}
          {task.totalBatches > 0 && (
            <small>
              {L("第", "Batch")} {Math.min(task.totalBatches, task.completedBatches + 1)} /{" "}
              {task.totalBatches} {L("批", "")}
            </small>
          )}
        </div>
        <strong>{failed ? getSmartGroupErrorMessage(task.errorCode, L) : labels[stageIdx]}</strong>
        <div>
          {L("已处理", "Processed")} {task.processedTopics} / {task.totalTopics} {L("条", "topics")}
        </div>
        {task.status !== "error" && (
          <div className="sg-meter">
            <div style={{ width: (100 * task.processedTopics) / task.totalTopics + "%" }} />
          </div>
        )}
        <div className="sg-line">
          {L("已用", "Elapsed")} {elapsedClock(elapsed)}
          {loading && task.totalBatches > 1 && (
            <small>
              {task.estimatedRemainingMs == null && task.completedBatches === 0
                ? L("首批完成后估算剩余时间", "Estimate after first batch")
                : remaining > 0
                  ? L("预计还需约 ", "About ") + Math.ceil(remaining / 1000) + "s"
                  : L("正在等待本批返回…", "Waiting for this batch…")}
            </small>
          )}
        </div>
        {loading && (
          <div className="sg-steps">
            {labels.map((lbl, i) => (
              <span key={lbl} data-past={i < stageIdx} aria-current={task.stage === STAGES[i]}>
                {lbl}
              </span>
            ))}
          </div>
        )}
        {loading && elapsed >= 60_000 && (
          <small>
            {L(
              "当前模型响应较慢，仍在等待返回。可点「后台继续」先忙别的，或随时取消。",
              "This model is taking longer than usual. You can continue in background or cancel anytime.",
            )}
            {fast && fast.id !== task.agentId && !(active && lightMember(active)) && (
              <>
                {" "}
                <button type="button" className="sg-link" disabled={pending} onClick={onSwitchFast}>
                  {L("改用 ", "Switch to ")}
                  {fast.displayName || fast.name}
                </button>
              </>
            )}
          </small>
        )}
        {failed && (
          <details>
            <summary>{L("技术详情", "Details")}</summary>
            {task.errorCode} · {task.errorDetail}
          </details>
        )}
      </div>
      {failed && available.length > 0 && (
        <>
          <small>{L("切换其他成员", "Switch members")}</small>
          <SmartGroupsAgentPicker available={available} agent={agent} onSelect={onSelectMember} />
        </>
      )}
    </div>
  );
}

function SmartGroupsConfigDetailControls({
  existing,
  fixed,
  setNoMatch,
  setOnly,
  grain,
  setGrain,
  range,
}: {
  existing: string[];
  fixed: boolean;
  setNoMatch: (v: boolean) => void;
  setOnly: (v: boolean) => void;
  grain: Grain;
  setGrain: (g: Grain) => void;
  range: number[];
}) {
  const { L } = useI18n();
  return (
    <>
      {!!existing.length &&
        [false, true].map((v) => (
          <label key={String(v)}>
            <input
              type="radio"
              name="sg-mode"
              checked={v === fixed}
              onChange={() => {
                setNoMatch(false);
                setOnly(v);
              }}
            />
            {v
              ? L("仅归入已有分组", "Existing groups only")
              : L(
                  "优先已有分组，按需补充",
                  "Prefer existing groups and add as needed",
                )}
          </label>
        ))}
      <b>{L("分组粒度", "Grouping detail")}</b>
      <div className="sg-options">
        {(["auto", "compact", "detailed"] as const).map((g, i) => (
          <button
            type="button"
            key={g}
            aria-pressed={grain === g}
            onClick={() => setGrain(g)}
          >
            {[L("自动", "Auto"), L("精简", "Compact"), L("细致", "Detailed")][i]}
          </button>
        ))}
      </div>
      <small>
        {L("建议", "Target")} {[...new Set(range)].join("–")}{" "}
        {fixed
          ? L("组，仅使用已有分组。", "groups. Existing groups only.")
          : L(
              "组，零散会话可归入「其他」。",
              "groups. Miscellaneous topics can go in Other.",
            )}
        <br />
        {L(
          "仅使用标题和分组信息，确认后才会移动。",
          "Only titles and groups are used. Moves require confirmation.",
        )}
      </small>
    </>
  );
}

interface SmartGroupsConfigViewProps {
  project: Project;
  count: number;
  poolLength: number;
  all: boolean;
  setAll: (v: boolean) => void;
  setNoMatch: (v: boolean) => void;
  available: Agent[];
  agent: Agent | undefined;
  fast: Agent | undefined;
  onSelectMember: (id: string) => void;
  existing: string[];
  fixed: boolean;
  setOnly: (v: boolean) => void;
  grain: Grain;
  setGrain: (g: Grain) => void;
  range: number[];
  close: () => void;
  newTopic: () => void;
  onOpenMemberSettings: (id?: string) => void;
}

export function SmartGroupsConfigView(props: SmartGroupsConfigViewProps) {
  const { project, count, poolLength, all, setAll, setNoMatch, available, agent, fast } = props;
  const { onSelectMember, close, newTopic, onOpenMemberSettings } = props;
  const { L } = useI18n();
  return (
    <div className="sg-config">
      <div>
        {project.name} · {count} {L("条待整理", "topics")}
      </div>
      <b>{L("执行成员", "Member")}</b>
      {available.length ? (
        <>
          <SmartGroupsAgentPicker available={available} agent={agent} onSelect={onSelectMember} />
          {agent && needsAutoDowngrade(agent) && (
            <small>
              {L("自动归组将尝试使用轻量档。", "Auto-grouping will try a lower effort.")}
              {fast && <button type="button" className="sg-link" onClick={() => onSelectMember(fast.id)}>
                {L("切换为 ", "Switch to ")}{fast.displayName || fast.name}
              </button>}
            </small>
          )}
          {count > 40 && (
            <small>
              {L("将分 ", "Split into ")}
              {Math.ceil(count / 40)}
              {L(" 批整理，可随时取消", " batches. Cancel anytime.")}
            </small>
          )}
        </>
      ) : (
        <div>
          {L("没有可用成员", "No available members")}{" "}
          <button
            type="button"
            className="sg-link"
            onClick={() => {
              close();
              onOpenMemberSettings();
            }}
          >
            {L("设置团队成员与账号", "Set up members and accounts")}
          </button>
        </div>
      )}
      <AutoGroups project={project} agent={agent} available={available}
        configure={(id) => { close(); onOpenMemberSettings(id); }} />
      <b>{L("手动整理", "Manual grouping")}</b>
      <div className="sg-options">
        {[false, true].map((v) => (
          <button
            type="button"
            key={String(v)}
            aria-pressed={v === all}
            onClick={() => {
              setNoMatch(false);
              setAll(v);
            }}
          >
            {v ? L("全部会话", "All topics") : L("仅未分组", "Ungrouped")}
          </button>
        ))}
      </div>
      {!count ? (
        <button
          type="button"
          className="sg-link"
          onClick={() => {
            if (poolLength) setAll(true);
            else {
              close();
              newTopic();
            }
          }}
        >
          {poolLength ? L("改看全部会话", "Show all topics") : L("新建话题", "New topic")}
        </button>
      ) : (
        <>
          <SmartGroupsConfigDetailControls
            existing={props.existing}
            fixed={props.fixed}
            setNoMatch={setNoMatch}
            setOnly={props.setOnly}
            grain={props.grain}
            setGrain={props.setGrain}
            range={props.range}
          />
        </>
      )}
    </div>
  );
}

interface SmartGroupsPreviewGroupProps {
  groupKey: string;
  list: Suggestion[];
  expanded: boolean;
  existing: string[];
  names: Map<string, string>;
  titles: Map<string, string>;
  choices: { value: string; label: string }[];
  onToggleExpand: () => void;
  onToggleGroupChecked: (checked: boolean) => void;
  onRenameGroup: (value: string) => void;
  onRemoveGroup: () => void;
  onUpdateRow: (topicId: string, patch: Partial<Suggestion>) => void;
}

function SmartGroupsPreviewGroup({
  groupKey,
  list,
  expanded,
  existing,
  names,
  titles,
  choices,
  onToggleExpand,
  onToggleGroupChecked,
  onRenameGroup,
  onRemoveGroup,
  onUpdateRow,
}: SmartGroupsPreviewGroupProps) {
  const { L } = useI18n();
  const checked = list.every((r) => r.selected);
  const label = names.get(groupKey) ?? groupKey;

  return (
    <div>
      <div className="sg-head">
        <button type="button" aria-expanded={expanded} aria-label={label} onClick={onToggleExpand}>
          <ChevronRight size={15} />
        </button>
        <input
          type="checkbox"
          aria-label={label}
          checked={checked}
          ref={(el) => {
            if (el) el.indeterminate = !checked && list.some((r) => r.selected);
          }}
          onChange={() => onToggleGroupChecked(!checked)}
        />
        {existing.includes(groupKey) ? (
          <strong>{groupKey}</strong>
        ) : (
          <>
            <input
              aria-label={L("建议组名", "Suggested name")}
              maxLength={60}
              value={label}
              onChange={(e) => onRenameGroup(e.target.value)}
            />
            <small>{L("新建", "New")}</small>
          </>
        )}
        <small>{list.length}</small>
        <button type="button" aria-label={L("删除建议", "Remove suggestion")} onClick={onRemoveGroup}>
          <Trash2 size={14} />
        </button>
      </div>
      {expanded &&
        list.map((r) => (
          <div className="sg-topic" key={r.topicId}>
            <label>
              <input
                type="checkbox"
                checked={r.selected}
                onChange={() => onUpdateRow(r.topicId, { selected: !r.selected })}
              />
              <span>{titles.get(r.topicId) ?? r.topicId}</span>
            </label>
            <SelectField
              variant="field"
              ariaLabel={L("改派分组", "Change group")}
              value={r.selected ? groupKey : ""}
              onChange={(value) =>
                onUpdateRow(r.topicId, { selected: !!value, groupName: value || groupKey })
              }
              options={[
                {
                  value: "",
                  label: r.expectedGroupName
                    ? L("保持原分组", "Keep original")
                    : L("保持未分组", "Keep ungrouped"),
                },
                ...choices,
              ]}
            />
          </div>
        ))}
    </div>
  );
}

export function SmartGroupsPreviewView({
  task,
  active,
  count,
  rows,
  groups,
  expanded,
  existing,
  names,
  titles,
  choices,
  setExpanded,
  setNames,
  setRows,
  onUpdateRow,
}: {
  task?: SuggestTask;
  active: Agent | undefined;
  count: number;
  rows: Suggestion[];
  groups: string[];
  expanded: string;
  existing: string[];
  names: Map<string, string>;
  titles: Map<string, string>;
  choices: { value: string; label: string }[];
  setExpanded: (key: string) => void;
  setNames: (next: Map<string, string>) => void;
  setRows: (next: Suggestion[]) => void;
  onUpdateRow: (topicId: string, patch: Partial<Suggestion>) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="sg-preview">
      {task && (
        <small>
          {active?.displayName || task.agentId} · {elapsedClock(task.elapsedMs)}
        </small>
      )}
      {count > rows.length && (
        <small>
          {count - rows.length} {L("条会话将保持原状", "topics will stay unchanged")}
        </small>
      )}
      {groups.map((key) => (
        <SmartGroupsPreviewGroup
          key={key}
          groupKey={key}
          list={rows.filter((r) => r.groupName === key)}
          expanded={expanded === key}
          existing={existing}
          names={names}
          titles={titles}
          choices={choices}
          onToggleExpand={() => setExpanded(expanded === key ? "" : key)}
          onToggleGroupChecked={(nextChecked) =>
            setRows(rows.map((r) => (r.groupName === key ? { ...r, selected: nextChecked } : r)))
          }
          onRenameGroup={(val) => setNames(new Map(names).set(key, val))}
          onRemoveGroup={() => setRows(rows.filter((r) => r.groupName !== key))}
          onUpdateRow={onUpdateRow}
        />
      ))}
      {!groups.length &&
        L("没有剩余建议，可返回修改。", "No suggestions left. Go back to adjust.")}
    </div>
  );
}

function SmartGroupsFailedFooter({
  task,
  partial,
  agent,
  fast,
  active,
  pending,
  settings,
  fixed,
  onClearTask,
  onPreviewTask,
  onGenerate,
  onClose,
  onOpenMemberSettings,
}: {
  task: SuggestTask;
  partial: boolean;
  agent: Agent | undefined;
  fast: Agent | undefined;
  active: Agent | undefined;
  pending: boolean;
  settings: boolean;
  fixed: boolean;
  onClearTask: () => void;
  onPreviewTask: (task: SuggestTask) => void;
  onGenerate: (existingOnly?: boolean, selected?: Agent) => void;
  onClose: () => void;
  onOpenMemberSettings: (id?: string) => void;
}) {
  const { L } = useI18n();
  return (
    <footer>
      <button type="button" onClick={onClearTask}>
        {L("返回修改", "Back")}
      </button>
      {partial && !!task.assignments.length && (
        <button type="button" onClick={() => onPreviewTask(task)}>
          {L("预览建议 ", "Preview ")}
          {task.assignments.length}
          {L(" 条", " topics")}
        </button>
      )}
      {agent && (
        <button
          type="button"
          disabled={pending}
          className={settings ? "" : "sg-primary"}
          onClick={() => onGenerate()}
        >
          {partial
            ? L("继续补跑剩余 ", "Resume ") +
              (task.totalTopics - task.processedTopics) +
              L(" 条", " topics")
            : agent.id === task.agentId
              ? L("原成员重试", "Retry")
              : L("换成员重试", "Retry with selected member")}
        </button>
      )}
      {fast && agent !== fast && !partial && (
        <button type="button" disabled={pending} onClick={() => onGenerate(fixed, fast)}>
          {L("切更快成员重试", "Retry with faster member")}
        </button>
      )}
      {settings && (
        <button
          type="button"
          className="sg-primary"
          onClick={() => {
            onClose();
            onOpenMemberSettings(active?.id);
          }}
        >
          {L("前往成员与账号设置", "Members and accounts")}
        </button>
      )}
    </footer>
  );
}

export function SmartGroupsFooter(props: {
  rows: Suggestion[] | undefined;
  changes: ReturnType<typeof previewChanges>;
  busy: boolean;
  invalid: boolean;
  error: string;
  partial: boolean;
  loading: boolean;
  failed: boolean;
  task?: SuggestTask;
  agent: Agent | undefined;
  fast: Agent | undefined;
  active: Agent | undefined;
  pending: boolean;
  settings: boolean;
  fixed: boolean;
  count: number;
  failure: string;
  onBackFromPreview: () => void;
  onApply: (changes: GroupChanges) => void;
  onCancel: () => void;
  onClose: () => void;
  onClearTask: () => void;
  onPreviewTask: (task: SuggestTask) => void;
  onGenerate: (existingOnly?: boolean, selected?: Agent) => void;
  onOpenMemberSettings: (id?: string) => void;
}) {
  const { rows, changes, busy, invalid, error, loading, failed, task, agent, pending, count, failure } = props;
  const { L } = useI18n();
  if (rows) {
    return (
      <footer>
        <small>
          {changes.assignments.length} {L("条 · 新建", "moves · new")}{" "}
          {changes.addGroups.length} {L("组", "groups")}
        </small>
        <button type="button" disabled={busy} onClick={props.onBackFromPreview}>
          {L("返回修改", "Back")}
        </button>
        <button
          type="button"
          className="sg-primary"
          disabled={busy || invalid || !changes.assignments.length}
          onClick={() => props.onApply(changes)}
        >
          {error ? L("重试", "Retry") : L("确认应用", "Apply")}
        </button>
      </footer>
    );
  }
  if (loading) {
    return (
      <footer>
        <button type="button" disabled={pending} onClick={props.onCancel}>
          {L("取消整理", "Cancel grouping")}
        </button>
        <button type="button" className="sg-primary" onClick={props.onClose}>
          {L("后台继续", "Continue in background")}
        </button>
      </footer>
    );
  }
  if (failed && task) {
    return (
      <SmartGroupsFailedFooter
        task={task}
        partial={props.partial}
        agent={agent}
        fast={props.fast}
        active={props.active}
        pending={pending}
        settings={props.settings}
        fixed={props.fixed}
        onClearTask={props.onClearTask}
        onPreviewTask={props.onPreviewTask}
        onGenerate={props.onGenerate}
        onClose={props.onClose}
        onOpenMemberSettings={props.onOpenMemberSettings}
      />
    );
  }
  return (
    <footer>
      <button type="button" onClick={props.onClose}>
        {L("取消", "Cancel")}
      </button>
      <button
        type="button"
        className="sg-primary"
        disabled={pending || !agent || !count}
        onClick={() => props.onGenerate()}
      >
        {failure ? L("重试", "Retry") : L("生成建议", "Generate suggestions")}
      </button>
    </footer>
  );
}
