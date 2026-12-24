import { useState, type FormEvent, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n";
import { SelectField } from "../../ui/SelectField";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import type { Agent, MemoryCreateRequest, MemoryItem, MemoryKind, MemoryScope, Project } from "../../lib/api";
import { agentName, errorText, isMemoryKind, MEMORY_KINDS, MEMORY_SCOPES } from "../../lib/memoryViewUtils";

export function MemoryStateBox(props: { error?: boolean; children: ReactNode }) {
  return <div className={`mem-state${props.error ? " is-error" : ""}`} role="status">{props.children}</div>;
}

export interface MemoryItemFormProps {
  onOpenMemberSettings?: () => void;
  item?: MemoryItem;
  agents: Agent[];
  projects: Project[];
  onSubmit: (body: MemoryCreateRequest) => Promise<void>;
  onCancel: () => void;
}

function MemoryAgentPicker({
  agents,
  agentId,
  busy,
  missingMembers,
  onAgentChange,
  onOpenMemberSettings,
}: {
  agents: Agent[];
  agentId: string;
  busy: boolean;
  missingMembers: boolean;
  onAgentChange: (v: string) => void;
  onOpenMemberSettings?: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="mem-avatar-pick" role="group" aria-label={L("选择成员", "Choose a member")}>
      {missingMembers ? (
        <>
          <span className="mem-note">{L("暂无成员可选", "No members available")}</span>
          <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
            {L("前往设置 → 团队成员", "Open Settings → Team members")}
          </button>
        </>
      ) : (
        agents.map((agent) => (
          <button
            key={agent.id}
            type="button"
            disabled={busy}
            title={agentName(agent)}
            className={`mem-avatar-btn${agentId === agent.id ? " is-selected" : ""}`}
            aria-label={agentName(agent)}
            aria-pressed={agentId === agent.id}
            onClick={() => onAgentChange(agent.id)}
          >
            <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
          </button>
        ))
      )}
    </div>
  );
}

interface MemoryFormMetaFieldsProps {
  editing: boolean;
  busy: boolean;
  kind: MemoryKind;
  scope: MemoryScope;
  projectId: string;
  agentId: string;
  agents: Agent[];
  projects: Project[];
  missingMembers: boolean;
  onKindChange: (v: MemoryKind) => void;
  onScopeChange: (v: MemoryScope) => void;
  onProjectChange: (v: string) => void;
  onAgentChange: (v: string) => void;
  onOpenMemberSettings?: () => void;
}

function MemoryFormMetaFields({
  editing, busy, kind, scope, projectId, agentId, agents, projects, missingMembers,
  onKindChange, onScopeChange, onProjectChange, onAgentChange, onOpenMemberSettings,
}: MemoryFormMetaFieldsProps) {
  const { L } = useI18n();
  return (
    <>
      <div className="mem-form-grid">
        <SelectField variant="field" fullWidth disabled={busy} ariaLabel={L("记忆类型", "Memory type")} value={kind} onChange={onKindChange} options={MEMORY_KINDS} />
        {!editing && (
          <SelectField variant="field" fullWidth disabled={busy} ariaLabel={L("记忆范围", "Memory scope")} value={scope} onChange={onScopeChange} options={MEMORY_SCOPES} />
        )}
        {!editing && scope === "project" && (
          <SelectField
            variant="field" fullWidth disabled={busy} ariaLabel={L("选择项目", "Choose a project")}
            value={projectId} onChange={onProjectChange}
            options={[{ value: "", label: L("选择项目…", "Choose a project…") }, ...projects.map((p) => ({ value: p.path, label: p.name }))]}
          />
        )}
      </div>
      {!editing && scope === "agent" && (
        <MemoryAgentPicker
          agents={agents} agentId={agentId} busy={busy} missingMembers={missingMembers}
          onAgentChange={onAgentChange} onOpenMemberSettings={onOpenMemberSettings}
        />
      )}
    </>
  );
}

export function MemoryItemForm({
  onOpenMemberSettings,
  item,
  agents,
  projects,
  onSubmit,
  onCancel,
}: MemoryItemFormProps) {
  const { L } = useI18n();
  const editing = Boolean(item);
  const [text, setText] = useState(item?.text ?? "");
  const [kind, setKind] = useState<MemoryKind>(isMemoryKind(item?.kind) ? item.kind : "fact");
  const [scope, setScope] = useState<MemoryScope>(
    item?.scope === "project" || item?.scope === "agent" ? item.scope : "global",
  );
  const [projectId, setProjectId] = useState(item?.projectId ?? "");
  const [agentId, setAgentId] = useState(item?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const missingMembers = !editing && scope === "agent" && !agents.length;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (missingMembers) return;
    const value = text.trim();
    if (!value) return setErr(L("记忆内容不能为空", "Enter a memory"));
    if (!editing && scope === "project" && !projectId) return setErr(L("请选择项目", "Choose a project"));
    if (!editing && scope === "agent" && !agentId) return setErr(L("请选择成员", "Choose a member"));
    setBusy(true);
    setErr(null);
    try {
      await onSubmit({
        text: value,
        kind,
        scope,
        projectId: scope === "project" ? projectId : "",
        agentId: scope === "agent" ? agentId : "",
      });
      setBusy(false);
      if (!editing) onCancel();
    } catch (e) {
      setErr(errorText(e));
      setBusy(false);
    }
  };

  return (
    <form className="mem-form" onSubmit={(e) => void submit(e)}>
      <textarea
        className="mem-textarea"
        rows={editing ? 4 : 3}
        value={text}
        disabled={busy}
        autoFocus={editing}
        placeholder={L("写下值得长期记住的内容…", "Write something worth remembering…")}
        aria-label={L("记忆内容", "Memory content")}
        onChange={(e) => {
          setText(e.target.value);
          setErr(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <MemoryFormMetaFields
        editing={editing}
        busy={busy}
        kind={kind}
        scope={scope}
        projectId={projectId}
        agentId={agentId}
        agents={agents}
        projects={projects}
        missingMembers={missingMembers}
        onKindChange={setKind}
        onScopeChange={setScope}
        onProjectChange={setProjectId}
        onAgentChange={setAgentId}
        onOpenMemberSettings={onOpenMemberSettings}
      />
      {err && <div className="mem-note is-err" role="alert">{err}</div>}
      <div className="mem-form-actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>
          {L("取消", "Cancel")}
        </button>
        <button type="submit" className="btn btn-sm primary" disabled={busy || missingMembers}>
          {busy ? L("保存中…", "Saving…") : editing ? L("保存修改", "Save changes") : L("保存记忆", "Save memory")}
        </button>
      </div>
    </form>
  );
}
