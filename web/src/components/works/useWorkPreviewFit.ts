import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { useMobileDismiss } from "../../lib/mobileBack";
import { useWindowFullscreenShell } from "../../ui/useWindowFullscreen";
import type { WorkKind } from "../../lib/api";
import {
  buildWorkPreviewSrcDoc,
  mergeDetectedWideWidth,
  parseWorkPreviewMetrics,
  resolveWorkPreviewFit,
  type WorkPreviewFitMode,
} from "../../lib/workPreviewFit";

interface UseWorkPreviewFitArgs {
  workId: string;
  workKind?: WorkKind;
  activeWorkId?: string;
  activeVersion?: number;
  htmlMode: "preview" | "source";
  shouldProbeHtml: boolean;
  harmony: boolean;
  remoteHtml?: boolean;
  textContent: string | null;
  resetKey: string;
}

function useWindowExpandedShell(
  windowExpanded: boolean,
  fitMenuOpen: boolean,
  setFitMenuOpen: Dispatch<SetStateAction<boolean>>,
  setWindowExpanded: Dispatch<SetStateAction<boolean>>,
) {
  const handleEscape = useCallback(() => {
    if (fitMenuOpen) {
      setFitMenuOpen(false);
      return;
    }
    setWindowExpanded(false);
  }, [fitMenuOpen, setFitMenuOpen, setWindowExpanded]);
  return useWindowFullscreenShell(windowExpanded, handleEscape);
}

function useStageDimensions(
  stageRef: RefObject<HTMLDivElement | null>,
  windowExpanded: boolean,
  activeWorkId?: string,
  activeVersion?: number,
  htmlMode?: "preview" | "source",
) {
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", sync);
      return () => window.removeEventListener("resize", sync);
    }
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [stageRef, windowExpanded, activeWorkId, activeVersion, htmlMode]);

  return stageSize;
}

