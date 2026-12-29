/**
 * Detects whether a keyboard event belongs to an active IME composition session.
 * Covers standard `isComposing`, legacy `keyCode === 229`, tracked composition state,
 * and the macOS Safari quirk where `compositionend` fires immediately before the
 * confirming `keydown(Enter)` in the same turn.
 */
export function isImeComposing(
  e: KeyboardEvent | { key: string; nativeEvent: KeyboardEvent },
  composing = false,
  justEndedComposition = false,
): boolean {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  if (native.isComposing || native.keyCode === 229) return true;
  if (composing) return true;
  if (e.key === "Enter" && justEndedComposition) return true;
  return false;
}

/**
 * Enter / Escape that only confirms or cancels an IME candidate is not a command for the page.
 * Stop it at window capture, ahead of React and every shortcut listener, so individual fields do
 * not each need the WebKit check above. Default actions are untouched.
 * xterm.js tracks compositions from these same events, so the terminal is left alone.
 */
export function installImeKeyGate(win: Pick<Window, "addEventListener"> = window): void {
  win.addEventListener(
    "keydown",
    (e) => {
      if ((e.key !== "Enter" && e.key !== "Escape") || !isImeComposing(e)) return;
      if ((e.target as Partial<Element> | null)?.closest?.(".xterm")) return;
      e.stopImmediatePropagation();
    },
    true,
  );
}
