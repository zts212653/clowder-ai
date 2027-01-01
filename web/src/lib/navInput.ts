import { isImeComposing } from "./ime.ts";
import { dismissDialog } from "./mobileBack.ts";

/** Layers that cover the page. Menus and popovers do not: they close on the press itself. */
const COVERING_LAYER_SELECTOR =
  '[aria-modal="true"], .modal-backdrop, .md-lightbox-backdrop, .inbox-drawer';

/** Panes grown over the page. Escape typed inside one belongs to its editor or terminal. */
const EXPANDED_PANE_SELECTOR = ".is-window-fullscreen, .scene-col.is-expanded";

export function topCoveringLayer(): HTMLElement | null {
  const last = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).at(-1);
  // Native dialogs sit in the browser's top layer, above everything else.
  return last("dialog[open]") ?? last(COVERING_LAYER_SELECTOR) ?? last(EXPANDED_PANE_SELECTOR) ?? null;
}

/** Same as pressing Escape there, so each layer keeps its own rules (unsaved edits, busy states). */
function dismissLayer(layer: HTMLElement): void {
  if (layer instanceof HTMLDialogElement) {
    dismissDialog(layer);
    return;
  }
  const active = document.activeElement;
  const target = active && layer.contains(active) && !layer.matches(EXPANDED_PANE_SELECTOR) ? active : layer;
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
  );
}

function mouseStep(button: number): -1 | 1 | null {
  if (button === 3) return -1;
  return button === 4 ? 1 : null;
}

function keyStep(e: KeyboardEvent): -1 | 1 | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  if (e.key === "[") return -1;
  return e.key === "]" ? 1 : null;
}

/**
 * Back and Forward from the mouse side buttons and Cmd/Ctrl + [ ]. With a layer over the page,
 * Back closes that layer and Forward does nothing.
 */
export function installNavInput(onStep: (step: -1 | 1) => void): () => void {
  const run = (step: -1 | 1) => {
    const layer = topCoveringLayer();
    if (!layer) onStep(step);
    else if (step === -1) dismissLayer(layer);
  };

  const onMouse = (e: MouseEvent) => {
    const step = mouseStep(e.button);
    if (step === null) return;
    // Otherwise a browser would leave the app. Not on the pointer event: that drops the mouse events.
    if (e.type !== "pointerdown") e.preventDefault();
    // An outside press would already close the layer, and the release would then go back as well.
    if (topCoveringLayer()) e.stopImmediatePropagation();
    if (e.type === "mouseup") run(step);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.repeat || isImeComposing(e)) return;
    const step = keyStep(e);
    // Ctrl+[ is Escape in a terminal.
    if (step === null || (e.target as Partial<Element> | null)?.closest?.(".xterm")) return;
    e.preventDefault();
    run(step);
  };

  const mouseEvents = ["pointerdown", "mousedown", "mouseup", "auxclick"] as const;
  const capture = { capture: true };
  for (const type of mouseEvents) window.addEventListener(type, onMouse, capture);
  window.addEventListener("keydown", onKeyDown);
  return () => {
    for (const type of mouseEvents) window.removeEventListener(type, onMouse, capture);
    window.removeEventListener("keydown", onKeyDown);
  };
}
