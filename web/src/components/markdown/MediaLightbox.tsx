import { Download, Maximize2, Minus, Plus, X } from "lucide-react";
import { useCallback, useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useHarmonyDismiss } from "../../lib/harmonyBridge";
import { downloadBlobFile } from "../../lib/desktopDownload";
import { useI18n } from "../../lib/i18n";
import { MAX_STAGE_ZOOM, MIN_STAGE_ZOOM, useZoomPanStage } from "./useZoomPanStage";
import "./MediaLightbox.css";

export interface LightboxShellProps {
  title: ReactNode;
  controls?: ReactNode;
  size?: "wide" | "table";
  onClose: () => void;
  children: ReactNode;
}

/**
 * Unified portaled lightbox shell for Mermaid, SVG, Images, Tables, and HTML Visuals.
 * Always renders into `document.body` so ancestor `overflow: hidden`, `transform`,
 * or stacking contexts cannot clip or trap the overlay.
 */
export function LightboxShell({
  title,
  controls,
  size = "wide",
  onClose,
  children,
}: LightboxShellProps) {
  const { L } = useI18n();
  useHarmonyDismiss(true, onClose);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const panelClass =
    size === "table"
      ? "md-lightbox-panel is-table-wide"
      : "md-lightbox-panel is-wide";

  const content = (
    <div className="md-lightbox-backdrop" onClick={onClose}>
      <div className={panelClass} onClick={(e) => e.stopPropagation()}>
        <div className="md-lightbox-bar">
          <div className="md-lightbox-title-wrap">
            {typeof title === "string" ? (
              <span className="md-lightbox-title">{title}</span>
            ) : (
              title
            )}
          </div>
          <div className="md-lightbox-controls">
            {controls}
            <button
              type="button"
              className="md-head-btn"
              onClick={onClose}
              title={L("关闭 (Esc)", "Close (Esc)")}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        {children}
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}

const STAGE_PADDING = 48;

export interface ZoomableLightboxProps {
  title: string;
  naturalWidth: number | null;
  naturalHeight: number | null;
  extraControls?: ReactNode;
  onClose: () => void;
  children: (dims: {
    width: number | null;
    height: number | null;
    scale: number;
  }) => ReactNode;
}

function useZoomKeyboardShortcuts({
  handleZoomIn,
  handleZoomOut,
  handleFit,
  zoomTo,
}: {
  handleZoomIn: () => void;
  handleZoomOut: () => void;
  handleFit: () => void;
  zoomTo: (scale: number) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        handleZoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        handleZoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        handleFit();
      } else if (e.key === "1") {
        e.preventDefault();
        zoomTo(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleZoomIn, handleZoomOut, handleFit, zoomTo]);
}

function ZoomLightboxControls({
  effectiveScale,
  pct,
  isAtFit,
  extraControls,
  onZoomOut,
  onZoomIn,
  onToggleFitOrActual,
  onFit,
}: {
  effectiveScale: number;
  pct: number;
  isAtFit: boolean;
  extraControls?: ReactNode;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onToggleFitOrActual: () => void;
  onFit: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button
        type="button"
        className="md-head-btn"
        onClick={onZoomOut}
        disabled={effectiveScale <= MIN_STAGE_ZOOM + 0.001}
        title={L("缩小 (-)", "Zoom out (-)")}
      >
        <Minus size={13} />
      </button>
      <button
        type="button"
        className="md-head-btn md-zoom-pct-btn"
        onClick={onToggleFitOrActual}
        title={L(
          "点击切换 100% 原始尺寸 / 适应窗口 (双击画布也可切换)",
          "Toggle 100% actual size / fit window (or double-click canvas)",
        )}
      >
        {pct}%
      </button>
      <button
        type="button"
        className="md-head-btn"
        onClick={onZoomIn}
        disabled={effectiveScale >= MAX_STAGE_ZOOM - 0.001}
        title={L("放大 (+)", "Zoom in (+)")}
      >
        <Plus size={13} />
      </button>
      <button
        type="button"
        className={`md-head-btn${isAtFit ? " is-active" : ""}`}
        onClick={onFit}
        title={L("适应窗口 (0)", "Fit to window (0)")}
      >
        <Maximize2 size={12} />
        <span>{L("适应", "Fit")}</span>
      </button>
      {extraControls}
    </>
  );
}

/**
 * Portaled zoomable + pannable lightbox stage shared by Mermaid, SVG, and Images.
 * Scales by layout dimensions (never CSS `transform: scale`) inside a `margin: auto`
 * flex scroll container, so content stays razor-sharp and scrollable on all 4 edges.
 */
export function ZoomableLightbox({
  title,
  naturalWidth,
  naturalHeight,
  extraControls,
  onClose,
  children,
}: ZoomableLightboxProps) {
  const { L } = useI18n();
  const computeAvailableSize = useCallback(
    (stage: HTMLDivElement) => ({
      width: Math.max(120, stage.clientWidth - STAGE_PADDING),
      height: Math.max(120, stage.clientHeight - STAGE_PADDING),
    }),
    [],
  );

  const stage = useZoomPanStage({
    naturalWidth,
    naturalHeight,
    computeAvailableSize,
    wheelRequiresModifier: true,
  });

  useZoomKeyboardShortcuts(stage);

  const stageClass = [
    "md-zoom-stage",
    stage.canPan ? "is-pannable" : "",
    stage.dragging ? "is-dragging" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <LightboxShell
      title={title}
      size="wide"
      onClose={onClose}
      controls={
        <ZoomLightboxControls
          effectiveScale={stage.effectiveScale}
          pct={stage.pct}
          isAtFit={stage.isAtFit}
          extraControls={extraControls}
          onZoomOut={stage.handleZoomOut}
          onZoomIn={stage.handleZoomIn}
          onToggleFitOrActual={stage.handleToggleFitOrActual}
          onFit={stage.handleFit}
        />
      }
    >
      <div
        ref={stage.stageRef}
        className={stageClass}
        onPointerDown={stage.handlePointerDown}
        onPointerMove={stage.handlePointerMove}
        onPointerUp={stage.endDrag}
        onPointerCancel={stage.endDrag}
        onDoubleClick={stage.handleToggleFitOrActual}
        title={
          stage.canPan
            ? L(
                "按住拖拽平移，Ctrl/Cmd + 滚轮缩放，双击切换尺寸",
                "Drag to pan, Ctrl/Cmd + scroll to zoom, double-click to toggle size",
              )
            : L(
                "Ctrl/Cmd + 滚轮缩放，双击切换尺寸",
                "Ctrl/Cmd + scroll to zoom, double-click to toggle size",
              )
        }
      >
        <div className="md-zoom-pad">
          <div
            className="md-zoom-surface"
            style={
              stage.scaledWidth && stage.scaledHeight
                ? { width: `${stage.scaledWidth}px`, height: `${stage.scaledHeight}px` }
                : undefined
            }
          >
            {children({
              width: stage.scaledWidth,
              height: stage.scaledHeight,
              scale: stage.effectiveScale,
            })}
          </div>
        </div>
      </div>
    </LightboxShell>
  );
}

/**
 * Triggers a browser download for an SVG markup string, ensuring `xmlns` is present.
 */
export function downloadSvgFile(svgMarkup: string, filename: string): void {
  if (!svgMarkup) return;
  const withXmlns = /xmlns=/.test(svgMarkup)
    ? svgMarkup
    : svgMarkup.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const blob = new Blob([withXmlns], { type: "image/svg+xml;charset=utf-8" });
  void downloadBlobFile(blob, filename);
}

export interface SvgInlineFrameProps {
  className: string;
  html: string;
  width: number | null;
  height: number | null;
  onClick: () => void;
}

export function SvgInlineFrame({ className, html, width, height, onClick }: SvgInlineFrameProps) {
  const { L } = useI18n();
  return (
    <div className={className} onClick={onClick} title={L("点击放大查看", "Click to zoom")}>
      <div
        className="md-svg-frame"
        style={
          width && height
            ? {
                width: `min(100%, ${width}px)`,
                aspectRatio: `${width} / ${height}`,
              }
            : undefined
        }
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
}

export interface SvgZoomLightboxProps {
  title: string;
  svg: { html: string; width: number | null; height: number | null };
  onDownload: () => void;
  onClose: () => void;
}

export function SvgZoomLightbox({ title, svg, onDownload, onClose }: SvgZoomLightboxProps) {
  const { L } = useI18n();
  return (
    <ZoomableLightbox
      title={title}
      naturalWidth={svg.width}
      naturalHeight={svg.height}
      onClose={onClose}
      extraControls={
        <button
          type="button"
          className="md-head-btn"
          onClick={onDownload}
          title={L("导出 SVG", "Export SVG")}
        >
          <Download size={13} />
          <span>{L("导出", "Export")}</span>
        </button>
      }
    >
      {({ width, height }) => (
        <div
          className={`md-zoom-svg${width && height ? "" : " is-unsized"}`}
          dangerouslySetInnerHTML={{ __html: svg.html }}
        />
      )}
    </ZoomableLightbox>
  );
}
