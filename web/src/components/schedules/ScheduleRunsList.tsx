import { ArrowUpRight } from "lucide-react";
import type { ScheduleRunSummary } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { formatDateTime } from "./scheduleUtils";

export interface ScheduleRunsListProps {
  runs: ScheduleRunSummary[];
  onJumpToTopic: (topicId: string, messageId?: string) => void;
}

export function ScheduleRunsList({ runs, onJumpToTopic }: ScheduleRunsListProps) {
  const { L } = useI18n();

  return (
    <div className="sched-runs">
      <div className="sched-runs-title">
        {L("最近触发（结果留在话题中）", "Recent Runs (output stays in topic)")}
      </div>
      {runs.length === 0 ? (
        <div className="sched-inset-hint">
          {L(
            "暂无触发记录，可点击右上角「立即跑一次」验证。",
            "No runs yet. Click “Run Now” above to test.",
          )}
        </div>
      ) : (
        runs.map((r) => (
          <div key={r.messageId} className="sched-run-row">
            {r.status === "running" ? (
              <WorkingIndicator dotSlot size={11} />
            ) : (
              <span
                className={`sched-dot${
                  r.status === "error"
                    ? " is-error"
                    : r.status === "interrupted"
                      ? " is-interrupted"
                      : " is-enabled"
                }`}
              />
            )}
            <span className="sched-run-time">{formatDateTime(r.triggeredAt)}</span>
            {r.manual && <span className="sched-chip">{L("手动", "Manual")}</span>}
            <span className="sched-run-summary" title={r.summary}>
              {r.summary}
            </span>
            <button
              type="button"
              className="sched-link"
              onClick={() => onJumpToTopic(r.topicId, r.messageId)}
            >
              <span>{L("进话题", "Open Topic")}</span>
              <ArrowUpRight size={13} />
            </button>
          </div>
        ))
      )}
    </div>
  );
}
