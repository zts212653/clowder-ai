import { getDesktopPlatform } from "./desktopBridge.ts";
import { isImeComposing } from "./ime.ts";

export interface FindTargetCandidate {
  id: string;
  kind: "viewer" | "chat";
  inTopOverlay: boolean;
  containsFocus: boolean;
  containsFocusInScope: boolean;
}

export interface ResolveFindTargetInput {
  candidates: readonly FindTargetCandidate[];
  hasTopOverlay: boolean;
  focusInRightWorkbenchOrTerminal: boolean;
  focusInOtherEditable: boolean;
}

export interface FindShortcutTarget {
  id: string;
  kind: "viewer" | "chat";
  getContainer: () => HTMLElement | null;
  getScopeContainer?: () => HTMLElement | null;
  onActivate: () => void;
}

const TOP_OVERLAY_SELECTOR = ".modal-backdrop, .md-lightbox-backdrop, .is-window-fullscreen";
const SCOPE_ANCESTOR_SELECTOR = ".center-viewer, .work-detail, .scene-col, .chat-col, .xterm";

export function isMacFindPlatform(): boolean {
  const platform = getDesktopPlatform();
  if (platform) return platform === "darwin";
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
}

export const formatFindShortcutLabel = (isMac = isMacFindPlatform()): string => (isMac ? "⌘F" : "Ctrl+F");

// Require exactly one of Cmd/Ctrl so macOS Cmd+Ctrl+F fullscreen toggle stays untouched.
export const isFindShortcutEvent = (e: {
  key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; defaultPrevented?: boolean;
}): boolean => !e.defaultPrevented && !e.altKey && !e.shiftKey && e.metaKey !== e.ctrlKey && e.key.toLowerCase() === "f";

export function resolveFindShortcutTarget(input: ResolveFindTargetInput): string | null {
  const { candidates, hasTopOverlay, focusInRightWorkbenchOrTerminal, focusInOtherEditable } = input;
  if (candidates.length === 0) return null;
  if (hasTopOverlay) {
    const inOverlay = candidates.filter((c) => c.inTopOverlay);
    return inOverlay.length === 0 ? null : (inOverlay.find((c) => c.containsFocus) ?? inOverlay[inOverlay.length - 1]).id;
  }
  const pick =
    candidates.find((c) => c.kind === "viewer" && c.containsFocus) ??
    candidates.find((c) => c.kind === "chat" && c.containsFocus) ??
    candidates.find((c) => c.kind === "viewer" && c.containsFocusInScope) ??
    candidates.find((c) => c.kind === "chat" && c.containsFocusInScope);
  if (pick) return pick.id;
  if (focusInRightWorkbenchOrTerminal || focusInOtherEditable) return null;
  return (candidates.find((c) => c.kind === "chat") ?? candidates.find((c) => c.kind === "viewer"))?.id ?? null;
}

const registeredTargets = new Map<string, FindShortcutTarget>();
let listenersInstalled = false;
let lastInteractedEl: Element | null = null;
let lastInteractedScopeEl: Element | null = null;

function toElement(node: Node | EventTarget | null): Element | null {
  if (!node || typeof Element === "undefined") return null;
  return node instanceof Element ? node : "parentElement" in node && node.parentElement instanceof Element ? node.parentElement : null;
}

function recordInteraction(target: EventTarget | null): void {
  const el = toElement(target);
  if (!el) return;
  lastInteractedEl = el;
  lastInteractedScopeEl = el.closest(SCOPE_ANCESTOR_SELECTOR);
}

function findTopOverlayElement(): Element | null {
  if (typeof document === "undefined") return null;
  const overlays = Array.from(document.querySelectorAll(TOP_OVERLAY_SELECTOR));
  if (overlays.length === 0) return null;
  return overlays.reduce((best, cur) =>
    (Number.parseInt(window.getComputedStyle(cur).zIndex, 10) || 0) >=
    (Number.parseInt(window.getComputedStyle(best).zIndex, 10) || 0) ? cur : best,
  );
}

function getFindFocusAnchor(): Element | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (active && active !== document.body && active !== document.documentElement) return active;
  if (lastInteractedEl?.isConnected) return lastInteractedEl;
  if (lastInteractedScopeEl?.isConnected) return lastInteractedScopeEl;
  const sel = window.getSelection?.();
  const selEl = sel && !sel.isCollapsed ? toElement(sel.anchorNode) : null;
  return selEl?.isConnected && selEl !== document.body && selEl !== document.documentElement ? selEl : null;
}

/** Shared Esc ownership check for both ChatMessageFinder and ViewerFindBar. */
export function shouldCloseFindOnEscape(
  e: KeyboardEvent,
  ownScope: HTMLElement | null,
  peerPanelSelector: string,
  composing = false,
): boolean {
  if (e.defaultPrevented || e.key !== "Escape" || isImeComposing(e, composing)) return false;
  const topOverlay = findTopOverlayElement();
  if (topOverlay && (!ownScope || (ownScope !== topOverlay && !topOverlay.contains(ownScope)))) return false;
  const anchor = getFindFocusAnchor();
  if (document.querySelector(peerPanelSelector) && anchor && ownScope && !ownScope.contains(anchor)) return false;
  return true;
}

const onPointerOrFocus = (e: Event) => recordInteraction(e.target);

function handleGlobalKeyDown(e: KeyboardEvent): void {
  if (isImeComposing(e) || !isFindShortcutEvent(e)) return;
  const topOverlay = findTopOverlayElement();
  const focusAnchor = getFindFocusAnchor();
  const candidates: FindTargetCandidate[] = [];
  for (const target of registeredTargets.values()) {
    const container = target.getContainer();
    if (!container?.isConnected) continue;
    candidates.push({
      id: target.id,
      kind: target.kind,
      inTopOverlay: Boolean(topOverlay && (container === topOverlay || topOverlay.contains(container))),
      containsFocus: Boolean(focusAnchor && container.contains(focusAnchor)),
      containsFocusInScope: Boolean(focusAnchor && target.getScopeContainer?.()?.contains(focusAnchor)),
    });
  }
  const tag = focusAnchor?.tagName ?? "";
  const chosenId = resolveFindShortcutTarget({
    candidates,
    hasTopOverlay: Boolean(topOverlay),
    focusInRightWorkbenchOrTerminal: Boolean(focusAnchor?.closest(".scene-col, .xterm")),
    focusInOtherEditable: tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (focusAnchor as HTMLElement | null)?.isContentEditable === true,
  });
  const chosen = chosenId ? registeredTargets.get(chosenId) : undefined;
  if (!chosen) return;
  e.preventDefault();
  e.stopPropagation();
  chosen.onActivate();
}

export function registerFindTarget(target: FindShortcutTarget): () => void {
  registeredTargets.set(target.id, target);
  if (!listenersInstalled && typeof window !== "undefined") {
    listenersInstalled = true;
    window.addEventListener("pointerdown", onPointerOrFocus, true);
    window.addEventListener("focusin", onPointerOrFocus, true);
    window.addEventListener("keydown", handleGlobalKeyDown, true);
  }
  return () => {
    registeredTargets.delete(target.id);
    if (listenersInstalled && registeredTargets.size === 0 && typeof window !== "undefined") {
      listenersInstalled = false;
      window.removeEventListener("pointerdown", onPointerOrFocus, true);
      window.removeEventListener("focusin", onPointerOrFocus, true);
      window.removeEventListener("keydown", handleGlobalKeyDown, true);
      lastInteractedEl = null;
      lastInteractedScopeEl = null;
    }
  };
}

export const rememberInteractionElement = (el: Element | null) => recordInteraction(el);
