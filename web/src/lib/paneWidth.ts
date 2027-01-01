export interface PaneWidthSpec {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
}

export const SIDEBAR_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-sidebar-width",
  defaultWidth: 232,
  minWidth: 188,
  maxWidth: 480,
};

export const SCENE_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-scene-width",
  defaultWidth: 340,
  minWidth: 240,
  maxWidth: 2560,
};

export const SOCIAL_RAIL_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-social-rail-width",
  defaultWidth: 288,
  minWidth: 220,
  maxWidth: 440,
};

export const GROUP_INSPECTOR_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-group-inspector-width",
  defaultWidth: 296,
  minWidth: 240,
  maxWidth: 520,
};

export const SCHED_RAIL_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-sched-rail-width",
  defaultWidth: 228,
  minWidth: 188,
  maxWidth: 400,
};

export const DATA_RAIL_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-data-rail-width",
  defaultWidth: 196,
  minWidth: 168,
  maxWidth: 380,
};

// Layout geometry constants matching layout.css, NavRail.css & ScenePanel.css
// 6px left pad + 44px NavRail + 6px rail margin + 12px sidebar resizer gutter + 12px right pad
const SHELL_HORIZONTAL_CHROME_PX = 80;
const MIN_MAIN_ISLAND_WIDTH_PX = 420;
const MIN_CHAT_COL_WIDTH_PX = 320;
export const SCENE_OVERLAY_BREAKPOINT_PX = 1060;
const SCENE_OVERLAY_MIN_MARGIN_PX = 80;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function clampPaneWidth(
  value: number,
  spec: PaneWidthSpec,
  effectiveMax = spec.maxWidth,
): number {
  if (!Number.isFinite(value)) return spec.defaultWidth;
  const ceiling = Math.max(spec.minWidth, Math.min(spec.maxWidth, Math.floor(effectiveMax)));
  return Math.max(spec.minWidth, Math.min(ceiling, Math.round(value)));
}

export function getEffectiveSidebarMaxWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return SIDEBAR_WIDTH_SPEC.maxWidth;
  }
  const byViewport = Math.floor(viewportWidth - SHELL_HORIZONTAL_CHROME_PX - MIN_MAIN_ISLAND_WIDTH_PX);
  return Math.max(SIDEBAR_WIDTH_SPEC.minWidth, Math.min(SIDEBAR_WIDTH_SPEC.maxWidth, byViewport));
}

export function getEffectiveSceneMaxWidth(
  viewportWidth: number,
  effectiveSidebarWidth: number,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return SCENE_WIDTH_SPEC.maxWidth;
  }
  if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
    const byOverlay = Math.floor(viewportWidth - SCENE_OVERLAY_MIN_MARGIN_PX);
    return Math.max(SCENE_WIDTH_SPEC.minWidth, Math.min(SCENE_WIDTH_SPEC.maxWidth, byOverlay));
  }
  const mainIslandWidth = viewportWidth - effectiveSidebarWidth - SHELL_HORIZONTAL_CHROME_PX;
  const byChat = Math.floor(mainIslandWidth - MIN_CHAT_COL_WIDTH_PX);
  return Math.max(SCENE_WIDTH_SPEC.minWidth, Math.min(SCENE_WIDTH_SPEC.maxWidth, byChat));
}

export function readSavedPaneWidth(
  spec: PaneWidthSpec,
  storage: StorageLike | null = getDefaultStorage(),
): number {
  if (!storage) return spec.defaultWidth;
  try {
    const raw = storage.getItem(spec.storageKey);
    if (!raw) return spec.defaultWidth;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return spec.defaultWidth;
    return clampPaneWidth(parsed, spec);
  } catch {
    return spec.defaultWidth;
  }
}

export function writeSavedPaneWidth(
  spec: PaneWidthSpec,
  width: number,
  storage: StorageLike | null = getDefaultStorage(),
): number {
  const clamped = clampPaneWidth(width, spec);
  if (!storage) return clamped;
  try {
    storage.setItem(spec.storageKey, String(clamped));
  } catch {
    // Ignore storage quota or private-mode errors
  }
  return clamped;
}

export const CHAT_WIDTH_SPEC: PaneWidthSpec = {
  storageKey: "clowder-chat-reading-width",
  defaultWidth: 720,
  minWidth: 480,
  maxWidth: 2560,
};

export function paneDragWidth(start: number, dx: number, side: "left" | "right", centered: boolean) {
  const delta = side === "left" ? dx : -dx;
  return start + (centered ? -2 : 1) * delta;
}

// The timeline content box already excludes both scrollbar gutters and
// 24px padding per side, leaving room for each 22px handle.
export function showReadingHandles(contentWidth: number, overlay: boolean) {
  return !overlay && contentWidth > CHAT_WIDTH_SPEC.minWidth + 24;
}

export interface OverlayScrollMetrics {
  scrollable: boolean;
  showTopFade: boolean;
  showBottomFade: boolean;
  thumbHeight: number;
  thumbTop: number;
}

const OVERLAY_TRACK_INSET_PX = 4;
const OVERLAY_MIN_THUMB_PX = 32;
const OVERLAY_FADE_THRESHOLD_PX = 4;

export function computeOverlayScrollMetrics(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): OverlayScrollMetrics {
  if (
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(scrollHeight) ||
    !Number.isFinite(clientHeight) ||
    clientHeight <= 0 ||
    scrollHeight <= clientHeight + 1
  ) {
    return { scrollable: false, showTopFade: false, showBottomFade: false, thumbHeight: 0, thumbTop: 0 };
  }
  const maxScroll = scrollHeight - clientHeight;
  const clampedTop = Math.max(0, Math.min(maxScroll, scrollTop));
  const trackH = Math.max(0, clientHeight - OVERLAY_TRACK_INSET_PX * 2);
  const thumbHeight =
    trackH <= 0 ? 0 : Math.min(trackH, Math.max(OVERLAY_MIN_THUMB_PX, Math.round((clientHeight / scrollHeight) * trackH)));
  const travel = Math.max(0, trackH - thumbHeight);
  return {
    scrollable: true,
    showTopFade: clampedTop > OVERLAY_FADE_THRESHOLD_PX,
    showBottomFade: maxScroll - clampedTop > OVERLAY_FADE_THRESHOLD_PX,
    thumbHeight,
    thumbTop: OVERLAY_TRACK_INSET_PX + Math.round((clampedTop / maxScroll) * travel),
  };
}
