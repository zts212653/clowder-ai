import { Check, Play, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type Agent, type Schedule } from "../../../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "../../../ui/AgentAvatar";

interface Props {
  agents: Agent[];
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
}

function ScheduleEditor({
  schedule,
  agents,
  L,
  showToast,
  onSaved,
  onDeleted,
  onCancel,
}: {
  schedule: Schedule | null;
  agents: Agent[];
  L: (zh: string, en: string) => string;
  showToast: (msg: string) => void;
  onSaved: () => void;
  onDeleted?: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(schedule?.name ?? "");
  const [cronExpr, setCronExpr] = useState(schedule?.cronExpr ?? "0 9 * * *");
  const [prompt, setPrompt] = useState(schedule?.prompt ?? "");
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [silent, setSilent] = useState(schedule?.silent ?? false);
  const [agentIds, setAgentIds] = useState<string[]>(schedule?.agentIds ?? []);
  const [saving, setSaving] = useState(false);

  const toggleAgent = (id: string) => {
    setAgentIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleSave = async () => {
    if (saving) return;
    if (!name.trim() || !cronExpr.trim() || !prompt.trim()) {
      showToast(L("名称、Cron 和指令不能为空", "Name, cron, and prompt are required"));
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        cronExpr: cronExpr.trim(),
        prompt: prompt.trim(),
        enabled,
        silent,
        agentIds,
      };
      if (schedule) {
        await api.updateSchedule(schedule.id, payload);
        showToast(L("定时任务已更新", "Schedule updated"));
      } else {
        await api.createSchedule(payload);
        showToast(L("已创建定时任务", "Schedule created"));
      }
      onSaved();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("保存失败", "Save failed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!schedule || saving) return;
    setSaving(true);
    try {
      await api.deleteSchedule(schedule.id);
      showToast(L("已删除定时任务", "Schedule deleted"));
      onDeleted?.();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("删除失败", "Delete failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="m-wb-pad">
      <div className="m-bs-group m-wb-card">
        <label className="m-form-field">
          <span className="m-form-label">{L("任务名称", "Name")}</span>
          <input
            type="text"
            className="m-form-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={L("例如：晨间待办与进度汇总", "e.g. Morning standup summary")}
          />
        </label>

        <label className="m-form-field">
          <span className="m-form-label">{L("Cron 表达式（5 段）", "Cron expression")}</span>
          <input
            type="text"
            className="m-form-input"
            value={cronExpr}
            onChange={(e) => setCronExpr(e.target.value)}
            placeholder="0 9 * * *"
          />
        </label>

        <label className="m-form-field">
          <span className="m-form-label">{L("执行指令", "Prompt")}</span>
          <textarea
            className="m-wb-textarea"
            rows={5}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={L("到点后发给成员的明确指令…", "Instructions sent when triggered…")}
          />
        </label>

        {agents.length > 0 && (
          <div className="m-form-field">
            <span className="m-form-label">{L("指定成员（留空走默认）", "Target members")}</span>
            <div className="m-wb-avatar-pick">
              {agents.map((a) => {
                const active = agentIds.includes(a.id);
                return (
                  <button
                    key={a.id}
                    type="button"
                    className={`m-wb-avatar-btn${active ? " is-picked" : ""}`}
                    onClick={() => toggleAgent(a.id)}
                  >
                    <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                    <span>{a.displayName}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {[
          { label: L("启用该定时任务", "Enable schedule"), aria: L("切换启用", "Toggle enabled"), value: enabled, toggle: () => setEnabled((v) => !v) },
          { label: L("静默完工（出错或 @你 仍提醒）", "Silent on completion"), aria: L("切换静默完工", "Toggle silent on completion"), value: silent, toggle: () => setSilent((v) => !v) },
        ].map((row) => (
          <div key={row.aria} className="m-wb-toggle-row">
            <span>{row.label}</span>
            <button type="button" className={`m-wb-switch${row.value ? " is-on" : ""}`} onClick={row.toggle} aria-label={row.aria} />
          </div>
        ))}

        {schedule?.checkCmd && (
          <div className="m-wb-sub">
            {L(
              "该任务带有本机条件脚本（为安全起见，修改条件脚本请在电脑端操作）。",
              "This schedule has a local check script (editable on desktop only).",
            )}
          </div>
        )}

        <div className="m-wb-actions">
          {schedule ? (
            <button
              type="button"
              className="btn subtle btn-sm m-wb-danger-txt"
              disabled={saving}
              onClick={() => void handleDelete()}
            >
              <Trash2 size={13} />
              <span>{L("删除", "Delete")}</span>
            </button>
          ) : (
            <span />
          )}
          <div className="m-wb-actions-r">
            <button type="button" className="btn subtle btn-sm" onClick={onCancel}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              <Check size={13} />
              <span>{saving ? L("保存中…", "Saving…") : L("保存", "Save")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MobileSchedulesPage({ agents, L, showToast }: Props) {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [busyId, setBusyId] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listSchedules();
      setSchedules(res.schedules ?? []);
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("加载定时任务失败", "Failed to load schedules"));
    } finally {
      setLoading(false);
    }
  }, [L, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (s: Schedule) => {
    if (busyId) return;
    setBusyId(s.id);
    try {
      const updated = await api.updateSchedule(s.id, { enabled: !s.enabled });
      setSchedules((prev) => prev.map((x) => (x.id === s.id ? updated : x)));
      showToast(updated.enabled ? L(`已启用「${s.name}」`, `Enabled "${s.name}"`) : L(`已暂停「${s.name}」`, `Paused "${s.name}"`));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("切换失败", "Toggle failed"));
    } finally {
      setBusyId("");
    }
  };

  const handleRunNow = async (s: Schedule) => {
    if (busyId) return;
    setBusyId(s.id);
    try {
      await api.runScheduleNow(s.id);
      showToast(L(`已立即触发「${s.name}」`, `Triggered "${s.name}"`));
      void load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("触发失败", "Run failed"));
    } finally {
      setBusyId("");
    }
  };

  if (editing !== null) {
    return (
      <ScheduleEditor
        schedule={editing === "new" ? null : editing}
        agents={agents}
        L={L}
        showToast={showToast}
        onCancel={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          void load();
        }}
        onDeleted={() => {
          setEditing(null);
          void load();
        }}
      />
    );
  }

  return (
    <div className="m-wb-pad">
      <div className="m-wb-toolbar">
        <span className="m-wb-sub">{L(`共 ${schedules.length} 项定时任务`, `${schedules.length} schedules`)}</span>
        <button type="button" className="btn primary btn-sm" onClick={() => setEditing("new")}>
          <Plus size={13} />
          <span>{L("新建任务", "New")}</span>
        </button>
      </div>

      {loading && schedules.length === 0 ? (
        <div className="m-bs-empty">{L("加载定时任务中…", "Loading schedules…")}</div>
      ) : schedules.length === 0 ? (
        <div className="m-bs-empty">{L("暂无定时任务，点右上新建", "No schedules yet")}</div>
      ) : (
        <div className="m-bs-group">
          {schedules.map((s, idx) => (
            <div key={s.id}>
              {idx > 0 && <div className="m-bs-div m-bs-div-full" />}
              <div className="m-wb-sch-row">
                <button type="button" className="m-wb-sch-main" onClick={() => setEditing(s)}>
                  <span className="m-bs-row-title">{s.name}</span>
                  <span className="m-bs-row-sub">
                    {s.cronExpr}
                    {s.lastStatus ? ` · ${s.lastStatus}` : ""}
                  </span>
                </button>
                <button
                  type="button"
                  className="m-hdr-icon-btn"
                  disabled={busyId === s.id}
                  onClick={() => void handleRunNow(s)}
                  title={L("立即执行", "Run now")}
                  aria-label={L("立即执行", "Run now")}
                >
                  <Play size={14} />
                </button>
                <button
                  type="button"
                  className={`m-wb-switch${s.enabled ? " is-on" : ""}`}
                  disabled={busyId === s.id}
                  onClick={() => void handleToggle(s)}
                  aria-label={L("开关定时任务", "Toggle schedule")}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
