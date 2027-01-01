import { BellOff, Clock, ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { STATUS_META, type Topic } from "../../lib/api";
import { formatElevateRemaining, useElevateTopicSession } from "../../lib/elevateSession";

type LocalizeFn = (zh: string, en: string) => string;

export function TopbarElevateTag({ topicId, L }: { topicId: string; L: LocalizeFn }) {
  const { active, remainingSec, revoking, revoke } = useElevateTopicSession(topicId, true);
  if (!active) return null;
  const revokeLabel = L("立即收回管理员权限", "Revoke elevated session now");
  return (
    <div
      className="status-tag is-dismissible is-split"
      style={{ background: "var(--amber-tint)", color: "var(--amber)" }}
    >
      <span
        className="status-tag-label"
        title={L(
          "当前话题拥有临时 Windows 管理员会话，后续提权命令免重复弹 UAC，可随时收回",
          "Temporary Windows elevated session active for this topic; revoke anytime",
        )}
      >
        <ShieldCheck size={11} />
        <span>
          {L("管理员", "Admin")} · {formatElevateRemaining(remainingSec)}
        </span>
      </span>
      <button
        type="button"
        className="status-tag-dismiss-btn"
        title={revokeLabel}
        aria-label={revokeLabel}
        disabled={revoking}
        onClick={() => void revoke()}
      >
        <span>{revoking ? L("收回中", "Revoking") : L("收回", "Revoke")}</span>
        <X size={11} />
      </button>
    </div>
  );
}

export function TopbarTopicStateChips({
  muted,
  hasActiveSchedule,
  onToggleMute,
  onOpenSchedules,
  L,
}: {
  muted: boolean;
  hasActiveSchedule: boolean;
  onToggleMute?: () => Promise<void>;
  onOpenSchedules?: () => void;
  L: LocalizeFn;
}) {
  const [muteBusy, setMuteBusy] = useState(false);
  if (!muted && !hasActiveSchedule) return null;

  const scheduleContent = (
    <>
      <Clock size={12} strokeWidth={1.75} aria-hidden="true" />
      <span>{L("定时中", "Scheduled")}</span>
    </>
  );
  const muteContent = (
    <>
      <BellOff size={12} strokeWidth={1.75} aria-hidden="true" />
      <span>{L("已免打扰", "Muted")}</span>
    </>
  );

  return (
    <>
      {hasActiveSchedule &&
        (onOpenSchedules ? (
          <button
            type="button"
            className="chat-topbar-meta-chip"
            title={L("此话题已关联活跃定时任务 · 点击查看定时任务", "Active schedule on this topic · Click to view schedules")}
            aria-label={L("定时中", "Scheduled")}
            onClick={onOpenSchedules}
          >
            {scheduleContent}
          </button>
        ) : (
          <span
            className="chat-topbar-meta-chip is-static"
            title={L("此话题已关联活跃定时任务", "Active schedule on this topic")}
          >
            {scheduleContent}
          </span>
        ))}
      {muted &&
        (onToggleMute ? (
          <button
            type="button"
            className="chat-topbar-meta-chip"
            title={L("已开启消息免打扰 · 点击恢复提醒", "Muted · Click to unmute")}
            aria-label={L("已免打扰，点击恢复提醒", "Muted, click to unmute")}
            disabled={muteBusy}
            onClick={async () => {
              if (muteBusy) return;
              setMuteBusy(true);
              try {
                await onToggleMute();
              } finally {
                setMuteBusy(false);
              }
            }}
          >
            {muteContent}
          </button>
        ) : (
          <span className="chat-topbar-meta-chip is-static" title={L("已开启消息免打扰", "Muted")}>
            {muteContent}
          </span>
        ))}
    </>
  );
}

export function TopbarAttentionTag({
  topic,
  attentionCount = 0,
  onJumpAttention,
  onDismissStatus,
  L,
}: {
  topic: Topic;
  attentionCount?: number;
  onJumpAttention?: () => void;
  onDismissStatus: () => Promise<void>;
  L: LocalizeFn;
}) {
  if (topic.status !== "needs_reply" && topic.status !== "error") return null;
  const st = STATUS_META[topic.status];
  const note = topic.needsReplyNote || topic.statusNote || st.label;
  const dismissTitle = topic.status === "error"
    ? L("忽略此报错提示，恢复空闲", "Dismiss this error notice")
    : L("标为已知晓，移出待我回复", "Mark as acknowledged");
  const label = (
    <>
      <span className="dot" style={{ background: st.color }} />
      <span>{st.label}</span>
    </>
  );

  return (
    <div className="status-tag is-split" style={{ background: st.tint, color: st.ink }}>
      {onJumpAttention ? (
        <button type="button" className="status-tag-jump" title={note} onClick={onJumpAttention}>
          {label}
        </button>
      ) : (
        <span className="status-tag-label" title={note}>{label}</span>
      )}
      <button
        type="button"
        className="status-tag-count"
        title={dismissTitle}
        aria-label={dismissTitle}
        onClick={() => void onDismissStatus()}
      >
        <span>{Math.max(1, attentionCount)}</span>
        <X size={12} />
      </button>
    </div>
  );
}
