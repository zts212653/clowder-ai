/**
 * Pure tooltip parsing, filtering, and viewport positioning helpers shared by
 * GlobalTooltip and unit tests.
 */

export const TOOLTIP_SHOW_DELAY_MS = 320;
export const TOOLTIP_WARM_DELAY_MS = 40;
export const TOOLTIP_COOLDOWN_MS = 380;
export const TOOLTIP_VIEWPORT_PAD_PX = 8;
export const TOOLTIP_ANCHOR_GAP_PX = 7;

export interface ParsedTooltip {
  main: string;
  sub?: string;
  kbd?: string;
}

export interface RectBox {
  top: number;
  left: number;
  width: number;
  height: number;
  bottom: number;
}

export interface SizeBox {
  width: number;
  height: number;
}

/** Top-left corner owned by the native macOS window buttons, which paint above the webview. */
export interface WindowButtonArea {
  right: number;
  bottom: number;
}

export interface TooltipPosition {
  x: number;
  y: number;
  placement: "top" | "bottom";
}

const SINGLE_KEY_SET = new Set([
  "↑",
  "↓",
  "←",
  "→",
  "↵",
  "+",
  "-",
  "0",
  "esc",
  "enter",
  "tab",
  "space",
  "backspace",
  "delete",
  "del",
  "home",
  "end",
  "pageup",
  "pagedown",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

// Cross-platform modifier combos: Ctrl+/Alt+/Shift+/Cmd+ and macOS symbol prefixes (\u2318/\u2325/\u21e7/\u2303).
const MODIFIER_COMBO_RE =
  /^(?:(?:Ctrl|Cmd|Alt|Shift|Option|Meta)(?:\s*\+\s*|\s+))+(?:[A-Za-z0-9\\/[\],.;'`\-=+]|Enter|Esc|Tab|Space|Backspace|Delete|Up|Down|Left|Right|↑|↓|←|→|↵|F(?:[1-9]|1[0-2]))$/i;
const SYMBOL_COMBO_RE =
  /^(?:[\u2318\u2325\u21e7\u2303]\s*)+(?:[A-Za-z0-9\\/[\],.;'`\-=+]|Enter|Esc|Tab|Space|↑|↓|←|→|↵)$/i;

/**
 * Returns true if the string inside trailing parentheses represents a keyboard shortcut.
 */
export function isShortcutToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 24) return false;
  if (SINGLE_KEY_SET.has(trimmed.toLowerCase())) return true;
  if (MODIFIER_COMBO_RE.test(trimmed)) return true;
  if (SYMBOL_COMBO_RE.test(trimmed)) return true;
  return false;
}

/**
 * Normalizes a shortcut token for compact keycap display (e.g. "Ctrl+K" -> "Ctrl K").
 */
export function formatShortcutKeycap(token: string): string {
  const trimmed = token.trim();
  if (trimmed === "+") return "+";
  return trimmed
    .replace(/\s*\+\s*(?=\S)/g, " ")
    .replace(/\s+/g, " ");
}

/**
 * Parses a raw `title` string into structured main/sub/kbd segments without
 * requiring changes at callsites.
 */
export function parseTooltipContent(raw: string): ParsedTooltip {
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return { main: "" };

  // 1. Multi-line text: first non-empty line is main, remaining lines become sub.
  if (text.includes("\n")) {
    const lines = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length <= 1) return { main: lines[0] ?? "" };
    return {
      main: lines[0],
      sub: lines.slice(1).join("\n"),
    };
  }

  // 2. Trailing parenthetical shortcut: e.g. "全局搜索消息（Ctrl+K）", "关闭 (Esc)", "上一条（↑）".
  const trailingParenMatch = text.match(/^(.*?)\s*[（(]([^（）()]+)[）)]$/);
  if (trailingParenMatch) {
    const before = trailingParenMatch[1].trim();
    const inside = trailingParenMatch[2].trim();
    if (before.length > 0 && isShortcutToken(inside)) {
      return {
        main: before,
        kbd: formatShortcutKeycap(inside),
      };
    }

    // 3. Trailing parenthetical subtitle: e.g. "归档话题（隐藏但可搜索）".
    // Avoid splitting very short qualifiers like "（只读）", "（可选）", "（USD）"
    // or long full-sentence explanations.
    if (
      before.length >= 2 &&
      before.length <= 24 &&
      !before.includes("（") &&
      !before.includes("(") &&
      inside.length >= 4 &&
      inside.length <= 48
    ) {
      return {
        main: before,
        sub: inside,
      };
    }
  }

  // 4. Single middle-dot split (status + action hint):
  // e.g. "将发给斑斑（上次回复） · 点击切换或 @ 指定成员".
  // Multi-dot enumerations ("指令集 · Skills · MCP · 项目配置") stay unified.
  const dotParts = text.split(" · ");
  if (dotParts.length === 2) {
    const first = dotParts[0].trim();
    const second = dotParts[1].trim();
    if (first.length >= 2 && second.length >= 4) {
      return {
        main: first,
        sub: second,
      };
    }
  }

  return { main: text };
}

/**
 * Returns false for elements whose native `title` attribute is purely semantic
 * (such as `<iframe>` accessible names) or explicitly opted out.
 */
export function shouldInterceptTooltipElement(
  tagName: string,
  hasNativeOptOut: boolean,
): boolean {
  if (hasNativeOptOut) return false;
  const lower = tagName.toLowerCase();
  if (lower === "iframe" || lower === "title" || lower === "option") {
    return false;
  }
  return true;
}

/**
 * Computes clamped fixed-viewport coordinates, preferring above the anchor and
 * flipping below when top space is insufficient or the tooltip would slide under
 * the native window buttons.
 */
export function computeTooltipPosition(
  anchor: RectBox,
  tip: SizeBox,
  viewport: SizeBox,
  windowButtons: WindowButtonArea | null = null,
  pad = TOOLTIP_VIEWPORT_PAD_PX,
  gap = TOOLTIP_ANCHOR_GAP_PX,
): TooltipPosition {
  const maxX = Math.max(pad, viewport.width - tip.width - pad);
  const rawX = anchor.left + anchor.width / 2 - tip.width / 2;
  const x = Math.round(Math.max(pad, Math.min(maxX, rawX)));

  const topY = anchor.top - tip.height - gap;
  const bottomY = anchor.bottom + gap;

  let placement: "top" | "bottom" = "top";
  let y = topY;

  const minTopY = windowButtons && x < windowButtons.right ? Math.max(pad, windowButtons.bottom) : pad;
  if (topY < minTopY) {
    if (bottomY + tip.height <= viewport.height - pad || viewport.height - anchor.bottom >= anchor.top) {
      placement = "bottom";
      y = bottomY;
    }
  }

  const maxY = Math.max(pad, viewport.height - tip.height - pad);
  y = Math.round(Math.max(pad, Math.min(maxY, y)));

  return { x, y, placement };
}

/** Null in browsers, on Windows/Linux, and in macOS fullscreen (the spacer collapses to 0 width). */
function readWindowButtonArea(): WindowButtonArea | null {
  const spacer = document.querySelector(".dt-mac-traffic-spacer");
  const bar = spacer?.closest(".desktop-titlebar");
  if (!spacer || !bar) return null;
  const { width, right } = spacer.getBoundingClientRect();
  return width > 0 ? { right, bottom: bar.getBoundingClientRect().bottom } : null;
}

function isAnchorHiddenByStyle(anchor: Element): boolean {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return false;
  }
  try {
    const cs = window.getComputedStyle(anchor);
    return cs.visibility === "hidden" || cs.display === "none";
  } catch {
    return false;
  }
}

/**
 * Updates tooltip CSS variables only when coordinates actually change, avoiding
 * redundant style invalidations during stationary hover or unrelated DOM mutations.
 */
export function repositionTooltipElement(
  tipEl: HTMLElement | null,
  anchor: Element | null,
): boolean {
  if (!tipEl || !anchor || !anchor.isConnected) return false;
  if (isAnchorHiddenByStyle(anchor)) return false;
  const anchorRect = anchor.getBoundingClientRect();
  if (anchorRect.width === 0 && anchorRect.height === 0) return false;
  const tipRect = tipEl.getBoundingClientRect();
  if (tipRect.width === 0 && tipRect.height === 0) return false;
  const pos = computeTooltipPosition(
    {
      top: anchorRect.top,
      left: anchorRect.left,
      width: anchorRect.width,
      height: anchorRect.height,
      bottom: anchorRect.bottom,
    },
    { width: tipRect.width, height: tipRect.height },
    { width: window.innerWidth, height: window.innerHeight },
    readWindowButtonArea(),
  );
  const nextX = `${pos.x}px`;
  const nextY = `${pos.y}px`;
  if (tipEl.style.getPropertyValue("--tip-x") !== nextX) {
    tipEl.style.setProperty("--tip-x", nextX);
  }
  if (tipEl.style.getPropertyValue("--tip-y") !== nextY) {
    tipEl.style.setProperty("--tip-y", nextY);
  }
  return true;
}

function observeAnchorAncestorAttributes(mo: MutationObserver, anchor: Element): void {
  const attrOpts: MutationObserverInit = {
    attributes: true,
    attributeFilter: ["style", "class", "hidden"],
  };
  let cur: Element | null = anchor;
  while (cur) {
    mo.observe(cur, attrOpts);
    if (typeof document !== "undefined" && cur === document.body) break;
    cur = cur.parentElement;
  }
}

/**
 * Observes a visible tooltip's anchor via ResizeObserver + targeted MutationObserver and schedules
 * at most one non-recursive animation frame on actual layout/DOM/style changes (zero idle rAF).
 */
export function observeVisibleTooltipAnchor(
  tipEl: HTMLElement | null,
  anchor: Element | null,
  onInvalidAnchor: () => void,
): () => void {
  if (!anchor) return () => {};
  let rafId = 0;
  let disposed = false;

  const syncNow = () => {
    rafId = 0;
    if (disposed) return;
    if (!repositionTooltipElement(tipEl, anchor)) {
      onInvalidAnchor();
    }
  };

  const scheduleSync = () => {
    if (disposed || rafId !== 0) return;
    rafId = window.requestAnimationFrame(syncNow);
  };

  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
  ro?.observe(anchor);
  if (tipEl) ro?.observe(tipEl);

  const body = typeof document !== "undefined" ? document.body : null;
  const mo =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          if (disposed) return;
          if (!anchor.isConnected) {
            onInvalidAnchor();
            return;
          }
          scheduleSync();
        })
      : null;
  if (mo) {
    if (body) mo.observe(body, { childList: true, subtree: true });
    observeAnchorAncestorAttributes(mo, anchor);
  }

  return () => {
    disposed = true;
    if (rafId !== 0) window.cancelAnimationFrame(rafId);
    ro?.disconnect();
    mo?.disconnect();
  };
}
