import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { useI18n } from "../lib/i18n";
import { paneDragWidth } from "../lib/paneWidth";
import "./PaneResizer.css";

interface PaneResizerProps {
  /** Which side of the workspace the resized pane lives on.
   *  "left": dragging right widens the pane.
   *  "right": dragging left widens the pane.
   */
  side: "left" | "right";
  variant: "gutter" | "edge" | "reading";
  width: number;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  label: string;
  tooltip?: string;
  onChange: (nextWidth: number) => void;
  onCommit: (finalWidth: number) => void;
  onReset: () => void;
}

const KEYBOARD_STEP_PX = 16;
const KEYBOARD_FAST_STEP_PX = 32;

function syncResizerGripY(el: HTMLDivElement, clientY: number) {
  const rect = el.getBoundingClientRect();
  const clamped = Math.max(30, Math.min(Math.max(30, rect.height - 30), clientY - rect.top));
  el.style.setProperty("--resizer-y", `${Math.round(clamped)}px`);
}

function usePaneResizerDrag({
  side,
  reading,
  trackGripY,
  width,
  clamp,
  onChange,
  onCommit,
  onReset,
}: {
  side: "left" | "right";
  reading: boolean;
  trackGripY: boolean;
  width: number;
  clamp: (v: number) => number;
  onChange: (nextWidth: number) => void;
  onCommit: (finalWidth: number) => void;
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    if (!dragging) return;
    document.body.classList.add("is-col-resizing");
    return () => {
      document.body.classList.remove("is-col-resizing");
    };
  }, [dragging]);

  const finishDrag = (el: HTMLDivElement | null, pointerId?: number) => {
    const st = dragRef.current;
    if (!st) return;
    if (pointerId !== undefined && st.pointerId !== pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (el && el.hasPointerCapture(st.pointerId)) {
      try {
        el.releasePointerCapture(st.pointerId);
      } catch {
        // Ignore if capture was already lost
      }
    }
    if (st.moved) onCommit(st.latestWidth);
  };

  return {
    dragging,
    pointerHandlers: {
      onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        if (trackGripY) syncResizerGripY(e.currentTarget, e.clientY);
        dragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startWidth: width,
          latestWidth: width,
          moved: false,
        };
        setDragging(true);
      },
      onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
        const st = dragRef.current;
        if (!st || st.pointerId !== e.pointerId) return;
        if (trackGripY) syncResizerGripY(e.currentTarget, e.clientY);
        const next = clamp(paneDragWidth(st.startWidth, e.clientX - st.startX, side, reading));
        if (next !== st.latestWidth) {
          st.latestWidth = next;
          st.moved = true;
          onChange(next);
        }
      },
      onPointerUp: (e: PointerEvent<HTMLDivElement>) => finishDrag(e.currentTarget, e.pointerId),
      onPointerCancel: (e: PointerEvent<HTMLDivElement>) => finishDrag(e.currentTarget, e.pointerId),
      onLostPointerCapture: (e: PointerEvent<HTMLDivElement>) => finishDrag(e.currentTarget),
      onDoubleClick: (e: MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        dragRef.current = null;
        setDragging(false);
        onReset();
      },
    },
  };
}

export function PaneResizer({
  side,
  variant,
  width,
  defaultWidth,
  minWidth,
  maxWidth,
  label,
  tooltip,
  onChange,
  onCommit,
  onReset,
}: PaneResizerProps) {
  const { L } = useI18n();
  const reading = variant === "reading";
  const gutter = variant === "gutter";
  const variantClass = reading ? "is-reading" : gutter ? "is-gutter" : "is-edge";
  const clamp = (value: number) =>
    Math.max(minWidth, Math.min(Math.max(minWidth, maxWidth), Math.round(value)));

  const { dragging, pointerHandlers } = usePaneResizerDrag({
    side, reading, trackGripY: gutter, width, clamp, onChange, onCommit, onReset,
  });

  const resolvedTitle =
    tooltip !== undefined
      ? tooltip
      : gutter
        ? undefined
        : L(`${label}（双击恢复默认）`, `${label} (double-click to reset)`);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={minWidth}
      aria-valuemax={Math.max(minWidth, maxWidth)}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      title={resolvedTitle}
      className={`pane-resizer ${variantClass}${dragging ? " is-dragging" : ""}`}
      {...pointerHandlers}
      onKeyDown={(e) => {
        const step = e.shiftKey ? KEYBOARD_FAST_STEP_PX : KEYBOARD_STEP_PX;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          const dir = e.key === "ArrowRight" ? 1 : -1;
          const isLeft = side === "left";
          const signedDelta = (isLeft !== reading ? 1 : -1) * dir * step;
          const next = clamp(width + signedDelta);
          onChange(next);
          onCommit(next);
        } else if (e.key === "Home" || e.key === "0") {
          e.preventDefault();
          if (reading) return onReset();
          const next = clamp(defaultWidth);
          onChange(next);
          onCommit(next);
        }
      }}
    >
      {gutter && dragging && (
        <span className="pane-resizer-readout" aria-hidden="true">
          {Math.round(width)}px
        </span>
      )}
    </div>
  );
}
