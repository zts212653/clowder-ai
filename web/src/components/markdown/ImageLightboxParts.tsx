import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Maximize2,
  Minus,
  Plus,
  X,
} from "lucide-react";
import { useRef, type TouchEvent as ReactTouchEvent } from "react";
import { interceptRemoteDownloadClick } from "../../lib/desktopDownload";
import { useI18n } from "../../lib/i18n";
import { openExternalLink } from "../../lib/openRouter";
import { relayClient } from "../../lib/relayClient";
import type { LightboxImageItem } from "../../lib/topicImages";
import type { useFileActions } from "../../ui/FileContextMenu";
import { SaveWorkButton } from "../../ui/SaveWork";
import { MAX_STAGE_ZOOM, MIN_STAGE_ZOOM, type useZoomPanStage } from "./useZoomPanStage";

export async function copyImageUrlAsPng(src: string): Promise<boolean> {
  try {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return false;
    const resp = await fetch(src);
    const blob = await resp.blob();
    const pngBlob =
      blob.type === "image/png"
        ? blob
        : await new Promise<Blob>((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => {
              const canvas = document.createElement("canvas");
              canvas.width = img.naturalWidth;
              canvas.height = img.naturalHeight;
              const ctx = canvas.getContext("2d");
              if (!ctx) {
                reject(new Error("canvas unavailable"));
                return;
              }
              ctx.drawImage(img, 0, 0);
              canvas.toBlob(
                (out) => (out ? resolve(out) : reject(new Error("toBlob failed"))),
                "image/png",
              );
            };
            img.onerror = () => reject(new Error("image load failed"));
            img.src = URL.createObjectURL(blob);
          });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
    return true;
  } catch {
    return false;
  }
}

function ImageLightboxZoomControls({
  effectiveScale,
  pct,
  isAtFit,
  onZoomOut,
  onToggleFitOrActual,
  onZoomIn,
  onFit,
}: {
  effectiveScale: number;
  pct: number;
  isAtFit: boolean;
  onZoomOut: () => void;
  onToggleFitOrActual: () => void;
  onZoomIn: () => void;
  onFit: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button
        type="button"
        className="img-lb-btn img-lb-hide-mobile"
        onClick={onZoomOut}
        disabled={effectiveScale <= MIN_STAGE_ZOOM + 0.001}
        title={L("缩小 (-)", "Zoom out (-)")}
        aria-label={L("缩小", "Zoom out")}
      >
        <Minus size={14} />
      </button>
      <button
        type="button"
        className="img-lb-btn img-lb-pct img-lb-hide-mobile"
        onClick={onToggleFitOrActual}
        title={L("切换 100% 原始尺寸 / 适应窗口", "Toggle 100% actual size / fit window")}
        aria-label={L(`当前缩放 ${pct}%`, `Current zoom ${pct}%`)}
      >
        {pct}%
      </button>
      <button
        type="button"
        className="img-lb-btn img-lb-hide-mobile"
        onClick={onZoomIn}
        disabled={effectiveScale >= MAX_STAGE_ZOOM - 0.001}
        title={L("放大 (+)", "Zoom in (+)")}
        aria-label={L("放大", "Zoom in")}
      >
        <Plus size={14} />
      </button>
      <button
        type="button"
        className={`img-lb-btn img-lb-hide-mobile${isAtFit ? " is-active" : ""}`}
        onClick={onFit}
        title={L("适应窗口 (0)", "Fit to window (0)")}
        aria-label={L("适应窗口", "Fit to window")}
      >
        <Maximize2 size={13} />
      </button>
      <span className="img-lb-sep img-lb-hide-mobile" aria-hidden="true" />
    </>
  );
}

function ImageLightboxFileButtons({
  activeItem,
  activeFileRef,
  fileActions,
  onOpenFile,
  onClose,
}: {
  activeItem: LightboxImageItem;
  activeFileRef?: string;
  fileActions: ReturnType<typeof useFileActions>;
  onOpenFile?: (fileRef: string) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {activeFileRef && fileActions && !relayClient.isRemoteMode() && (
        <>
          <button
            type="button"
            className="img-lb-btn img-lb-hide-mobile"
            onClick={() => void fileActions.revealInFileManager(activeFileRef)}
            title={fileActions.revealLabel}
            aria-label={fileActions.revealLabel}
          >
            <FolderOpen size={14} />
          </button>
          <button
            type="button"
            className="img-lb-btn img-lb-hide-mobile"
            onClick={() => void fileActions.openInDefaultApp(activeFileRef)}
            title={L("用默认应用打开", "Open in default app")}
            aria-label={L("用默认应用打开", "Open in default app")}
          >
            <ExternalLink size={14} />
          </button>
        </>
      )}
      {activeFileRef && onOpenFile && (
        <button
          type="button"
          className="img-lb-btn img-lb-hide-mobile"
          onClick={() => {
            onClose();
            onOpenFile(activeFileRef);
          }}
          title={L("在标签页中打开", "Open in tab")}
          aria-label={L("在标签页中打开", "Open in tab")}
        >
          <FileCode2 size={14} />
        </button>
      )}
      {!activeFileRef && /^https?:\/\//i.test(activeItem.src) && (
        <button
          type="button"
          className="img-lb-btn img-lb-hide-mobile"
          onClick={() => void openExternalLink(activeItem.src)}
          title={L("在浏览器中打开原图", "Open original in browser")}
          aria-label={L("在浏览器中打开原图", "Open original in browser")}
        >
          <ExternalLink size={14} />
        </button>
      )}
    </>
  );
}

