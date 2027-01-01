import { isMacFindPlatform } from "./findShortcut.ts";
import { getDefaultStorage, type StorageLike } from "./paneWidth.ts";

export interface SidebarCollapse {
  sidebarCollapsible: boolean;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
}

const SIDEBAR_COLLAPSED_KEY = "clowder-sidebar-collapsed";

export function readSidebarCollapsed(storage: StorageLike | null = getDefaultStorage()): boolean {
  try {
    return storage?.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSidebarCollapsed(collapsed: boolean, storage: StorageLike | null = getDefaultStorage()): void {
  try {
    storage?.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export const formatSidebarShortcutLabel = (isMac = isMacFindPlatform()): string => (isMac ? "⌘B" : "Ctrl+B");

/** Cmd+B on macOS, where Ctrl+B moves the caret. Ctrl+B elsewhere, except in a terminal: it is the tmux prefix. */
export function isSidebarShortcut(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "defaultPrevented">,
  inTerminal: boolean,
  isMac = isMacFindPlatform(),
): boolean {
  if (e.defaultPrevented || e.repeat || e.altKey || e.shiftKey || e.key.toLowerCase() !== "b") return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey && !inTerminal;
}
