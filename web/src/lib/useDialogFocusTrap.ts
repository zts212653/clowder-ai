import { useEffect, useRef, type RefObject } from "react";
import { activateDialogFocusTrap, isFocusableHTMLElement } from "./dialogFocus";

export interface UseDialogFocusTrapOptions {
  /** Whether the focus trap is currently active (defaults to true). */
  active?: boolean;
  /** Optional element inside the dialog that should receive initial focus. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Restore focus to the trigger element when closing (defaults to true). */
  restoreFocus?: boolean;
}

export function useDialogFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  options: UseDialogFocusTrapOptions = {},
): void {
  const { active = true, initialFocusRef, restoreFocus = true } = options;
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevActiveRef = useRef(false);
  const initialFocusRefRef = useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;

  if (
    active &&
    !prevActiveRef.current &&
    !previousFocusRef.current &&
    typeof document !== "undefined"
  ) {
    const activeEl = document.activeElement;
    if (
      isFocusableHTMLElement(activeEl) &&
      (!containerRef.current || !containerRef.current.contains(activeEl))
    ) {
      previousFocusRef.current = activeEl;
    }
  }
  prevActiveRef.current = active;
  if (!active) {
    previousFocusRef.current = null;
  }

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    return activateDialogFocusTrap(container, {
      initialFocus: initialFocusRefRef.current?.current ?? null,
      previousFocus: previousFocusRef.current,
      restoreFocus: restoreFocusRef.current,
    });
  }, [active, containerRef]);
}