function useFitMenuPopover(
  fitMenuOpen: boolean,
  fitBtnRef: RefObject<HTMLButtonElement | null>,
  fitMenuRef: RefObject<HTMLDivElement | null>,
  setFitMenuOpen: Dispatch<SetStateAction<boolean>>,
) {
  const [fitMenuPos, setFitMenuPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!fitMenuOpen) {
      setFitMenuPos(null);
      return;
    }
    const position = () => {
      const btn = fitBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const menuW = 204;
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
      const top = Math.min(window.innerHeight - 190, rect.bottom + 6);
      setFitMenuPos({ top, left });
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [fitMenuOpen, fitBtnRef]);

  useEffect(() => {
    if (!fitMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (fitBtnRef.current?.contains(target) || fitMenuRef.current?.contains(target)) return;
      setFitMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFitMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [fitMenuOpen, fitBtnRef, fitMenuRef, setFitMenuOpen]);

  return fitMenuPos;
}

function useHtmlMetricsListener(
  workKind: WorkKind | undefined,
  htmlMode: "preview" | "source",
  htmlFrameId: string,
  htmlIframeRef: RefObject<HTMLIFrameElement | null>,
  htmlScaledRef: RefObject<boolean>,
  setMeasuredHeight: Dispatch<SetStateAction<number>>,
  setDetectedWideWidth: Dispatch<SetStateAction<number | null>>,
) {
  useEffect(() => {
    if (workKind !== "html" || htmlMode !== "preview") return;
    const onMessage = (ev: MessageEvent) => {
      if (!htmlIframeRef.current || ev.source !== htmlIframeRef.current.contentWindow) return;
      const metrics = parseWorkPreviewMetrics(ev.data, htmlFrameId);
      if (!metrics) return;
      if (metrics.naturalHeight > 0) {
        setMeasuredHeight((prev) => (Math.abs(prev - metrics.naturalHeight) > 8 ? metrics.naturalHeight : prev));
      }
      setDetectedWideWidth((prev) => mergeDetectedWideWidth(prev, metrics, htmlScaledRef.current));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [workKind, htmlMode, htmlFrameId, htmlIframeRef, htmlScaledRef, setMeasuredHeight, setDetectedWideWidth]);
}

export function useWorkPreviewFit(args: UseWorkPreviewFitArgs) {
  const { workId, workKind, activeWorkId, activeVersion, htmlMode, shouldProbeHtml, harmony, remoteHtml = false, textContent, resetKey } = args;
  const htmlFrameId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const htmlIframeRef = useRef<HTMLIFrameElement>(null);
  const fitBtnRef = useRef<HTMLButtonElement>(null);
  const fitMenuRef = useRef<HTMLDivElement>(null);

  const [windowExpanded, setWindowExpanded] = useState(false);
  const [fitMode, setFitMode] = useState<WorkPreviewFitMode>("auto");
  const [fitMenuOpen, setFitMenuOpen] = useState(false);
  useMobileDismiss(fitMenuOpen, () => setFitMenuOpen(false));
  useMobileDismiss(windowExpanded, () => setWindowExpanded(false));
  const [detectedWideWidth, setDetectedWideWidth] = useState<number | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState<number>(0);
  const [fitHintDismissed, setFitHintDismissed] = useState(false);

  useEffect(() => {
    setFitMode("auto");
    setFitMenuOpen(false);
    setDetectedWideWidth(null);
    setMeasuredHeight(0);
    setFitHintDismissed(false);
  }, [workId, resetKey]);

  useEffect(() => {
    setDetectedWideWidth(null);
    setMeasuredHeight(0);
    setFitHintDismissed(false);
  }, [activeWorkId, activeVersion]);

  const desktopTopInset = useWindowExpandedShell(windowExpanded, fitMenuOpen, setFitMenuOpen, setWindowExpanded);
  const stageSize = useStageDimensions(stageRef, windowExpanded, activeWorkId, activeVersion, htmlMode);
  const fitMenuPos = useFitMenuPopover(fitMenuOpen, fitBtnRef, fitMenuRef, setFitMenuOpen);

  const htmlFit = useMemo(
    () =>
      resolveWorkPreviewFit({
        mode: fitMode,
        stageWidth: stageSize.width,
        stageHeight: stageSize.height,
        windowExpanded,
        detectedWideWidth,
        measuredHeight,
      }),
    [fitMode, stageSize.width, stageSize.height, windowExpanded, detectedWideWidth, measuredHeight],
  );
  const htmlScaledRef = useRef(htmlFit.scaled);
  htmlScaledRef.current = htmlFit.scaled;
  useHtmlMetricsListener(workKind, htmlMode, htmlFrameId, htmlIframeRef, htmlScaledRef, setMeasuredHeight, setDetectedWideWidth);

  const htmlPreviewSrcDoc = useMemo(() => {
    if (!shouldProbeHtml || textContent === null) return null;
    const origin =
      typeof window !== "undefined" && (harmony || !remoteHtml) ? window.location.origin : "";
    return buildWorkPreviewSrcDoc(textContent, htmlFrameId, origin, harmony);
  }, [shouldProbeHtml, textContent, htmlFrameId, harmony, remoteHtml]);

  const toggleWindowExpanded = () => {
    setFitMenuOpen(false);
    setWindowExpanded((prev) => !prev);
  };
  const selectFitMode = (next: WorkPreviewFitMode) => {
    setFitMode(next);
    setFitMenuOpen(false);
    setFitHintDismissed(false);
  };

  return {
    stageRef, htmlIframeRef, fitBtnRef, fitMenuRef,
    windowExpanded, setWindowExpanded, desktopTopInset,
    fitMode, fitMenuOpen, setFitMenuOpen, fitMenuPos,
    fitHintDismissed, setFitHintDismissed,
    htmlFit, htmlPreviewSrcDoc, toggleWindowExpanded, selectFitMode,
  };
}
