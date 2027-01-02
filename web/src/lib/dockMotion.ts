/**
 * Pure presence state transitions for docked side/bottom panes.
 * Keeps mounted during exit so CSS transitions finish before unmount,
 * while collapsing synchronously when reduced motion is preferred.
 */

export type DockPhase = "unmounted" | "closed" | "entering" | "open" | "closing";

export const DOCK_MOTION_MS = 180;
export const DOCK_EXIT_FALLBACK_MS = DOCK_MOTION_MS + 40;

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function initialDockPhase(open: boolean, keepMounted: boolean): DockPhase {
  if (open) return "open";
  return keepMounted ? "closed" : "unmounted";
}

export function nextDockPhaseOnToggle(
  prev: DockPhase,
  open: boolean,
  keepMounted: boolean,
  reducedMotion: boolean,
): DockPhase {
  if (open) {
    if (prev === "open" || prev === "entering") return prev;
    if (reducedMotion) return "open";
    // Kept-mounted panes already exist at width/height 0, so switching straight
    // to "open" triggers the CSS transition without an extra entering frame.
    if (prev === "closed" || prev === "closing") return "open";
    return "entering";
  }
  if (prev === "unmounted" || prev === "closed") return prev;
  if (keepMounted) return "closed";
  if (reducedMotion) return "unmounted";
  return "closing";
}

export function finishDockExit(prev: DockPhase, keepMounted: boolean): DockPhase {
  if (prev !== "closing") return prev;
  return keepMounted ? "closed" : "unmounted";
}

export function isDockRendered(phase: DockPhase): boolean {
  return phase !== "unmounted";
}
