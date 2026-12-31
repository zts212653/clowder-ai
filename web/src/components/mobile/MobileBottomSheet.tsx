import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  computeSheetDragOffset,
  computeSheetScrimOpacity,
  resolveSheetDragRelease,
} from "../../lib/mobileSheet";
import { useHarmonyDismiss } from "../../lib/harmonyBridge";
import "./MobileBottomSheet.css";

interface MobileBottomSheetProps {
  open: boolean;
  onClose: () => void;
  dismissible?: boolean;
  expandable?: boolean;
  initialExpanded?: boolean;
  ariaLabel?: string;
  header: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}

interface DragTracker {
  active: boolean;
  source: "handle" | "body";
  startY: number;
  startX: number;
  lastY: number;
  lastTime: number;
  velocity: number;
  lockedVertical: boolean;
  rejected: boolean;
}

function lockDragVerticalAxis(
  tr: DragTracker,
  clientX: number,
  clientY: number,
  bodyEl: HTMLDivElement | null,
): boolean {
  if (tr.lockedVertical) return true;
  const rawDx = clientX - tr.startX;
  const rawDy = clientY - tr.startY;
  if (Math.abs(rawDx) > 8 && Math.abs(rawDx) > Math.abs(rawDy)) {
    tr.rejected = true;
    return false;
  }
  if (Math.abs(rawDy) < 6) return false;
  if (tr.source === "body") {
    // Only hijack body scroll when already at top and pulling downward
    if (rawDy <= 0 || (bodyEl && bodyEl.scrollTop > 1)) {
      tr.rejected = true;
      return false;
    }
    // Re-anchor startY so the sheet doesn't jump by the initial slop
    tr.startY = clientY;
  }
  tr.lockedVertical = true;
  return true;
}

interface UseSheetDragHandlersOptions {
  sheetRef: React.RefObject<HTMLElement | null>;
  bodyRef: React.RefObject<HTMLDivElement | null>;
  dismissible: boolean;
  expandable: boolean;
  expanded: boolean;
  closing: boolean;
  dragging: boolean;
  dragOffsetRef: React.MutableRefObject<number>;
  setDragOffsetY: (v: number) => void;
  setDragging: (v: boolean) => void;
  setExpanded: (v: boolean) => void;
  animateClose: () => void;
}

function createDragTracker(clientX: number, clientY: number, source: "handle" | "body"): DragTracker {
  return {
    active: true,
    source,
    startX: clientX,
    startY: clientY,
    lastY: clientY,
    lastTime: performance.now(),
    velocity: 0,
    lockedVertical: source === "handle",
    rejected: false,
  };
}

function useSheetDragHandlers({
  sheetRef,
  bodyRef,
  dismissible,
  expandable,
  expanded,
  closing,
  dragging,
  dragOffsetRef,
  setDragOffsetY,
  setDragging,
  setExpanded,
  animateClose,
}: UseSheetDragHandlersOptions) {
  const didDragRef = useRef(false);
  const dragRef = useRef<DragTracker | null>(null);

  const startDrag = useCallback(
    (clientX: number, clientY: number, source: "handle" | "body") => {
      if (closing) return;
      didDragRef.current = false;
      dragRef.current = createDragTracker(clientX, clientY, source);
    },
    [closing],
  );

  const moveDrag = useCallback(
    (clientX: number, clientY: number, preventDefault?: () => void) => {
      const tr = dragRef.current;
      if (!tr || !tr.active || tr.rejected) return;
      if (!lockDragVerticalAxis(tr, clientX, clientY, bodyRef.current)) return;

      const now = performance.now();
      const dt = Math.max(1, now - tr.lastTime);
      tr.velocity = tr.velocity * 0.45 + ((clientY - tr.lastY) / dt) * 0.55;
      tr.lastY = clientY;
      tr.lastTime = now;

      const deltaY = clientY - tr.startY;
      if (tr.source === "body" && deltaY <= 0) {
        dragOffsetRef.current = 0;
        setDragOffsetY(0);
        setDragging(false);
        return;
      }
      if (Math.abs(deltaY) >= 6) didDragRef.current = true;
      const nextOffset = computeSheetDragOffset(deltaY, { dismissible, expandable, expanded });
      if (preventDefault) preventDefault();
      if (!dragging) setDragging(true);
      dragOffsetRef.current = nextOffset;
      setDragOffsetY(nextOffset);
    },
    [bodyRef, dismissible, expandable, expanded, dragging, dragOffsetRef, setDragOffsetY, setDragging],
  );

  const endDrag = useCallback(() => {
    const tr = dragRef.current;
    dragRef.current = null;
    if (!tr || !tr.active || tr.rejected || !tr.lockedVertical) {
      setDragging(false);
      return;
    }
    const height = sheetRef.current?.getBoundingClientRect().height || 440;
    const decision = resolveSheetDragRelease({
      offsetY: dragOffsetRef.current, velocityPxPerMs: tr.velocity,
      sheetHeight: height, dismissible, expandable, expanded,
    });
    if (decision.action === "dismiss") {
      animateClose();
      return;
    }
    setDragging(false);
    setDragOffsetY(0);
    dragOffsetRef.current = 0;
    if (decision.action === "expand") setExpanded(true);
    else if (decision.action === "collapse") setExpanded(false);
  }, [
    sheetRef, dragOffsetRef, dismissible, expandable, expanded,
    animateClose, setDragging, setDragOffsetY, setExpanded,
  ]);

  return { didDragRef, dragRef, startDrag, moveDrag, endDrag };
}