export interface ImageLightboxTopBarProps {
  displayTitle: string;
  isMulti: boolean;
  safeIndex: number;
  totalCount: number;
  effectiveScale: number;
  pct: number;
  isAtFit: boolean;
  copied: boolean;
  downloadHref: string;
  downloadName?: string;
  isResizedPreview?: boolean;
  activeItem: LightboxImageItem;
  activeFileRef?: string;
  hideSaveWork?: boolean;
  fileActions: ReturnType<typeof useFileActions>;
  onZoomOut: () => void;
  onToggleFitOrActual: () => void;
  onZoomIn: () => void;
  onFit: () => void;
  onCopyImage: () => void;
  onOpenFile?: (fileRef: string) => void;
  onClose: () => void;
}

export function ImageLightboxTopBar({
  displayTitle,
  isMulti,
  safeIndex,
  totalCount,
  effectiveScale,
  pct,
  isAtFit,
  copied,
  downloadHref,
  downloadName,
  isResizedPreview,
  activeItem,
  activeFileRef,
  hideSaveWork,
  fileActions,
  onZoomOut,
  onToggleFitOrActual,
  onZoomIn,
  onFit,
  onCopyImage,
  onOpenFile,
  onClose,
}: ImageLightboxTopBarProps) {
  const { L } = useI18n();
  return (
    <div className="img-lb-top">
      <div className="img-lb-meta" onClick={(e) => e.stopPropagation()}>
        <span className="img-lb-name" title={displayTitle}>
          {displayTitle}
        </span>
        {isResizedPreview && (
          <span
            className="img-lb-counter"
            title={L("原图超过 8 MB 远程上限，当前展示缩略预览图；获取无损原图请在电脑端下载", "Original exceeds the 8 MB remote limit; showing a resized preview. Download the lossless original on desktop.")}
          >
            {L("预览图", "Preview")}
          </span>
        )}
        {isMulti && (
          <span className="img-lb-counter">
            {safeIndex + 1} / {totalCount}
          </span>
        )}
      </div>

      <div className="img-lb-actions" onClick={(e) => e.stopPropagation()}>
        <ImageLightboxZoomControls
          effectiveScale={effectiveScale}
          pct={pct}
          isAtFit={isAtFit}
          onZoomOut={onZoomOut}
          onToggleFitOrActual={onToggleFitOrActual}
          onZoomIn={onZoomIn}
          onFit={onFit}
        />

        {typeof ClipboardItem !== "undefined" && (
          <button
            type="button"
            className={`img-lb-btn${copied ? " is-copied" : ""}`}
            disabled={!downloadHref}
            onClick={onCopyImage}
            title={copied ? L("已复制图片", "Image copied") : L("复制图片", "Copy image")}
            aria-label={copied ? L("已复制图片", "Image copied") : L("复制图片", "Copy image")}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
        )}
        {downloadHref ? (
          <a
            href={downloadHref}
            download={downloadName || activeItem.alt || "image"}
            className="img-lb-btn"
            onClick={(e) => {
              interceptRemoteDownloadClick(e, downloadHref, downloadName || activeItem.alt || "image", false);
            }}
            title={
              isResizedPreview
                ? L("保存预览图 (JPG)（原图超 8 MB 请在电脑端下载）", "Save preview (JPG) — original exceeds 8 MB, download on desktop")
                : L("下载图片", "Download image")
            }
            aria-label={
              isResizedPreview
                ? L("保存预览图", "Save preview image")
                : L("下载图片", "Download image")
            }
          >
            <Download size={14} />
          </a>
        ) : (
          <button
            type="button"
            className="img-lb-btn"
            disabled
            title={L("图片加载中…", "Loading image…")}
            aria-label={L("下载图片", "Download image")}
          >
            <Download size={14} />
          </button>
        )}
        {!hideSaveWork && (
          <SaveWorkButton
            className="img-lb-btn"
            source={{ src: activeItem.src, name: activeItem.alt || L("图片", "Image") }}
          />
        )}
        <ImageLightboxFileButtons
          activeItem={activeItem}
          activeFileRef={activeFileRef}
          fileActions={fileActions}
          onOpenFile={onOpenFile}
          onClose={onClose}
        />

        <span className="img-lb-sep" aria-hidden="true" />

        <button
          type="button"
          className="img-lb-btn"
          onClick={onClose}
          title={L("关闭 (Esc)", "Close (Esc)")}
          aria-label={L("关闭图片预览", "Close image preview")}
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

function useLightboxSwipeNav({
  enabled,
  onPrev,
  onNext,
}: {
  enabled: boolean;
  onPrev: () => void;
  onNext: () => void;
}) {
  const touchSwipeRef = useRef<{ startX: number; startY: number; multiTouch: boolean } | null>(
    null,
  );

  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (!enabled) {
      touchSwipeRef.current = null;
      return;
    }
    if (e.touches.length !== 1) {
      touchSwipeRef.current = { startX: 0, startY: 0, multiTouch: true };
      return;
    }
    const t = e.touches[0];
    touchSwipeRef.current = { startX: t.clientX, startY: t.clientY, multiTouch: false };
  };

  const onTouchEnd = (e: ReactTouchEvent<HTMLDivElement>) => {
    const swipe = touchSwipeRef.current;
    touchSwipeRef.current = null;
    if (!swipe || swipe.multiTouch || !enabled) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - swipe.startX;
    const dy = t.clientY - swipe.startY;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      if (dx < 0) onNext();
      else onPrev();
    }
  };

  return { onTouchStart, onTouchEnd };
}

