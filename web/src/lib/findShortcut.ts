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
  const desktopPlatform = getDesktopPlatform();
  if (desktopPlatform) return desktopPlatform === "darwin";
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
}

export function formatFindShortcutLabel(isMac = isMacFindPlatform()): string {
  return isMac ? "⌘F" : "Ctrl+F";
}

export function isFindShortcutEvent(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
}): boolean {
  // Require exactly one of Cmd/Ctrl so macOS Cmd+Ctrl+F fullscreen toggle is untouched.
  return !e.defaultPrevented && !e.altKey && !e.shiftKey && e.metaKey !== e.ctrlKey && e.key.toLowerCase() === "f";
}

/**
 * Pure focus-ownership resolver for Ctrl/Cmd+F:
 * - Active overlay (modal, lightbox, or fullscreen viewer) strictly scopes find to itself.
 * - Focus inside a searchable viewer (or its workbench tab chrome) routes to that viewer.
 * - Focus inside the right workbench on a non-searchable surface (terminal/iframe/list) does not steal to chat.
 * - Focus in the left conversation area (or neutral document body) routes to topic message finder.
 */
export function resolveFindShortcutTarget(input: ResolveFindTargetInput): string | null {
  const { candidates, hasTopOverlay, focusInRightWorkbenchOrTerminal, focusInOtherEditable } = input;
  if (candidates.length === 0) return null;

  if (hasTopOverlay) {
    const inOverlay = candidates.filter((c) => c.inTopOverlay);
    if (inOverlay.length === 0) return null;
    return (inOverlay.find((c) => c.containsFocus) ?? inOverlay[inOverlay.length - 1]).id;
  }

  const pick =
    candidates.find((c) => c.kind === "viewer" && c.containsFocus) ??
    candidates.find((c) => c.kind === "chat" && c.containsFocus) ??
    candidates.find((c) => c.kind === "viewer" && c.containsFocusInScope) ??
    candidates.find((c) => c.kind === "chat" && c.containsFocusInScope);
  if (pick) return pick.id;

  if (focusInRightWorkbenchOrTerminal || focusInOtherEditable) return null;

  return (
    candidates.find((c) => c.kind === "chat") ??
    candidates.find((c) => c.kind === "viewer")
  )?.id ?? null;
}

const registeredTargets = new Map<string, FindShortcutTarget>();
let listenersInstalled = false;
let lastInteractedEl: Element | null = null;
let lastInteractedScopeEl: Element | null = null;

function toElement(node: Node | EventTarget | null): Element | null {
  if (!node || typeof Element === "undefined") return null;
  if (node instanceof Element) return node;
  return "parentElement" in node && node.parentElement instanceof Element ? node.parentElement : null;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable === true;
}

function recordInteraction(target: EventTarget | null): void {
  const el = toElement(target);
  if (!el) return;
  lastInteractedEl = el;
  lastInteractedScopeEl = el.closest(SCOPE_ANCESTOR_SELECTOR);
}

function findTopOverlayElement(): Element | null {
  if (typeof document === "undefined") return null;
  const overlays = document.querySelectorAll(TOP_OVERLAY_SELECTOR);
  if (overlays.length === 0) return null;
  let best = overlays[0];
  let bestZ = Number.parseInt(window.getComputedStyle(best).zIndex, 10) || 0;
  for (let i = 1; i < overlays.length; i += 1) {
    const z = Number.parseInt(window.getComputedStyle(overlays[i]).zIndex, 10) || 0;
    if (z >= bestZ) {
      best = overlays[i];
      bestZ = z;
    }
  }
  return best;
}

export function getFindFocusAnchor(): Element | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (active && active !== document.body && active !== document.documentElement) return active;
  if (lastInteractedEl?.isConnected) return lastInteractedEl;
  if (lastInteractedScopeEl?.isConnected) return lastInteractedScopeEl;
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed) {
    const selEl = toElement(sel.anchorNode);
    if (selEl?.isConnected && selEl !== document.body && selEl !== document.documentElement) return selEl;
  }
  return null;
}

export function isBlockedByHigherOverlay(container: HTMLElement | null): boolean {
  const topOverlay = findTopOverlayElement();
  if (!topOverlay) return false;
  return !container || (container !== topOverlay && !topOverlay.contains(container));
}

function handlePointerOrFocus(e: Event): void {
  recordInteraction(e.target);
}

function handleGlobalKeyDown(e: KeyboardEvent): void {
  if (isImeComposing(e) || !isFindShortcutEvent(e)) return;
  const topOverlay = findTopOverlayElement();
  const focusAnchor = getFindFocusAnchor();
  const candidates: FindTargetCandidate[] = [];

  for (const target of registeredTargets.values()) {
    const container = target.getContainer();
    if (!container?.isConnected) continue;
    const scope = target.getScopeContainer?.() ?? null;
    candidates.push({
      id: target.id,
      kind: target.kind,
      inTopOverlay: Boolean(topOverlay && (container === topOverlay || topOverlay.contains(container))),
      containsFocus: Boolean(focusAnchor && container.contains(focusAnchor)),
      containsFocusInScope: Boolean(focusAnchor && scope?.contains(focusAnchor)),
    });
  }

  const chosenId = resolveFindShortcutTarget({
    candidates,
    hasTopOverlay: Boolean(topOverlay),
    focusInRightWorkbenchOrTerminal: Boolean(focusAnchor?.closest(".scene-col, .xterm")),
    focusInOtherEditable: isEditableElement(focusAnchor),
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
    window.addEventListener("pointerdown", handlePointerOrFocus, true);
    window.addEventListener("focusin", handlePointerOrFocus, true);
    window.addEventListener("keydown", handleGlobalKeyDown, true);
  }
  return () => {
    registeredTargets.delete(target.id);
    if (listenersInstalled && registeredTargets.size === 0 && typeof window !== "undefined") {
      listenersInstalled = false;
      window.removeEventListener("pointerdown", handlePointerOrFocus, true);
      window.removeEventListener("focusin", handlePointerOrFocus, true);
      window.removeEventListener("keydown", handleGlobalKeyDown, true);
      lastInteractedEl = null;
      lastInteractedScopeEl = null;
    }
  };
}

export function rememberInteractionElement(el: Element | null): void {
  recordInteraction(el);
}