function createSheetChromeHandlers(
  dragRef: React.MutableRefObject<DragTracker | null>,
  startDrag: (x: number, y: number, src: "handle" | "body") => void,
  moveDrag: (x: number, y: number, preventDefault?: () => void) => void,
  endDrag: () => void,
) {
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    startDrag(e.clientX, e.clientY, "handle");
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current?.active || dragRef.current.source !== "handle") return;
    moveDrag(e.clientX, e.clientY);
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current?.active || dragRef.current.source !== "handle") return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    endDrag();
  };
  return { onPointerDown, onPointerMove, onPointerUp };
}

function createSheetBodyTouchHandlers(
  bodyRef: React.RefObject<HTMLDivElement | null>,
  dragRef: React.MutableRefObject<DragTracker | null>,
  startDrag: (x: number, y: number, src: "handle" | "body") => void,
  moveDrag: (x: number, y: number, preventDefault?: () => void) => void,
  endDrag: () => void,
) {
  return {
    onTouchStart: (e: ReactTouchEvent<HTMLDivElement>) => {
      if (e.touches.length !== 1) return;
      if (bodyRef.current && bodyRef.current.scrollTop > 1) return;
      startDrag(e.touches[0].clientX, e.touches[0].clientY, "body");
    },
    onTouchMove: (e: ReactTouchEvent<HTMLDivElement>) => {
      if (e.touches.length !== 1 || !dragRef.current?.active || dragRef.current.source !== "body") {
        return;
      }
      moveDrag(e.touches[0].clientX, e.touches[0].clientY, () => {
        if (e.cancelable) e.preventDefault();
      });
    },
    onTouchEnd: () => {
      if (dragRef.current?.source === "body") endDrag();
    },
  };
}

function buildSheetSurfaceStyles(
  dragOffsetY: number,
  dragging: boolean,
  closing: boolean,
  sheetHeight: number,
): { sheetStyle: CSSProperties; scrimStyle: CSSProperties } {
  const scrimOpacity = closing ? 0 : computeSheetScrimOpacity(dragOffsetY, sheetHeight);
  return {
    sheetStyle: {
      transform: dragOffsetY !== 0 ? `translate3d(0, ${dragOffsetY}px, 0)` : undefined,
      transition: dragging
        ? "none"
        : closing
          ? "transform 165ms cubic-bezier(0.32, 0.72, 0, 1)"
          : "transform 220ms cubic-bezier(0.22, 1, 0.36, 1), max-height 220ms cubic-bezier(0.22, 1, 0.36, 1)",
    },
    scrimStyle: {
      opacity: scrimOpacity,
      transition: dragging ? "none" : "opacity 170ms ease",
    },
  };
}

