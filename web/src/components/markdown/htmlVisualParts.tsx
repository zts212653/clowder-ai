import { AlertTriangle, Code2, Eye, Send } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import {
  formatVisualResourceNotice,
  type VisualResourceNotice,
} from "./htmlVisualFallback";

export {
  buildSandboxedSrcDoc,
  buildThemeCss,
  getResolvedTheme,
  INLINE_HEIGHT_LIMIT,
  postThemeCssToIframe,
} from "./htmlVisualSandbox";

export function VisualResourceNoticeBar({
  notice,
  onViewSource,
}: {
  notice: VisualResourceNotice;
  onViewSource: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="md-visual-notice" role="status" aria-live="polite">
      <span className="md-visual-notice-icon" aria-hidden="true">
        <AlertTriangle size={12} />
      </span>
      <span className="md-visual-notice-text">
        {formatVisualResourceNotice(notice, resolvedLocale)}
      </span>
      <button
        type="button"
        className="md-head-btn md-visual-notice-btn"
        onClick={onViewSource}
        title={L("查看安全源码", "View safe source")}
      >
        <Code2 size={12} />
        <span>{L("查看源码", "View source")}</span>
      </button>
    </div>
  );
}

export function HtmlVisualSourceToggleBtn({
  hasHostToggle,
  showSource,
  compact = false,
  onSwitchToHostSource,
  onToggleInlineSource,
}: {
  hasHostToggle: boolean;
  showSource: boolean;
  compact?: boolean;
  onSwitchToHostSource: () => void;
  onToggleInlineSource: () => void;
}) {
  const { L } = useI18n();
  if (hasHostToggle) {
    return (
      <button
        type="button"
        className="md-head-btn"
        onClick={onSwitchToHostSource}
        title={L("查看源码", "View source")}
        aria-label={L("查看源码", "View source")}
      >
        <Code2 size={12} />
        {!compact && <span>{L("源码", "Source")}</span>}
      </button>
    );
  }
  const label = showSource ? L("查看视图", "View preview") : L("查看源码", "View source");
  return (
    <button
      type="button"
      className={`md-head-btn${showSource ? " is-active" : ""}`}
      onClick={onToggleInlineSource}
      title={label}
      aria-label={label}
    >
      {showSource ? <Eye size={12} /> : <Code2 size={12} />}
      {!compact && <span>{showSource ? L("预览", "Preview") : L("源码", "Source")}</span>}
    </button>
  );
}

export function HtmlVisualPendingSendBar({
  pendingSendText,
  onSendNow,
  onKeepDraft,
}: {
  pendingSendText: string;
  onSendNow: () => void;
  onKeepDraft: () => void;
}) {
  const { L } = useI18n();
  const preview =
    pendingSendText.length > 56 ? `${pendingSendText.slice(0, 56)}…` : pendingSendText;
  return (
    <div className="md-visual-confirm">
      <span className="md-visual-confirm-text" title={pendingSendText}>
        {L(`已填入输入框：“${preview}”`, `Inserted into composer: “${preview}”`)}
      </span>
      <div className="md-visual-confirm-btns">
        <button type="button" className="md-confirm-send" onClick={onSendNow}>
          <Send size={11} />
          <span>{L("立即发送", "Send now")}</span>
        </button>
        <button type="button" className="md-head-btn" onClick={onKeepDraft}>
          {L("仅保留", "Keep draft")}
        </button>
      </div>
    </div>
  );
}
