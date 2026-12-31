import { useLayoutEffect, useRef } from "react";

const handlers: Array<() => boolean> = [];

export function registerMobileBack(handler: () => boolean, base = false) {
  if (base) handlers.unshift(handler);
  else handlers.push(handler);
  return () => {
    const index = handlers.lastIndexOf(handler);
    if (index >= 0) handlers.splice(index, 1);
  };
}

// A new inline callback must not move a lower sheet above the current one.
export function useMobileDismiss(open: boolean, close: () => void) {
  const latest = useRef(close);
  useLayoutEffect(() => { latest.current = close; }, [close]);
  useLayoutEffect(() => {
    if (open) return registerMobileBack(() => { latest.current(); return true; });
  }, [open]);
}

export function dismissDialog(dialog: HTMLDialogElement): void {
  if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
}

export function dispatchMobileBack(): boolean {
  const dialog = globalThis.document?.querySelector?.<HTMLDialogElement>("dialog[open]");
  if (dialog) {
    dismissDialog(dialog);
    return true;
  }
  for (const handle of [...handlers].reverse()) {
    try {
      if (handle()) return true;
    } catch {
      // Isolate a failed overlay, as in the Android dispatcher.
    }
  }
  return false;
}
