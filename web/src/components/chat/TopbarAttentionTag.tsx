import { X } from "lucide-react";
import { STATUS_META, type Topic } from "../../lib/api";

type LocalizeFn = (zh: string, en: string) => string;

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
  const st = STATUS_META[topic.status] ?? STATUS_META.idle;
  if (onJumpAttention) {
    return (
      <div
        className="status-tag is-dismissible is-split"
        style={{ background: st.tint, color: st.ink }}
      >
        <button
          type="button"
          className="status-tag-jump"
          title={L(
            `${topic.needsReplyNote || topic.statusNote || st.label}（点击定位到对应位置）`,
            `${topic.needsReplyNote || topic.statusNote || st.label} (click to jump to message)`,
          )}
          onClick={onJumpAttention}
        >
          <span className="dot" style={{ background: st.color }} />
          <span>
            {st.label}
            {attentionCount > 1 ? ` · ${attentionCount}` : ""}
          </span>
        </button>
        <button
          type="button"
          className="status-tag-dismiss-btn"
          title={L("标为已知晓，移出待我回复", "Mark as acknowledged")}
          aria-label={L("标为已知晓", "Mark as acknowledged")}
          onClick={() => void onDismissStatus()}
        >
          <X size={11} />
        </button>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="status-tag is-dismissible"
      style={{ background: st.tint, color: st.ink }}
      title={L(
        `${topic.needsReplyNote || topic.statusNote || st.label}（点击标记已知晓，移出待我回复）`,
        `${topic.needsReplyNote || topic.statusNote || st.label} (click to mark acknowledged)`,
      )}
      onClick={() => void onDismissStatus()}
    >
      <span className="dot" style={{ background: st.color }} />
      <span>{st.label}</span>
      <X size={11} className="status-tag-dismiss" />
    </button>
  );
}
