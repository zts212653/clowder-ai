import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { computeFitScale } from "./svgNormalize";

export const MIN_STAGE_ZOOM = 0.2;
export const MAX_STAGE_ZOOM = 5;
const ZOOM_STEP = 1.25;

function clampZoom(v: number): number {
  return Math.max(MIN_STAGE_ZOOM, Math.min(MAX_STAGE_ZOOM, Math.round(v * 1000) / 1000));
}

export interface UseZoomPanStageOptions {
  naturalWidth: number | null;
  naturalHeight: number | null;
  computeAvailableSize: (stage: HTMLDivElement) => { width: number; height: number };
  /** When true, only Ctrl/Cmd + wheel zooms (plain wheel scrolls). Defaults to false. */
  wheelRequiresModifier?: boolean;
  /** Invoked when a pointer drag ends after moving more than 4px. */
  onDragMovedEnd?: () => void;
}

function useStageFitScale(
  stageRef: React.RefObject<HTMLDivElement | null>,
  naturalWidth: number | null,
  naturalHeight: number | null,
  computeAvailableSize: (stage: HTMLDivElement) => { width: number; height: number },
) {
  const [fitScale, setFitScale] = useState(1);

  const recalcFit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || !naturalWidth || !naturalHeight) return;
    const { width: availW, height: availH } = computeAvailableSize(stage);
    const next = computeFitScale(naturalWidth, naturalHeight, availW, availH, {
      minScale: MIN_STAGE_ZOOM,
      maxFitScale: 1,
    });
    setFitScale((prev) => (Math.abs(prev - next) < 0.002 ? prev : next));
  }, [stageRef, computeAvailableSize, naturalHeight, naturalWidth]);

  useLayoutEffect(() => {
    recalcFit();
    const stage = stageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(recalcFit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [stageRef, recalcFit]);

  return fitScale;
}

function useStagePointerPan(
  stageRef: React.RefObject<HTMLDivElement | null>,
  canPan: boolean,
  onDragMovedEnd?: () => void,
) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null>(null);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canPan) return;
    const stage = stageRef.current;
    if (!stage) return;
    e.preventDefault();
    stage.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
      moved: false,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || !stage || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
    stage.scrollLeft = drag.scrollLeft - dx;
    stage.scrollTop = drag.scrollTop - dy;
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.moved && onDragMovedEnd) onDragMovedEnd();
    dragRef.current = null;
    setDragging(false);
    if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
  };

  return { dragging, handlePointerDown, handlePointerMove, endDrag };
}

function useStageWheelZoom(
  stageRef: React.RefObject<HTMLDivElement | null>,
  effectiveScale: number,
  wheelRequiresModifier: boolean,
  zoomTo: (nextScale: number, anchor?: { x: number; y: number }) => void,
) {
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (wheelRequiresModifier && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      zoomTo(effectiveScale * Math.exp(-e.deltaY * 0.0025), {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [stageRef, effectiveScale, wheelRequiresModifier, zoomTo]);
}

/**
 * Identity-free zoom + focal-point scroll anchor + pointer drag-to-pan stage hook.
 * Shared by portaled lightbox stages without coupling their UI shells or feature sets.
 */
export function useZoomPanStage({
  naturalWidth,
  naturalHeight,
  computeAvailableSize,
  wheelRequiresModifier = false,
  onDragMovedEnd,
}: UseZoomPanStageOptions) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [manualScale, setManualScale] = useState<number | null>(null);
  const [canPan, setCanPan] = useState(false);

  const pendingAnchorRef = useRef<{
    ratio: number;
    anchorX: number;
    anchorY: number;
    prevScrollLeft: number;
    prevScrollTop: number;
  } | null>(null);

  const fitScale = useStageFitScale(stageRef, naturalWidth, naturalHeight, computeAvailableSize);
  const effectiveScale = manualScale ?? fitScale;
  const scaledWidth =
    naturalWidth && naturalWidth > 0 ? Math.max(1, Math.round(naturalWidth * effectiveScale)) : null;
  const scaledHeight =
    naturalHeight && naturalHeight > 0
      ? Math.max(1, Math.round(naturalHeight * effectiveScale))
      : null;

  // Apply focal-point scroll preservation and update pannable indicator after layout.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const pending = pendingAnchorRef.current;
    if (pending) {
      pendingAnchorRef.current = null;
      const nextLeft = (pending.prevScrollLeft + pending.anchorX) * pending.ratio - pending.anchorX;
      const nextTop = (pending.prevScrollTop + pending.anchorY) * pending.ratio - pending.anchorY;
      stage.scrollLeft = Math.max(0, nextLeft);
      stage.scrollTop = Math.max(0, nextTop);
    }
    setCanPan(
      stage.scrollWidth > stage.clientWidth + 2 || stage.scrollHeight > stage.clientHeight + 2,
    );
  }, [scaledWidth, scaledHeight, fitScale]);

  const zoomTo = useCallback(
    (nextScale: number, anchor?: { x: number; y: number }) => {
      const clamped = clampZoom(nextScale);
      const stage = stageRef.current;
      if (stage && effectiveScale > 0 && Math.abs(clamped - effectiveScale) > 0.001) {
        pendingAnchorRef.current = {
          ratio: clamped / effectiveScale,
          anchorX: anchor ? anchor.x : stage.clientWidth / 2,
          anchorY: anchor ? anchor.y : stage.clientHeight / 2,
          prevScrollLeft: stage.scrollLeft,
          prevScrollTop: stage.scrollTop,
        };
      }
      setManualScale(clamped);
    },
    [effectiveScale],
  );

  const handleZoomIn = useCallback(() => zoomTo(effectiveScale * ZOOM_STEP), [effectiveScale, zoomTo]);
  const handleZoomOut = useCallback(() => zoomTo(effectiveScale / ZOOM_STEP), [effectiveScale, zoomTo]);
  const handleFit = useCallback(() => setManualScale(null), []);
  const handleToggleFitOrActual = useCallback(() => {
    if (Math.abs(effectiveScale - 1) > 0.02) zoomTo(1);
    else if (Math.abs(fitScale - 1) > 0.02) setManualScale(null);
    else zoomTo(1.6);
  }, [effectiveScale, fitScale, zoomTo]);

  useStageWheelZoom(stageRef, effectiveScale, wheelRequiresModifier, zoomTo);
  const pointerPan = useStagePointerPan(stageRef, canPan, onDragMovedEnd);

  return {
    stageRef, fitScale, manualScale, effectiveScale, scaledWidth, scaledHeight, canPan,
    isAtFit: manualScale === null || Math.abs(effectiveScale - fitScale) < 0.015,
    pct: Math.round(effectiveScale * 100),
    zoomTo, handleZoomIn, handleZoomOut, handleFit, handleToggleFitOrActual,
    ...pointerPan,
  };
}
