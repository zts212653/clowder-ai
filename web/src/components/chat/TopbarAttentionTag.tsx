import { ShieldCheck, X } from "lucide-react";
import { STATUS_META, type Topic } from "../../lib/api";
import { formatElevateRemaining, useElevateTopicSession } from "../../lib/elevateSession";

type LocalizeFn = (zh: string, en: string) => string;

function TopbarElevateTag({ topicId, L }: { topicId: string; L: LocalizeFn }) {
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
  const showAttention = topic.status === "needs_reply" || topic.status === "error";
  const st = STATUS_META[topic.status] ?? STATUS_META.idle;
  const isError = topic.status === "error";
  const note = topic.needsReplyNote || topic.statusNote || st.label;
  const dismissText = isError ? L("忽略", "Dismiss") : L("已知晓", "Dismiss");
  const dismissTitle = isError
    ? L("忽略此报错提示，恢复空闲", "Dismiss this error notice")
    : L("标为已知晓，移出待我回复", "Mark as acknowledged");

  return (
    <>
      <TopbarElevateTag topicId={topic.id} L={L} />
      {showAttention && (
        <div
          className="status-tag is-dismissible is-split"
          style={{ background: st.tint, color: st.ink }}
        >
          {onJumpAttention ? (
            <button
              type="button"
              className="status-tag-jump"
              title={L(`${note}（点击定位到对应位置）`, `${note} (click to jump to message)`)}
              onClick={onJumpAttention}
            >
              <span className="dot" style={{ background: st.color }} />
              <span>
                {st.label}
                {attentionCount > 1 ? ` · ${attentionCount}` : ""}
              </span>
            </button>
          ) : (
            <span className="status-tag-label" title={note}>
              <span className="dot" style={{ background: st.color }} />
              <span>{st.label}</span>
            </span>
          )}
          <button
            type="button"
            className="status-tag-dismiss-btn"
            title={dismissTitle}
            aria-label={dismissTitle}
            onClick={() => void onDismissStatus()}
          >
            <span>{dismissText}</span>
            <X size={11} />
          </button>
        </div>
      )}
    </>
  );
}
