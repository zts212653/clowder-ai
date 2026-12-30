import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { computeSelectPopoverPosition } from "../../lib/selectField";

export interface MemberPopoverPortalProps {
  anchorRef: RefObject<HTMLElement | null>;
  align?: "left" | "right";
  gap?: number;
  className: string;
  role?: "menu" | "dialog";
  ariaLabel?: string;
  children: ReactNode;
}

export function MemberPopoverPortal({
  anchorRef,
  align = "left",
  gap = 4,
  className,
  role = "menu",
  ariaLabel,
  children,
}: MemberPopoverPortalProps) {
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const syncPos = useCallback(() => {
    const anchor = anchorRef.current;
    const pop = popRef.current;
    if (!anchor || !pop) return;
    const next = computeSelectPopoverPosition(
      anchor.getBoundingClientRect(),
      pop.offsetWidth,
      pop.offsetHeight,
      { width: window.innerWidth, height: window.innerHeight },
      align,
      gap,
    );
    setPos((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : { top: next.top, left: next.left }));
  }, [anchorRef, align, gap]);

  useLayoutEffect(() => {
    syncPos();
    const onScroll = (e: Event) => {
      if (popRef.current && e.target instanceof Node && popRef.current.contains(e.target)) return;
      syncPos();
    };
    window.addEventListener("resize", syncPos);
    window.addEventListener("scroll", onScroll, true);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncPos) : null;
    if (ro && popRef.current) ro.observe(popRef.current);
    return () => {
      window.removeEventListener("resize", syncPos);
      window.removeEventListener("scroll", onScroll, true);
      ro?.disconnect();
    };
  }, [syncPos]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={popRef}
      role={role}
      aria-label={ariaLabel}
      className={`custom-pop member-pop-portal ${className}`}
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}
