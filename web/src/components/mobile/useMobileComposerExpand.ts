import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { resolveSheetDragRelease } from "../../lib/mobileSheet";

export function useMobileComposerExpandDrag(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  expanded: boolean,
  setExpanded: Dispatch<SetStateAction<boolean>>,
) {
  const [dragging, setDragging] = useState(false);
  const [dragHeightPx, setDragHeightPx] = useState<number | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocity: number;
    startHeight: number;
    moved: boolean;
  } | null>(null);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const startHeight = Math.max(
        24,
        Math.round(inputRef.current?.getBoundingClientRect().height ?? 24),
      );
      dragRef.current = {
        pointerId: e.pointerId,
        startY: e.clientY,
        lastY: e.clientY,
        lastTime: performance.now(),
        velocity: 0,
        startHeight,
        moved: false,
      };
    },
    [inputRef],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      const tr = dragRef.current;
      if (!tr || tr.pointerId !== e.pointerId) return;
      const now = performance.now();
      const dt = Math.max(1, now - tr.lastTime);
      tr.velocity = (e.clientY - tr.lastY) / dt;
      tr.lastY = e.clientY;
      tr.lastTime = now;
      const deltaY = e.clientY - tr.startY;
      if (!tr.moved && Math.abs(deltaY) <= 6) return;
      if (!tr.moved) {
        tr.moved = true;
        setDragging(true);
      }
      if (!expanded) {
        const maxH = Math.max(220, Math.round(window.innerHeight * 0.62));
        const nextH =
          deltaY < 0
            ? Math.min(maxH, Math.round(tr.startHeight - deltaY))
            : tr.startHeight;
        setDragHeightPx(nextH);
      } else {
        setDragOffsetY(deltaY > 0 ? Math.min(260, Math.round(deltaY)) : 0);
      }
    },
    [expanded],
  );

  const finishDrag = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
      const tr = dragRef.current;
      if (!tr || tr.pointerId !== e.pointerId) return;
      dragRef.current = null;
      const deltaY = e.clientY - tr.startY;
      const wasMoved = tr.moved;
      setDragging(false);
      setDragHeightPx(null);
      setDragOffsetY(0);
      if (cancelled) return;
      if (!wasMoved) {
        setExpanded((v) => !v);
        return;
      }
      const decision = resolveSheetDragRelease({
        offsetY: deltaY,
        velocityPxPerMs: tr.velocity,
        sheetHeight: Math.round(window.innerHeight * 0.8),
        dismissible: false,
        expandable: true,
        expanded,
      });
      if (decision.action === "expand") setExpanded(true);
      else if (decision.action === "collapse") setExpanded(false);
    },
    [expanded, setExpanded],
  );

  return {
    dragging,
    dragHeightPx,
    dragOffsetY,
    grabHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (e: ReactPointerEvent<HTMLButtonElement>) => finishDrag(e, false),
      onPointerCancel: (e: ReactPointerEvent<HTMLButtonElement>) => finishDrag(e, true),
    },
  };
}
