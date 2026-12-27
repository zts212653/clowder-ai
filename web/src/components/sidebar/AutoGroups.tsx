import { useEffect, useState } from "react";
import { ApiError, api, subscribeGlobalEvents, type Agent, type Project } from "../../lib/api";
import { useI18n } from "../../lib/i18n";

type Config = Awaited<ReturnType<typeof api.autoGroups>>;

export function AutoGroups({ project, agent, available, configure }: {
  project: Project;
  agent?: Agent;
  available: Agent[];
  configure: (id?: string) => void;
}) {
  const { L } = useI18n();
  const [config, setConfig] = useState<Config>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [name, setName] = useState("");
  const id = project.id;

  useEffect(() => {
    let current = true;
    let request = 0;
    function load() {
      const seq = ++request;
      api.autoGroups(id).then((value) => {
        if (current && seq === request) {
          setConfig(value);
          setError("");
        }
      }).catch((e) => {
        if (current && seq === request) setError(e instanceof Error ? e.message : String(e));
      });
    }
    load();
    const off = subscribeGlobalEvents({ onProjectsChanged: load });
    return () => { current = false; off(); };
  }, [id, retry]);

  async function save(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      setConfig(await api.autoGroups(id, { enabled, agentId: enabled ? agent?.id : "" }));
    } catch (e) {
      setError(e instanceof ApiError && e.code === "effort" ? reasons.effort : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    setBusy(true);
    setError("");
    try {
      await api.changeGroups(id, "POST", { name: name.trim() });
      setName("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const enabled = !!config?.enabled;
  const bound = available.find((a) => a.id === config?.agentId);
  const reasons: Record<string, string> = {
    manual_pending: L("上次有手动建议待处理，已跳过自动归组。", "Skipped while manual suggestions were pending."),
    effort: L("当前模型没有可用轻量档，请切换成员。", "No light effort available. Switch members."),
    auth_or_quota: L("请检查成员登录状态与可用额度。", "Check member sign-in and quota."),
    context_overflow: L("上次自动归组超出上下文上限，已跳过。", "Auto-grouping skipped because the context limit was exceeded."),
    agent_unavailable: L("当前成员或模型不可用。", "Member or model unavailable."),
    timeout: L("上次自动归组等待超时，已跳过。", "Auto-grouping skipped after waiting too long."),
    network: L("上次自动归组连接中断，已跳过。", "Auto-grouping skipped because the connection was interrupted."),
  };
  const reason = reasons[bound ? config?.lastErrorCode ?? "" : "agent_unavailable"]
    ?? L("上次未能自动归组，请检查成员设置。", "Auto-grouping skipped. Check member settings.");
  const title = L("新会话自动归组", "Auto-group new topics");
  const empty = !project.topicGroups?.length;
  return (
    <div className="sg-auto">
      <div className="sg-line">
        <b>{title}</b>
        <button type="button" role="switch" aria-label={title} aria-checked={enabled}
          className={"toggle-switch" + (enabled ? " is-on" : "")}
          disabled={busy || !config || (!enabled && (empty || !agent))}
          onClick={() => void save(!enabled)} />
      </div>
      <small>{L("首次回复成功后只归入已有分组，未匹配的保持未分组。使用所选成员的额度。",
        "After the first successful reply, only existing groups are used. Unmatched topics stay ungrouped. Uses member quota.")}</small>
      {empty && <form className="sg-line" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <input aria-label={L("分组名称", "Group name")} placeholder={L("分组名称", "Group name")}
          value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={busy || !name.trim()} className="sg-link">{L("新建分组", "New group")}</button>
      </form>}
      {enabled && <div className="sg-line">
        <small>{L("自动归组成员 · ", "Auto-group member · ")}{bound?.displayName || bound?.name || L("不可用", "Unavailable")}</small>
        {agent && agent.id !== config?.agentId &&
          <button type="button" className="sg-link" disabled={busy} onClick={() => void save(true)}>
            {L("改用 ", "Switch to ")}{agent.displayName || agent.name}
          </button>}
      </div>}
      {enabled && (config?.lastErrorCode || !bound) && <>
        <small>{reason}</small>
        {(!bound || config?.lastErrorCode !== "manual_pending") && <button type="button" className="sg-link" onClick={() => configure(config?.agentId)}>{L("配置成员", "Configure member")}</button>}
      </>}
      {error && <div role="alert">{error}
        {!config && <button type="button" className="sg-link" onClick={() => setRetry(retry + 1)}>{L("重试", "Retry")}</button>}
      </div>}
    </div>
  );
}