function useSheetCloseLifecycle({
  open,
  dismissible,
  initialExpanded,
  sheetRef,
  dragOffsetRef,
  setExpanded,
  setDragOffsetY,
  setDragging,
  onClose,
}: {
  open: boolean;
  dismissible: boolean;
  initialExpanded: boolean;
  sheetRef: React.RefObject<HTMLElement | null>;
  dragOffsetRef: React.MutableRefObject<number>;
  setExpanded: (v: boolean) => void;
  setDragOffsetY: (v: number) => void;
  setDragging: (v: boolean) => void;
  onClose: () => void;
}) {
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      setExpanded(initialExpanded);
      setDragOffsetY(0);
      dragOffsetRef.current = 0;
      setDragging(false);
      setClosing(false);
    }
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [open, initialExpanded, dragOffsetRef, setExpanded, setDragOffsetY, setDragging]);

  const animateClose = useCallback(() => {
    if (!dismissible || closing) return;
    setClosing(true);
    setDragging(false);
    const height = sheetRef.current?.getBoundingClientRect().height || 480;
    setDragOffsetY(height + 36);
    dragOffsetRef.current = height + 36;
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      setDragOffsetY(0);
      dragOffsetRef.current = 0;
      onClose();
    }, 165);
  }, [dismissible, closing, sheetRef, dragOffsetRef, setDragging, setDragOffsetY, onClose]);

  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        animateClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, dismissible, animateClose]);

  return { closing, animateClose };
}

/**
 * Interactive mobile bottom sheet with real finger-tracking gestures:
 * - Drag handle or header bar smoothly downward to dismiss, or upward to expand near full-height.
 * - Dragging downward from the top of the scrollable body seamlessly hands off into sheet dismissal.
 * - Tapping the handle toggles between default height and expanded height (when expandable).
 */
export function MobileBottomSheet({
  open,
  onClose,
  dismissible = true,
  expandable = true,
  initialExpanded = false,
  ariaLabel,
  header,
  children,
  footer,
  className = "",
}: MobileBottomSheetProps) {
  const sheetRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(initialExpanded);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragOffsetRef = useRef(0);

  const { closing, animateClose } = useSheetCloseLifecycle({
    open, dismissible, initialExpanded, sheetRef, dragOffsetRef,
    setExpanded, setDragOffsetY, setDragging, onClose,
  });

  useHarmonyDismiss(open && dismissible, animateClose);

  const { didDragRef, dragRef, startDrag, moveDrag, endDrag } = useSheetDragHandlers({
    sheetRef, bodyRef, dismissible, expandable, expanded, closing, dragging, dragOffsetRef,
    setDragOffsetY, setDragging, setExpanded, animateClose,
  });

  if (!open) return null;

  const chromeHandlers = createSheetChromeHandlers(dragRef, startDrag, moveDrag, endDrag);
  const bodyHandlers = createSheetBodyTouchHandlers(bodyRef, dragRef, startDrag, moveDrag, endDrag);
  const sheetHeight = sheetRef.current?.getBoundingClientRect().height || 460;
  const { sheetStyle, scrimStyle } = buildSheetSurfaceStyles(
    dragOffsetY, dragging, closing, sheetHeight,
  );

  return (
    <div
      className="m-bs-scrim"
      style={scrimStyle}
      onClick={() => { if (dismissible) animateClose(); }}
    >
      <section
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={`m-bs-sheet${expanded ? " is-expanded" : ""}${dragging ? " is-dragging" : ""}${className ? ` ${className}` : ""}`}
        style={sheetStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="m-bs-chrome"
          onPointerDown={chromeHandlers.onPointerDown}
          onPointerMove={chromeHandlers.onPointerMove}
          onPointerUp={chromeHandlers.onPointerUp}
          onPointerCancel={chromeHandlers.onPointerUp}
        >
          <div
            className="m-bs-handle-wrap"
            onClick={() => {
              if (didDragRef.current) {
                didDragRef.current = false;
                return;
              }
              if (expandable) setExpanded((v) => !v);
              else if (dismissible) animateClose();
            }}
            role="presentation"
          >
            <div className="m-bs-handle" />
          </div>
          <div className="m-bs-head">{header}</div>
        </div>

        <div
          ref={bodyRef}
          className="m-bs-body"
          onTouchStart={bodyHandlers.onTouchStart}
          onTouchMove={bodyHandlers.onTouchMove}
          onTouchEnd={bodyHandlers.onTouchEnd}
          onTouchCancel={bodyHandlers.onTouchEnd}
        >
          {children}
        </div>

        {footer && <div className="m-bs-footer">{footer}</div>}
      </section>
    </div>
  );
}
