import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { isWindowsDesktopChrome } from "../lib/desktopBridge";
import { dotsPainter, pawPainter, progressPainter, subscribeWorkingTicker } from "../lib/workingTicker";

export interface WorkingIndicatorProps {
  /** Pixel diameter of the indicator (default 13, aligned with 13.5px sidebar titles). */
  size?: number;
  /** Take up only the 7px width of a status dot, so titles line up in lists that mix paws and dots. */
  dotSlot?: boolean;
  tone?: "accent" | "inherit";
  className?: string;
  style?: CSSProperties;
  title?: string;
  "aria-label"?: string;
}

/** Smooth theme-colored kneading cat paw indicator shared across all platforms. */
export function WorkingIndicator({
  size = 13,
  dotSlot = false,
  tone = "accent",
  className,
  style,
  title,
  "aria-label": ariaLabel,
}: WorkingIndicatorProps) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && isWindowsDesktopChrome()) {
      return subscribeWorkingTicker(el, pawPainter(el.children));
    }
  }, []);
  const cls = ["working-ring", tone === "inherit" && "is-inherit", className].filter(Boolean).join(" ");
  const isAnnounced = Boolean(ariaLabel);
  return (
    <span
      ref={ref}
      className={cls}
      style={{ width: size, height: size, marginInline: dotSlot ? (7 - size) / 2 : undefined, ...style }}
      title={title}
      role={isAnnounced ? "status" : undefined}
      aria-label={ariaLabel}
      aria-hidden={isAnnounced ? undefined : true}
    >
      <svg
        className="working-paw-pad"
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="currentColor"
        aria-hidden="true"
      >
        <path d="M4.5 10.8 C4.5 9.0 6.0 7.7 8.0 7.7 C10.0 7.7 11.5 9.0 11.5 10.8 C11.5 12.4 10.2 13.3 8.8 13.1 C8.3 13.0 7.7 13.0 7.2 13.1 C5.8 13.3 4.5 12.4 4.5 10.8 Z" />
      </svg>
      <span className="working-paw-toe is-toe-0" aria-hidden="true" />
      <span className="working-paw-toe is-toe-1" aria-hidden="true" />
      <span className="working-paw-toe is-toe-2" aria-hidden="true" />
    </span>
  );
}

export function RefreshSpinner({
  active,
  strokeWidth,
  ...props
}: Omit<WorkingIndicatorProps, "dotSlot"> & {
  active: boolean;
  strokeWidth?: number;
}) {
  return active ? (
    <WorkingIndicator {...props} tone="inherit" />
  ) : (
    <RefreshCw aria-hidden="true" {...props} strokeWidth={strokeWidth} />
  );
}

export function WaitingDots({ label, children }: { label?: string; children?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && isWindowsDesktopChrome()) {
      return subscribeWorkingTicker(el, dotsPainter(el.children));
    }
  }, []);
  return (
    <span
      ref={ref}
      className={label ? "msg-wait-dots" : "working-routing-dots"}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <i />
      <i />
      <i />
      {children}
    </span>
  );
}

export function ProgressFill({ pct }: { pct: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const unknown = pct === 0;
  useLayoutEffect(() => {
    const el = ref.current;
    if (unknown && el && isWindowsDesktopChrome()) return subscribeWorkingTicker(el, progressPainter(el));
  }, [unknown]);
  return (
    <div
      ref={ref}
      className={unknown ? "cli-progress-fill is-indeterminate" : "cli-progress-fill"}
      style={pct > 0 ? { width: pct + "%" } : undefined}
    />
  );
}
