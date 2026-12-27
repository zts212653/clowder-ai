import { RefreshCw, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, type Agent, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentAvatar, AVATAR_SIZE } from "../../ui/AgentAvatar";

export function SceneRunning({ topics, agents, current, open }: {
  topics: Topic[];
  agents: Agent[];
  current: string;
  open: (id: string) => void;
}) {
  const { L } = useI18n();
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof api.runningTopics>>>();
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [posting, setPosting] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState<"all" | "sent" | "reading" | "error">();
  const busy = posting || notice === "reading";
  const activity = useMemo(() => topics.filter(t => t.status === "working" || t.activeAgentIds?.length)
    .map(t => [t.id, t.activeAgentIds, t.endlessMode].join(":")).sort().join("|"), [topics]);

  useEffect(() => {
    if (posting) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = await api.runningTopics(controller.signal);
        if (controller.signal.aborted) return;
        setRuns(next);
        setNotice(value => value === "reading" ? "sent" : value);
        setFailed(false);
        if (!Object.keys(next).length) { setConfirm(false); setNotice(undefined); }
      } catch {
        if (!controller.signal.aborted) {
          setFailed(true);
          setConfirm(false);
          setNotice(undefined);
        }
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [activity, refresh, posting]);

  async function stop(id?: string, agentId?: string, waiting = false) {
    setPosting(true);
    setConfirm(false);
    try {
      if (id && waiting) await api.updateTopic(id, { endlessMode: false });
      else if (id) await api.cancelTopic(id, { agentId, keepQueue: true, runningOnly: true });
      else await api.cancelAllRunning();
      if (!id) setRuns(undefined);
      setNotice(id ? "reading" : "all");
    } catch {
      setNotice("error");
    } finally {
      setRefresh(n => n + 1);
      setPosting(false);
    }
  }

  const entries = Object.entries(runs ?? {});
  const byId = useMemo(() => new Map(topics.map(t => [t.id, t])), [topics]);
  const members = useMemo(() => new Map(agents.map(a => [a.id, a])), [agents]);
  const reload = () => { setNotice(undefined); setRefresh(n => n + 1); };
  return (
    <>
      <div className="scene-subbar">
        <span className="scene-subbar-title">{L("所有项目", "All projects")}
          {runs && !failed && L(` · ${entries.length} 个话题`, ` · ${entries.length} topics`)}</span>
        <button className="scene-act-btn" aria-label={L("刷新", "Refresh")} title={L("刷新", "Refresh")} onClick={reload} disabled={busy}>
          <RefreshCw size={14} />
        </button>
      </div>
      <div className="scene-body scene-running">
        {failed ? <div className="scene-empty">{L("暂时无法读取运行情况", "Unable to load activity")}
          <button className="btn btn-sm ghost" onClick={reload}>{L("重新加载", "Retry")}</button>
        </div> : !runs ? <div className="scene-empty">{L("加载中…", "Loading…")}</div>
        : !entries.length ? <div className="scene-empty">{L("目前没有话题在运行", "No running topics")}</div>
        : entries.map(([id, run]) => {
          const topic = byId.get(id);
          const rows = Object.entries(run.members);
          const publicCount = rows.filter(([, ch]) => ch !== "dm").length;
          return (
            <section key={id}>
              <div className="run-line">
                <span>{topic?.projects.map(p => p.name).join(" / ") || L("未关联项目", "No project")}</span>
                {id === current && <small>{L("当前话题", "Current")}</small>}
                {rows.length > 1 && <button className="btn btn-sm danger-ghost" disabled={busy || confirm}
                  onClick={() => stop(id)}>{L("停话题", "Stop topic")}</button>}
              </div>
              <button className="run-title" onClick={() => open(id)}>
                {topic?.title || L("查看话题", "View topic")}
              </button>
              {rows.map(([agentId, channel]) => {
                const agent = members.get(agentId);
                const endless = channel !== "dm" && topic?.endlessMode &&
                  (topic.leadAgentId === agentId || publicCount === 1);
                return (
                  <div className="run-line" key={agentId}>
                    <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
                    <span>{agent?.displayName || agent?.name || L("未知成员", "Unknown")}</span>
                    {channel === "dm" && <small>{L("私聊", "DM")}</small>}
                    <button className="btn btn-sm danger-ghost" disabled={busy || confirm} onClick={() => stop(id, agentId)}>
                      <Square size={11} />{endless ? L("停并关续跑", "Stop + RSI") : L("停止", "Stop")}
                    </button>
                  </div>
                );
              })}
              {run.waiting && <div className="run-line">
                <span>{L("等待下一轮", "Waiting for next round")}</span>
                <button className="btn btn-sm danger-ghost" disabled={busy || confirm}
                  onClick={() => stop(id, undefined, true)}>{L("关闭续跑", "Stop RSI")}</button>
              </div>}
            </section>
          );
        })}
      </div>
      {!failed && entries.length > 0 && <div className="run-footer" aria-live="polite">
        {confirm ? <>
          <div>{L("停止所有项目正在运行的话题？以确认时为准，含当前话题和私聊。关闭相关公屏的 RSI 续跑，暂停待发消息，保留聊天记录。",
            "Stop all running topics at confirmation, including this topic and DMs? Public RSI stops, queued messages pause and history stays.")}</div>
          <button className="btn btn-sm ghost" onClick={() => setConfirm(false)}>{L("取消", "Cancel")}</button>
          <button className="btn btn-sm danger" onClick={() => stop()}>{L("确认全部停止", "Confirm stop all")}</button>
        </> : <>
          <span>{busy ? L("正在停止…", "Stopping…")
            : notice === "error" ? L("请求失败，请重试", "Request failed. Try again.")
            : notice === "all" ? L(`仍有 ${entries.length} 个话题在运行`, `${entries.length} still running`)
            : notice === "sent" ? L("已发送停止请求", "Stop requested") : null}</span>
          <button className="btn btn-sm danger" disabled={busy} onClick={() => setConfirm(true)}>
            <Square size={12} />{L("全部停止", "Stop all")}
          </button>
        </>}
      </div>}
    </>
  );
}
