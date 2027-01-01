import type { TopicSortBy } from "./topicFilter.ts";

export type TopicGroupBy = "none" | "project";

export interface SidebarViewPrefs {
  groupBy: TopicGroupBy;
  sortBy: TopicSortBy;
  showHiddenSubtopics: boolean;
}

export const DEFAULT_SIDEBAR_VIEW_PREFS: SidebarViewPrefs = {
  groupBy: "none",
  sortBy: "activity",
  showHiddenSubtopics: false,
};

export const SIDEBAR_VIEW_MENU_WIDTH = 244;
export const SIDEBAR_VIEW_SUBMENU_WIDTH = 152;
const SIDEBAR_VIEW_SUBMENU_GAP = 6;
const SIDEBAR_VIEW_POPOVER_GAP = 6;
const SIDEBAR_VIEW_MARGIN_X = 8;
const SIDEBAR_VIEW_MARGIN_Y = 12;

export interface SidebarViewMenuAnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface SidebarViewMenuPosition {
  left: number;
  top: number;
  flipSubLeft: boolean;
  subBelow: boolean;
}

/**
 * Anchors the sidebar view/filter popover directly beneath its trigger button
 * (right-aligned to the trigger so downward pointer motion lands on the
 * right-hand controls and cascading submenus). On sidebars narrower than the
 * popover, keeps the left edge aligned to the sidebar so it stays beneath the
 * trigger without covering the left NavRail.
 */
export function computeSidebarViewMenuPosition(
  anchor: SidebarViewMenuAnchorRect,
  opts: {
    menuWidth?: number;
    menuHeight?: number;
    sidebarLeft?: number | null;
    viewportWidth: number;
    viewportHeight: number;
  },
): SidebarViewMenuPosition {
  const vw = Math.max(1, Math.round(opts.viewportWidth));
  const vh = Math.max(1, Math.round(opts.viewportHeight));
  const menuWidth =
    opts.menuWidth && opts.menuWidth > 0 ? opts.menuWidth : SIDEBAR_VIEW_MENU_WIDTH;
  const menuHeight =
    opts.menuHeight && opts.menuHeight > 0 ? opts.menuHeight : 180;

  const maxLeft = Math.max(SIDEBAR_VIEW_MARGIN_X, vw - menuWidth - SIDEBAR_VIEW_MARGIN_X);
  const minLeft =
    typeof opts.sidebarLeft === "number" && Number.isFinite(opts.sidebarLeft)
      ? Math.max(SIDEBAR_VIEW_MARGIN_X, Math.min(Math.round(opts.sidebarLeft), maxLeft))
      : SIDEBAR_VIEW_MARGIN_X;

  const preferredLeft = Math.round(anchor.right - menuWidth);
  const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft));

  const maxTop = Math.max(SIDEBAR_VIEW_MARGIN_Y, vh - menuHeight - SIDEBAR_VIEW_MARGIN_Y);
  const preferredTop = Math.round(anchor.bottom + SIDEBAR_VIEW_POPOVER_GAP);
  const top = Math.max(SIDEBAR_VIEW_MARGIN_Y, Math.min(preferredTop, maxTop));

  const submenuFootprint = SIDEBAR_VIEW_SUBMENU_GAP + SIDEBAR_VIEW_SUBMENU_WIDTH;
  const rightSpace = vw - SIDEBAR_VIEW_MARGIN_X - (left + menuWidth);
  const leftSpace = left - SIDEBAR_VIEW_MARGIN_X;
  const flipSubLeft = rightSpace < submenuFootprint && leftSpace >= submenuFootprint;
  const subBelow = rightSpace < submenuFootprint && !flipSubLeft;
  return { left, top, flipSubLeft, subBelow };
}

const VIEW_PREFS_STORAGE_KEY = "clowder.sidebarViewPrefs.v1";
const PROJECT_ORDER_STORAGE_KEY = "clowder.sidebarProjectOrder.v1";
const COLLAPSED_PROJECTS_STORAGE_KEY = "clowder.collapsedProjectIds.v1";

function writeStorageJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

export function readSidebarViewPrefs(): SidebarViewPrefs {
  try {
    const raw = window.localStorage.getItem(VIEW_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_VIEW_PREFS;
    const parsed = JSON.parse(raw) as Partial<SidebarViewPrefs>;
    const groupBy: TopicGroupBy = parsed.groupBy === "project" ? "project" : "none";
    const sortBy: TopicSortBy =
      parsed.sortBy === "created" || parsed.sortBy === "manual" ? parsed.sortBy : "activity";
    return { groupBy, sortBy, showHiddenSubtopics: Boolean(parsed.showHiddenSubtopics) };
  } catch {
    return DEFAULT_SIDEBAR_VIEW_PREFS;
  }
}

export const writeSidebarViewPrefs = (prefs: SidebarViewPrefs): void =>
  writeStorageJson(VIEW_PREFS_STORAGE_KEY, prefs);

export function readSidebarProjectOrder(): string[] {
  try {
    const raw = window.localStorage.getItem(PROJECT_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && x.trim() !== "")
      : [];
  } catch {
    return [];
  }
}

export const writeSidebarProjectOrder = (order: string[]): void =>
  writeStorageJson(PROJECT_ORDER_STORAGE_KEY, order);

export function readCollapsedProjectIds(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export const writeCollapsedProjectIds = (map: Record<string, boolean>): void =>
  writeStorageJson(COLLAPSED_PROJECTS_STORAGE_KEY, map);
