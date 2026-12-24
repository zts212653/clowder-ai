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
