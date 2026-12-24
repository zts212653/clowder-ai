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
  const isError = topic.status === "error";
  const note = topic.needsReplyNote || topic.statusNote || st.label;
  const dismissText = isError ? L("忽略", "Dismiss") : L("已知晓", "Dismiss");
  const dismissTitle = isError
    ? L("忽略此报错提示，恢复空闲", "Dismiss this error notice")
    : L("标为已知晓，移出待我回复", "Mark as acknowledged");

  return (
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
  );
}
