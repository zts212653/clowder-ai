import { useMemo } from "react";
import { ArrowUpRight, MessageSquare, User } from "lucide-react";
import type { Agent, EvolutionEvidenceDetail } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../ui/AgentAvatar";

function formatEvidenceTime(iso?: string): string {
  const ts = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts), p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function EvolutionEvidenceList({ details, agents, onJump }: { details: EvolutionEvidenceDetail[]; agents: Agent[]; onJump?: (tid: string, mid?: string) => void }) {
  const { L } = useI18n();
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  if (details.length === 0) return null;
  return (
    <div className="evo-section">
      <div className="evo-section-head"><span>{L("更新依据", "Evidence")} · {details.length}</span></div>
      <div className="evo-ev-list">
        {details.map((ev) => {
          const agent = ev.agentId ? agentMap.get(ev.agentId) : undefined;
          return (
            <div key={ev.messageId} className="evo-ev-item">
              <div className="evo-ev-top">
                {agent ? <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />
                  : <span className="evo-ev-avatar-fallback" aria-hidden="true">{ev.senderType === "user" ? <User size={11} /> : <MessageSquare size={11} />}</span>}
                <span className="evo-ev-sender">{ev.missing ? L("未知消息", "Unavailable message") : ev.senderName || (ev.senderType === "user" ? L("你", "You") : L("系统", "System"))}</span>
                {ev.topicTitle && <span className="evo-ev-topic">{ev.topicTitle}</span>}
                {ev.createdAt && <span className="evo-ev-time">{formatEvidenceTime(ev.createdAt)}</span>}
              </div>
              {ev.missing ? <div className="evo-ev-missing">{L("原消息不可见或已删除", "Original message is unavailable or deleted")}</div> : (
                <>
                  {ev.snippet && <div className="evo-ev-snippet">{ev.snippet}</div>}
                  {ev.topicId && onJump && (
                    <div className="evo-ev-actions">
                      <button type="button" className="evo-link-btn" onClick={() => onJump(ev.topicId!, ev.messageId)}>{L("跳转原消息", "Jump to message")} <ArrowUpRight size={12} /></button>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