export interface ImageLightboxStageProps {
  isMulti: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  stageClass: string;
  stage: ReturnType<typeof useZoomPanStage>;
  imgRef: React.RefObject<HTMLImageElement | null>;
  effectiveSrc: string;
  mediaLoading?: boolean;
  mediaFailed?: boolean;
  activeItem: LightboxImageItem;
  activeFileRef?: string;
  fileActions: ReturnType<typeof useFileActions>;
  onPrev: () => void;
  onNext: () => void;
  onNaturalSize: (size: { width: number; height: number }) => void;
}

function ImageLightboxNavButton({
  direction,
  disabled,
  onClick,
}: {
  direction: "prev" | "next";
  disabled: boolean;
  onClick: () => void;
}) {
  const { L } = useI18n();
  const isPrev = direction === "prev";
  return (
    <button
      type="button"
      className={`img-lb-nav ${isPrev ? "is-prev" : "is-next"}`}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={isPrev ? L("上一张 (←)", "Previous (←)") : L("下一张 (→)", "Next (→)")}
      aria-label={isPrev ? L("上一张图片", "Previous image") : L("下一张图片", "Next image")}
    >
      {isPrev ? <ChevronLeft size={20} /> : <ChevronRight size={20} />}
    </button>
  );
}

export function ImageLightboxStage({
  isMulti,
  hasPrev,
  hasNext,
  stageClass,
  stage,
  imgRef,
  effectiveSrc,
  mediaLoading,
  mediaFailed,
  activeItem,
  activeFileRef,
  fileActions,
  onPrev,
  onNext,
  onNaturalSize,
}: ImageLightboxStageProps) {
  const { L } = useI18n();
  const swipeHandlers = useLightboxSwipeNav({
    enabled: isMulti && !stage.canPan,
    onPrev,
    onNext,
  });

  return (
    <div className="img-lb-stage-wrap" {...swipeHandlers}>
      {isMulti && <ImageLightboxNavButton direction="prev" disabled={!hasPrev} onClick={onPrev} />}

      <div
        ref={stage.stageRef}
        className={stageClass}
        onPointerDown={stage.handlePointerDown}
        onPointerMove={stage.handlePointerMove}
        onPointerUp={stage.endDrag}
        onPointerCancel={stage.endDrag}
      >
        <div className="img-lb-pad">
          <div
            className="img-lb-surface"
            style={
              stage.scaledWidth && stage.scaledHeight
                ? { width: `${stage.scaledWidth}px`, height: `${stage.scaledHeight}px` }
                : undefined
            }
          >
            {effectiveSrc ? (
              <img
                ref={imgRef}
                key={effectiveSrc}
                src={effectiveSrc}
                alt={activeItem.alt || ""}
                draggable={false}
                className={`img-lb-img${stage.scaledWidth && stage.scaledHeight ? " is-sized" : ""}`}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  stage.handleToggleFitOrActual();
                }}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    onNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
                onContextMenu={(e) => {
                  if (!activeFileRef || !fileActions) return;
                  fileActions.openContextMenu(e, {
                    fileRef: activeFileRef,
                    label: activeItem.alt,
                    imageSrc: activeItem.src,
                  });
                }}
              />
            ) : mediaFailed ? (
              <span className="m-img-fallback" role="img" aria-label={activeItem.alt || L("图片加载失败", "Failed to load image")}>
                {L("图片加载失败", "Failed to load image")}
              </span>
            ) : (
              <span className="m-img-skeleton" aria-busy={mediaLoading || undefined} aria-hidden="true" />
            )}
          </div>
        </div>
      </div>

      {isMulti && <ImageLightboxNavButton direction="next" disabled={!hasNext} onClick={onNext} />}
    </div>
  );
}
