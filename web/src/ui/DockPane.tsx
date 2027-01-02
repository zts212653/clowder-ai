import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  DOCK_EXIT_FALLBACK_MS,
  finishDockExit,
  initialDockPhase,
  isDockRendered,
  nextDockPhaseOnToggle,
  prefersReducedMotion,
  type DockPhase,
} from "../lib/dockMotion";
import "./DockPane.css";

export interface DockPaneProps {
  open: boolean;
  side: "left" | "right" | "bottom";
  /** Target width (left/right) in px; omit for auto-sized grid tracks (e.g. bottom drawers). */
  size?: number;
  /** Keep children mounted while closed to preserve scroll/filter state (e.g. Sidebar). */
  keepMounted?: boolean;
  /** Slide over sibling content instead of reflowing layout on narrow viewports. */
  overlay?: boolean;
  /** Full-stage expanded override (e.g. expanded workbench tab). */
  expanded?: boolean;
  className?: string;
  children: ReactNode;
}

export function DockPane({
  open,
  side,
  size,
  keepMounted = false,
  overlay = false,
  expanded = false,
  className,
  children,
}: DockPaneProps) {
  const [phase, setPhase] = useState<DockPhase>(() => initialDockPhase(open, keepMounted));
  const lastContentRef = useRef<ReactNode>(null);
  const lastSizeRef = useRef<number | undefined>(size);

  if (open && children != null) {
    lastContentRef.current = children;
    lastSizeRef.current = size;
  } else if (phase === "unmounted") {
    lastContentRef.current = null;
  }

  useEffect(() => {
    const reduced = prefersReducedMotion();
    setPhase((prev) => nextDockPhaseOnToggle(prev, open, keepMounted, reduced));
  }, [open, keepMounted]);

  useEffect(() => {
    if (phase === "entering") {
      let innerRaf = 0;
      const outerRaf = window.requestAnimationFrame(() => {
        innerRaf = window.requestAnimationFrame(() => {
          setPhase((curr) => (curr === "entering" ? "open" : curr));
        });
      });
      return () => {
        window.cancelAnimationFrame(outerRaf);
        if (innerRaf) window.cancelAnimationFrame(innerRaf);
      };
    }
    if (phase === "closing") {
      const timer = window.setTimeout(() => {
        setPhase((curr) => finishDockExit(curr, keepMounted));
      }, DOCK_EXIT_FALLBACK_MS);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [phase, keepMounted]);

  if (!isDockRendered(phase)) return null;

  const effectiveSize = size ?? (phase === "closing" ? lastSizeRef.current : undefined);
  const renderedChildren = children ?? (phase === "closing" ? lastContentRef.current : null);
  const autoSize = side !== "bottom" && effectiveSize === undefined;
  const style =
    effectiveSize !== undefined ? ({ "--dock-size": `${effectiveSize}px` } as CSSProperties) : undefined;

  return (
    <div
      className={className ? `dock-pane ${className}` : "dock-pane"}
      data-side={side}
      data-state={phase}
      data-auto-size={autoSize ? "true" : undefined}
      data-overlay={overlay ? "true" : undefined}
      data-expanded={expanded ? "true" : undefined}
      style={style}
      aria-hidden={phase === "closed" || phase === "closing" ? true : undefined}
    >
      <div className="dock-pane-inner">{renderedChildren}</div>
    </div>
  );
}
