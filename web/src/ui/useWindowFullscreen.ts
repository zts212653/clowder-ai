import { useEffect, useLayoutEffect, useState } from "react";

/**
 * Shared desktop-safe window-fullscreen shell hook used by both WorkPreviewSurface
 * and CenterTabViewer: tracks the macOS/Windows desktop titlebar inset and handles Esc.
 */
export function useWindowFullscreenShell(
  windowExpanded: boolean,
  onEscape: () => void,
): number {
  const [desktopTopInset, setDesktopTopInset] = useState(0);

  useLayoutEffect(() => {
    if (!windowExpanded) return;
    const measure = () => {
      const bar = document.querySelector<HTMLElement>(".desktop-titlebar");
      const h = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
      setDesktopTopInset((prev) => (prev === h ? prev : h));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [windowExpanded]);

  useEffect(() => {
    if (!windowExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector(".modal-backdrop, dialog[open], .md-lightbox-backdrop, .work-share-pop")) return;
      onEscape();
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [windowExpanded, onEscape]);

  return desktopTopInset;
}
