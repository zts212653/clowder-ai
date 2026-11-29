'use client';

import { type ComponentPropsWithoutRef, useEffect, useRef } from 'react';

/**
 * A native `<details>` only closes through its own `<summary>`. When one floats over other content as a
 * menu, opening another never closes it and clicking elsewhere leaves it hanging. While open this closes
 * it when the pointer goes down or focus lands outside, and on Escape (focus returns to the summary) — the
 * same dismissal as V2WorkspaceMenu. `closeOnSelect` also closes it once a button or link inside is
 * activated, for menus whose items are one-shot actions.
 *
 * `returnFocusFrom` optionally names known passive `tabindex="-1"` containers (such as a settings tabpanel
 * or passive table row) that browsers focus as a fallback when clicking empty space inside them. Leaving
 * this opt-in avoids pulling focus away from interactive `tabindex="-1"` items (for example review comment
 * cards with their own keyboard handlers) on other surfaces.
 *
 * The listeners stay attached and look at `details.open` when an event arrives: `open` flips synchronously
 * on the summary click, whereas `toggle` is dispatched later, so arming on `toggle` would miss an Escape or
 * outside click that lands in between.
 */
export function DismissibleDetails({
  closeOnSelect = false,
  returnFocusFrom,
  ...props
}: ComponentPropsWithoutRef<'details'> & { closeOnSelect?: boolean; returnFocusFrom?: string }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const details = ref.current;
    if (!details) return;
    let restoreFocusTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelRestoreFocus = () => {
      if (restoreFocusTimer !== null) {
        clearTimeout(restoreFocusTimer);
        restoreFocusTimer = null;
      }
    };
    const close = (focusSummary: boolean) => {
      details.open = false;
      if (focusSummary) details.querySelector('summary')?.focus();
    };
    const outside = (event: Event) => {
      if (!details.open || details.contains(event.target as Node)) return;
      const heldFocus = details.contains(document.activeElement);
      close(false);
      // Pointer down comes before the click's own focus change. If that lands on another control it keeps the
      // focus; if it lands on empty space (or a caller-declared passive `tabindex="-1"` container), the focus
      // the menu held goes back to its trigger. Focus moving away by keyboard (focusin) is left alone.
      if (event.type !== 'pointerdown' || !heldFocus) return;
      cancelRestoreFocus();
      restoreFocusTimer = setTimeout(() => {
        restoreFocusTimer = null;
        if (!details.isConnected) return;
        const active = document.activeElement;
        const landedOnPassiveContainer = Boolean(active && returnFocusFrom && active.matches(returnFocusFrom));
        if (
          !active ||
          active === document.body ||
          active === document.documentElement ||
          details.contains(active) ||
          landedOnPassiveContainer
        ) {
          details.querySelector('summary')?.focus();
        }
      }, 0);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (!details.open || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const select = (event: Event) => {
      const control = (event.target as Element).closest('button, a[href], [role="menuitem"]');
      if (details.open && control && details.contains(control) && !control.closest('summary')) close(true);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', onEscape, true);
    if (closeOnSelect) details.addEventListener('click', select);
    return () => {
      cancelRestoreFocus();
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', onEscape, true);
      details.removeEventListener('click', select);
    };
  }, [closeOnSelect, returnFocusFrom]);
  return <details ref={ref} {...props} />;
}
