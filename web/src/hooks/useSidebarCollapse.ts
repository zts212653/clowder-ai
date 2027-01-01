import { useCallback, useEffect, useState } from "react";
import { useAppearanceFeature } from "../lib/appearance";
import { isImeComposing } from "../lib/ime";
import { topCoveringLayer } from "../lib/navInput";
import { isSidebarShortcut, readSidebarCollapsed, writeSidebarCollapsed, type SidebarCollapse } from "../lib/sidebarCollapse";

/** Below this width, themes with compactNavigation turn the sidebar into their own drawer. */
const COMPACT_NAVIGATION_MAX_PX = 720;

/** Collapsed state of the topic sidebar, remembered per device. Friends has its own list and no sidebar. */
export function useSidebarCollapse(viewportWidth: number, friendsOpen: boolean): SidebarCollapse {
  const [saved, setSaved] = useState(() => readSidebarCollapsed());
  const compactNavigation = useAppearanceFeature("compactNavigation");
  const sidebarCollapsible = !friendsOpen && !(compactNavigation && viewportWidth <= COMPACT_NAVIGATION_MAX_PX);

  const setSidebarCollapsed = useCallback((next: boolean) => {
    setSaved(next);
    writeSidebarCollapsed(next);
  }, []);

  useEffect(() => {
    if (!sidebarCollapsible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const inTerminal = e.target instanceof Element && e.target.closest(".xterm") !== null;
      if (isImeComposing(e) || !isSidebarShortcut(e, inTerminal) || topCoveringLayer()) return;
      e.preventDefault();
      setSidebarCollapsed(!saved);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sidebarCollapsible, saved, setSidebarCollapsed]);

  return { sidebarCollapsible, sidebarCollapsed: sidebarCollapsible && saved, setSidebarCollapsed };
}
