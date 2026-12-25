import { X } from "lucide-react";
import type { RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../lib/i18n";
import type { WorkPreviewFitMode } from "../../lib/workPreviewFit";

interface WorkFitHintBarProps {
  showQuietHint: "auto-scaled" | "overflow-actual" | null;
  scale: number;
  onToggleWindowExpanded: () => void;
  onSelectFitMode: (mode: WorkPreviewFitMode) => void;
  onDismiss: () => void;
}

export function WorkFitHintBar({
  showQuietHint,
  scale,
  onToggleWindowExpanded,
  onSelectFitMode,
  onDismiss,
}: WorkFitHintBarProps) {
  const { L } = useI18n();
  if (!showQuietHint) return null;

  return (
    <div className="work-fit-hint" role="status" aria-live="polite">
      <span className="work-fit-hint-text">
        {showQuietHint === "auto-scaled"
          ? L(
              `已按 ${Math.round(scale * 100)}% 适配宽屏作品`,
              `Fitted wide preview to ${Math.round(scale * 100)}%`,
            )
          : L("内容宽于当前栏宽", "Content is wider than this pane")}
      </span>
      {showQuietHint === "auto-scaled" ? (
        <>
          <button
            type="button"
            className="work-fit-hint-btn is-accent"
            onClick={onToggleWindowExpanded}
          >
            {L("铺满整窗看 100%", "Fullscreen at 100%")}
          </button>
          <button
            type="button"
            className="work-fit-hint-btn"
            onClick={() => onSelectFitMode("actual")}
          >
            {L("切回 100%", "Actual size")}
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="work-fit-hint-btn is-accent"
            onClick={() => onSelectFitMode("auto")}
          >
            {L("适配当前栏宽", "Fit width")}
          </button>
          <button
            type="button"
            className="work-fit-hint-btn"
            onClick={onToggleWindowExpanded}
          >
            {L("铺满整窗", "Fullscreen")}
          </button>
        </>
      )}
      <button
        type="button"
        className="icon-btn is-xs work-fit-hint-close"
        onClick={onDismiss}
        aria-label={L("收起适配提示", "Dismiss fit notice")}
        title={L("收起提示", "Dismiss")}
      >
        <X size={12} />
      </button>
    </div>
  );
}

interface WorkFitMenuProps {
  open: boolean;
  pos: { top: number; left: number } | null;
  menuRef: RefObject<HTMLDivElement | null>;
  fitMode: WorkPreviewFitMode;
  onSelectFitMode: (mode: WorkPreviewFitMode) => void;
}

export function WorkFitMenu({
  open,
  pos,
  menuRef,
  fitMode,
  onSelectFitMode,
}: WorkFitMenuProps) {
  const { L } = useI18n();
  if (!open || !pos || typeof document === "undefined") return null;

  const fitOptions: Array<{
    mode: WorkPreviewFitMode;
    label: string;
    sub: string;
    sepAfter?: boolean;
  }> = [
    { mode: "auto", label: L("自动适配宽度", "Auto fit width"), sub: L("推荐", "Recommended"), sepAfter: true },
    { mode: "fit1280", label: L("适配桌面画布", "Fit desktop canvas"), sub: "1280px" },
    { mode: "fit1024", label: L("适配中等画布", "Fit medium canvas"), sub: "1024px" },
    { mode: "actual", label: L("原始尺寸", "Actual size"), sub: "100%" },
  ];

  return createPortal(
    <div
      ref={menuRef}
      className="work-fit-menu"
      role="menu"
      aria-label={L("选择预览缩放比例", "Choose preview scale")}
      style={{ top: pos.top, left: pos.left }}
    >
      {fitOptions.map((opt) => (
        <div key={opt.mode}>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={fitMode === opt.mode}
            className={`work-fit-menu-item${fitMode === opt.mode ? " is-active" : ""}`}
            onClick={() => onSelectFitMode(opt.mode)}
          >
            <span className="work-fit-menu-label">{opt.label}</span>
            <span className="work-fit-menu-sub">{opt.sub}</span>
          </button>
          {opt.sepAfter && <div className="work-fit-menu-sep" aria-hidden="true" />}
        </div>
      ))}
    </div>,
    document.body,
  );
}
