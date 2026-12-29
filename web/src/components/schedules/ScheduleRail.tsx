import { BellOff } from "lucide-react";
import type { Agent, Schedule } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatCountdown, humanizeCron, statusDotClass, type DraftState } from "./scheduleUtils";

export interface ScheduleRailProps {
  draft: DraftState | null;
  schedules: Schedule[];
  selectedId: string;
  agentMap: Map<string, Agent>;
  onSelect: (s: Schedule) => void;
}

export function ScheduleRail({
  draft,
  schedules,
  selectedId,
  agentMap,
  onSelect,
}: ScheduleRailProps) {
  const { L, resolvedLocale } = useI18n();

  return (
    <aside className="sched-rail">
      <div className="sched-rail-list">
        {draft?.isNew && (
          <div className="sched-rail-item is-selected">
            <div className="sched-rail-top">
              <span className="sched-dot is-enabled" />
              <span className="sched-rail-name">
                {draft.name.trim() || L("未命名定时任务", "Untitled Schedule")}
              </span>
            </div>
            <div className="sched-rail-meta">
              <span>
                {humanizeCron(draft.cronExpr, resolvedLocale)}
                {L(" · 草稿", " · Draft")}
              </span>
            </div>
          </div>
        )}
        {schedules.map((s) => {
          const selected = !draft?.isNew && s.id === selectedId;
          const countdown = s.enabled
            ? formatCountdown(s.nextRunAt, resolvedLocale)
            : L("已暂停", "Paused");
          return (
            <div
              key={s.id}
              className={`sched-rail-item${selected ? " is-selected" : ""}${!s.enabled ? " is-paused" : ""}`}
              onClick={() => onSelect(s)}
            >
              <div className="sched-rail-top">
                {s.lastStatus === "running" ? (
                  <WorkingIndicator size={12} />
                ) : (
                  <span className={statusDotClass(s)} />
                )}
                <span className="sched-rail-name">{s.name}</span>
                {s.silent && (
                  <span className="sched-rail-silent" title={L("静默完工（出错或 @你 仍提醒）", "Silent on completion (errors & pings still alert)")}>
                    <BellOff size={11} aria-hidden="true" />
                  </span>
                )}
              </div>
              <div className="sched-rail-meta">
                <span>
                  {humanizeCron(s.cronExpr, resolvedLocale)}
                  {countdown ? ` · ${countdown}` : ""}
                </span>
                <span className="sched-rail-avatars">
                  {s.agentIds.map((aid) => {
                    const ag = agentMap.get(aid);
                    return ag ? <AgentAvatar key={aid} agent={ag} size={AVATAR_SIZE.compact} /> : null;
                  })}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
