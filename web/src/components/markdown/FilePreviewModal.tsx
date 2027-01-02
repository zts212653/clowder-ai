import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { buildSafeDownloadHref, isRelayTunneledMediaPath, resolveImageDownloadName } from "../../lib/mobileSheet";
import { relayClient } from "../../lib/relayClient";
import { appendImageWidthParam, isToolSnapshot, type LightboxImageItem } from "../../lib/topicImages";
import { useFileActions } from "../../ui/FileContextMenu";
import { RelayImage, useRelayMediaUrl } from "../../ui/RelayImage";
import {
  ImageLightboxStage,
  ImageLightboxTopBar,
  copyImageUrlAsPng,
} from "./ImageLightboxParts";
import { useZoomPanStage } from "./useZoomPanStage";
import "./ImageLightbox.css";

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  fileRef?: string;
  /** Optional ordered gallery list enabling left/right switching & bottom filmstrip. */
  items?: LightboxImageItem[];
  /** Starting index within `items` (auto-matched by `src` when omitted). */
  initialIndex?: number;
  onOpenFile?: (fileRef: string) => void;
  hideSaveWork?: boolean;
  onClose: () => void;
}

function useResolvedToolImagePath(imageSrc: string, original?: string): string | undefined {
  const [resolved, setResolved] = useState<{ src: string; path: string }>();
  useEffect(() => {
    if (!isToolSnapshot(imageSrc)) return;
    let cancelled = false;
    api.resolveToolImage(imageSrc, original).then(
      ({ path }) => {
        if (!cancelled) setResolved({ src: imageSrc, path });
      },
      () => {
        if (!cancelled) setResolved(undefined);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [imageSrc, original]);
  return isToolSnapshot(imageSrc)
    ? resolved?.src === imageSrc
      ? resolved.path
      : original
    : original;
}

function useImageLightboxKeyboard({
  isMulti,
  onClose,
  onPrev,
  onNext,
  onZoomIn,
  onZoomOut,
  onFit,
  onZoomToActual,
}: {
  isMulti: boolean;
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  onZoomToActual: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" && isMulti) {
        e.preventDefault();
        e.stopPropagation();
        onPrev();
      } else if (e.key === "ArrowRight" && isMulti) {
        e.preventDefault();
        e.stopPropagation();
        onNext();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        onZoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        onZoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        onFit();
      } else if (e.key === "1") {
        e.preventDefault();
        onZoomToActual();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, isMulti, onPrev, onNext, onZoomIn, onZoomOut, onFit, onZoomToActual]);
}

function useDesktopTitlebarInset(): number {
  const [inset, setInset] = useState(0);
  useLayoutEffect(() => {
    const measure = () => {
      const bar = document.querySelector<HTMLElement>(".desktop-titlebar");
      const h = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
      setInset((prev) => (prev === h ? prev : h));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return inset;
}

function useLightboxGallerySync({
  isMulti,
  galleryItems,
  safeIndex,
  stripRef,
  imgRef,
  effectiveSrc,
  setNaturalSize,
}: {
  isMulti: boolean;
  galleryItems: LightboxImageItem[];
  safeIndex: number;
  stripRef: React.RefObject<HTMLDivElement | null>;
  imgRef: React.RefObject<HTMLImageElement | null>;
  effectiveSrc: string;
  setNaturalSize: React.Dispatch<React.SetStateAction<{ width: number; height: number } | null>>;
}) {
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize((prev) =>
        prev && prev.width === img.naturalWidth && prev.height === img.naturalHeight
          ? prev
          : { width: img.naturalWidth, height: img.naturalHeight },
      );
    }
  }, [effectiveSrc, imgRef, setNaturalSize]);

  useEffect(() => {
    if (!isMulti) return;
    const activeBtn = stripRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
    }
    if (typeof Image === "undefined") return;
    const isRemote = relayClient.isRemoteMode();
    for (const item of [galleryItems[safeIndex - 1], galleryItems[safeIndex + 1]]) {
      if (
        item?.src &&
        !(isRemote && isRelayTunneledMediaPath(item.src)) &&
        (item.src.startsWith("http") || item.src.startsWith("/api/") || item.src.startsWith("blob:"))
      ) {
        const pre = new Image();
        pre.src = item.src;
      }
    }
  }, [galleryItems, isMulti, safeIndex, stripRef]);
}

function ImageLightboxFilmstrip({
  galleryItems,
  safeIndex,
  stripRef,
  onSelect,
}: {
  galleryItems: LightboxImageItem[];
  safeIndex: number;
  stripRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (idx: number) => void;
}) {
  const { L } = useI18n();
  if (galleryItems.length <= 1) return null;
  return (
    <div className="img-lb-strip-wrap">
      <div
        ref={stripRef}
        className="img-lb-strip"
        role="tablist"
        aria-label={L("图片缩略图列表", "Image thumbnails")}
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => {
          const el = stripRef.current;
          if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
          e.preventDefault();
          el.scrollLeft += e.deltaY;
        }}
      >
        {galleryItems.map((item, idx) => {
          const isActive = idx === safeIndex;
          const label = item.alt || L(`图片 ${idx + 1}`, `Image ${idx + 1}`);
          return (
            <button
              key={`${item.src}-${idx}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-active={isActive ? "true" : undefined}
              className={`img-lb-thumb${isActive ? " is-active" : ""}`}
              title={label}
              aria-label={L(
                `切换到 ${label} (${idx + 1}/${galleryItems.length})`,
                `Switch to ${label} (${idx + 1}/${galleryItems.length})`,
              )}
              onClick={() => onSelect(idx)}
            >
              <RelayImage src={appendImageWidthParam(item.src, 256)} alt={label} loading="lazy" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function useImageLightboxController({
  src,
  alt,
  fileRef,
  items,
  initialIndex,
  onClose,
}: Pick<ImageLightboxProps, "src" | "alt" | "fileRef" | "items" | "initialIndex" | "onClose">) {
  const galleryItems = useMemo<LightboxImageItem[]>(
    () => (items && items.length > 0 ? items : [{ src, alt, fileRef }]),
    [items, src, alt, fileRef],
  );
  const resolvedInitialIndex = useMemo(() => {
    if (typeof initialIndex === "number" && initialIndex >= 0 && initialIndex < galleryItems.length) {
      return initialIndex;
    }
    const matched = galleryItems.findIndex((it) => it.src === src);
    return matched >= 0 ? matched : 0;
  }, [galleryItems, initialIndex, src]);

  const [activeIndex, setActiveIndex] = useState(resolvedInitialIndex);
  const [copied, setCopied] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const suppressCloseClickRef = useRef(false);

  const safeIndex = Math.max(0, Math.min(activeIndex, galleryItems.length - 1));
  const activeItem = galleryItems[safeIndex] ?? { src, alt, fileRef };
  const isMulti = galleryItems.length > 1;

  const computeAvailableSize = useCallback(
    (stageEl: HTMLDivElement) => {
      const narrow = stageEl.clientWidth <= 640;
      const padX = narrow ? 32 : isMulti ? 156 : 72;
      const padY = narrow ? 20 : 36;
      return {
        width: narrow
          ? Math.max(120, stageEl.clientWidth - padX)
          : Math.max(120, Math.min(stageEl.clientWidth - padX, 1140)),
        height: Math.max(120, stageEl.clientHeight - padY),
      };
    },
    [isMulti],
  );

  const handleDragMovedEnd = useCallback(() => {
    suppressCloseClickRef.current = true;
    window.setTimeout(() => {
      suppressCloseClickRef.current = false;
    }, 0);
  }, []);

  const stage = useZoomPanStage({
    naturalWidth: naturalSize?.width ?? null,
    naturalHeight: naturalSize?.height ?? null,
    computeAvailableSize,
    wheelRequiresModifier: false,
    onDragMovedEnd: handleDragMovedEnd,
  });

  const media = useRelayMediaUrl(activeItem.src);
  const effectiveSrc = media.resolvedUrl;

  useEffect(() => {
    setActiveIndex(resolvedInitialIndex);
    stage.handleFit();
    setCopied(false);
  }, [stage.handleFit, resolvedInitialIndex, src]);

  useEffect(() => {
    setNaturalSize(null);
    stage.handleFit();
    setCopied(false);
  }, [effectiveSrc, stage.handleFit]);

  useLightboxGallerySync({
    isMulti, galleryItems, safeIndex, stripRef, imgRef, effectiveSrc, setNaturalSize,
  });

  const handlePrev = useCallback(() => setActiveIndex((prev) => (prev > 0 ? prev - 1 : prev)), []);
  const handleNext = useCallback(
    () => setActiveIndex((prev) => (prev < galleryItems.length - 1 ? prev + 1 : prev)),
    [galleryItems.length],
  );
  const handleZoomToActual = useCallback(() => stage.zoomTo(1), [stage.zoomTo]);

  useImageLightboxKeyboard({
    isMulti, onClose, onPrev: handlePrev, onNext: handleNext,
    onZoomIn: stage.handleZoomIn, onZoomOut: stage.handleZoomOut,
    onFit: stage.handleFit, onZoomToActual: handleZoomToActual,
  });

  return {
    galleryItems, safeIndex, activeItem, isMulti, copied, setCopied, setActiveIndex,
    setNaturalSize, imgRef, stripRef, suppressCloseClickRef, stage, effectiveSrc,
    mediaLoading: media.loading, mediaFailed: media.failed,
    mediaMimeType: media.mimeType, mediaResized: media.resized,
    handlePrev, handleNext,
  };
}

export function ImageLightbox({
  src,
  alt,
  fileRef,
  items,
  initialIndex,
  hideSaveWork,
  onOpenFile,
  onClose,
}: ImageLightboxProps) {
  const { L } = useI18n();
  const desktopTopInset = useDesktopTitlebarInset();
  const fileActions = useFileActions();
  const ctrl = useImageLightboxController({ src, alt, fileRef, items, initialIndex, onClose });
  const activeFileRef = useResolvedToolImagePath(ctrl.activeItem.src, ctrl.activeItem.fileRef);
  const displayTitle = ctrl.activeItem.alt || L("图片预览", "Image preview");
  const stageClass = [
    "img-lb-stage",
    ctrl.stage.canPan ? "is-pannable" : "",
    ctrl.stage.dragging ? "is-dragging" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <div
      className="md-lightbox-backdrop img-lb-backdrop"
      style={desktopTopInset > 0 ? { top: `${desktopTopInset}px` } : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={displayTitle}
      onClick={() => { if (!ctrl.suppressCloseClickRef.current) onClose(); }}
    >
      <ImageLightboxTopBar
        displayTitle={displayTitle} isMulti={ctrl.isMulti} safeIndex={ctrl.safeIndex}
        totalCount={ctrl.galleryItems.length} effectiveScale={ctrl.stage.effectiveScale}
        pct={ctrl.stage.pct} isAtFit={ctrl.stage.isAtFit} copied={ctrl.copied}
        downloadHref={ctrl.effectiveSrc ? buildSafeDownloadHref(ctrl.effectiveSrc) : ""}
        downloadName={resolveImageDownloadName(ctrl.activeItem.alt, ctrl.mediaMimeType, ctrl.mediaResized)}
        isResizedPreview={ctrl.mediaResized}
        activeItem={ctrl.activeItem} activeFileRef={activeFileRef} hideSaveWork={hideSaveWork}
        fileActions={fileActions} onZoomOut={ctrl.stage.handleZoomOut}
        onToggleFitOrActual={ctrl.stage.handleToggleFitOrActual} onZoomIn={ctrl.stage.handleZoomIn}
        onFit={ctrl.stage.handleFit}
        onCopyImage={() => {
          if (!ctrl.effectiveSrc) return;
          void copyImageUrlAsPng(ctrl.effectiveSrc).then((ok) => {
            if (!ok) return;
            ctrl.setCopied(true);
            window.setTimeout(() => ctrl.setCopied(false), 1200);
          });
        }}
        onOpenFile={onOpenFile} onClose={onClose}
      />
      <ImageLightboxStage
        isMulti={ctrl.isMulti} hasPrev={ctrl.safeIndex > 0}
        hasNext={ctrl.safeIndex < ctrl.galleryItems.length - 1}
        stageClass={stageClass} stage={ctrl.stage} imgRef={ctrl.imgRef}
        effectiveSrc={ctrl.effectiveSrc} mediaLoading={ctrl.mediaLoading} mediaFailed={ctrl.mediaFailed}
        activeItem={ctrl.activeItem}
        activeFileRef={activeFileRef} fileActions={fileActions}
        onPrev={ctrl.handlePrev} onNext={ctrl.handleNext} onNaturalSize={ctrl.setNaturalSize}
      />
      <ImageLightboxFilmstrip
        galleryItems={ctrl.galleryItems} safeIndex={ctrl.safeIndex}
        stripRef={ctrl.stripRef} onSelect={ctrl.setActiveIndex}
      />
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
