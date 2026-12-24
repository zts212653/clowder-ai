const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "iframe",
  "audio[controls]",
  "video[controls]",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

const MODAL_DIALOG_SELECTOR = [
  "dialog[open]",
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
].join(",");

const FLOATING_LAYER_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="listbox"]',
  '[role="menu"]',
  "dialog[open]",
].join(",");

const DOCUMENT_POSITION_FOLLOWING = 4;

const activeTrapStack: HTMLElement[] = [];

export function isFocusableHTMLElement(el: unknown): el is HTMLElement {
  return Boolean(el) && typeof (el as HTMLElement).focus === "function";
}

function isElementConnected(el: Element | null | undefined): boolean {
  return el != null && el.isConnected !== false;
}

function isElementVisible(
  el: HTMLElement,
  stopAt: HTMLElement | null,
  doc: Document,
): boolean {
  if (el.hidden) return false;
  if (typeof el.closest === "function" && el.closest("[hidden], [inert]")) return false;

  const checkVis = (el as HTMLElement & {
    checkVisibility?: (opts?: { checkVisibilityCSS?: boolean }) => boolean;
  }).checkVisibility;
  if (typeof checkVis === "function") {
    return checkVis.call(el, { checkVisibilityCSS: true });
  }

  const getComputed = doc.defaultView?.getComputedStyle;
  let curr: HTMLElement | null = el;
  while (curr) {
    if (curr.hidden) return false;
    const inlineDisplay = curr.style?.display;
    const inlineVisibility = curr.style?.visibility;
    if (
      inlineDisplay === "none" ||
      inlineVisibility === "hidden" ||
      inlineVisibility === "collapse"
    ) {
      return false;
    }
    if (typeof getComputed === "function") {
      const style = getComputed(curr);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse"
      ) {
        return false;
      }
    }
    if (curr === stopAt) break;
    curr = curr.parentElement;
  }
  return true;
}

function isFocusableElement(
  el: HTMLElement,
  container: HTMLElement,
  doc: Document,
): boolean {
  if ((el as HTMLButtonElement).disabled || el.hasAttribute?.("disabled")) return false;
  if (typeof el.matches === "function") {
    try {
      if (el.matches(":disabled")) return false;
    } catch {
      // ignore unsupported pseudo-selector in lightweight DOM mocks
    }
  }
  const rawTabIndex = el.getAttribute?.("tabindex") ?? null;
  if (rawTabIndex !== null && Number.parseInt(rawTabIndex, 10) < 0) return false;
  if (typeof el.tabIndex === "number" && el.tabIndex < 0) return false;
  return isElementVisible(el, container, doc);
}

function filterRadioGroups(elements: HTMLElement[]): HTMLElement[] {
  const checkedGroups = new Set<string>();
  for (const el of elements) {
    if (el.tagName?.toUpperCase() !== "INPUT") continue;
    const input = el as HTMLInputElement;
    if (input.type === "radio" && input.name && input.checked) {
      checkedGroups.add(input.name);
    }
  }
  if (checkedGroups.size === 0) return elements;
  return elements.filter((el) => {
    if (el.tagName?.toUpperCase() !== "INPUT") return true;
    const input = el as HTMLInputElement;
    if (input.type !== "radio" || !input.name) return true;
    return !checkedGroups.has(input.name) || input.checked;
  });
}

export function getFocusableElements(
  container: HTMLElement,
  doc: Document = container.ownerDocument ?? document,
): HTMLElement[] {
  if (typeof container.querySelectorAll !== "function") return [];
  const raw = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  const filtered = raw.filter((el) => isFocusableElement(el, container, doc));
  return filterRadioGroups(filtered);
}

export function hasBlockingOverlay(
  container: HTMLElement,
  activeElement: Element | null,
  doc: Document = container.ownerDocument ?? document,
): boolean {
  if (
    activeTrapStack.length > 0 &&
    activeTrapStack[activeTrapStack.length - 1] !== container
  ) {
    return true;
  }

  if (typeof doc.querySelectorAll === "function") {
    const modals = doc.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR);
    for (const other of Array.from(modals)) {
      if (other === container || !isElementVisible(other, null, doc)) continue;
      if (container.contains(other)) return true;
      if (other.tagName?.toUpperCase() === "DIALOG") return true;
      if (
        typeof container.compareDocumentPosition === "function" &&
        (container.compareDocumentPosition(other) & DOCUMENT_POSITION_FOLLOWING) !== 0
      ) {
        return true;
      }
    }
  }

  if (activeElement && !container.contains(activeElement)) {
    const activeLayer =
      typeof activeElement.closest === "function"
        ? activeElement.closest(FLOATING_LAYER_SELECTOR)
        : null;
    if (activeLayer && activeLayer !== container && !activeLayer.contains(container)) {
      return true;
    }
  }

  return false;
}

function focusElement(
  el: HTMLElement | null | undefined,
  preventScroll = false,
): boolean {
  if (!isFocusableHTMLElement(el)) return false;
  try {
    el.focus({ preventScroll });
  } catch {
    el.focus();
  }
  return true;
}

// During a React commit, native blur may not have run yet on a newly disabled control.
export function recoverFocusAfterDisable(container: HTMLElement): void {
  const { activeElement: active, body } = container.ownerDocument;
  const disabledHere = active && container.contains(active) && active.matches(":disabled");
  if (active !== body && !disabledHere) return;
  if (!hasBlockingOverlay(container, active)) focusElement(getFocusableElements(container)[0], true);
}

export function focusInitialDialogElement(
  container: HTMLElement,
  options?: { preferred?: HTMLElement | null; doc?: Document },
): HTMLElement | null {
  const doc = options?.doc ?? container.ownerDocument ?? document;
  const preferred = options?.preferred ?? null;
  if (
    preferred &&
    container.contains(preferred) &&
    isFocusableElement(preferred, container, doc)
  ) {
    focusElement(preferred, true);
    return preferred;
  }

  const active = doc.activeElement;
  if (active && active !== container && container.contains(active)) {
    return active as HTMLElement;
  }

  const focusables = getFocusableElements(container, doc);
  const target = focusables[0] ?? container;
  focusElement(target, true);
  return target;
}

export function handleDialogTabKeyDown(
  e: KeyboardEvent,
  container: HTMLElement,
  doc: Document = container.ownerDocument ?? document,
): boolean {
  if (e.defaultPrevented || e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) {
    return false;
  }
  const active = doc.activeElement;
  if (hasBlockingOverlay(container, active, doc)) return false;

  const focusables = getFocusableElements(container, doc);
  if (focusables.length === 0) {
    e.preventDefault();
    focusElement(container, true);
    return true;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const isInside = Boolean(active && container.contains(active));

  if (!isInside || active === container) {
    e.preventDefault();
    focusElement(e.shiftKey ? last : first, false);
    return true;
  }

  if (e.shiftKey && active === first) {
    e.preventDefault();
    focusElement(last, false);
    return true;
  }

  if (!e.shiftKey && active === last) {
    e.preventDefault();
    focusElement(first, false);
    return true;
  }

  return false;
}

export interface ActivateDialogFocusTrapOptions {
  initialFocus?: HTMLElement | null;
  previousFocus?: HTMLElement | null;
  restoreFocus?: boolean;
  doc?: Document;
}

function pushTrap(container: HTMLElement): void {
  const idx = activeTrapStack.indexOf(container);
  if (idx >= 0) activeTrapStack.splice(idx, 1);
  activeTrapStack.push(container);
}

function popTrap(container: HTMLElement): void {
  const idx = activeTrapStack.lastIndexOf(container);
  if (idx >= 0) activeTrapStack.splice(idx, 1);
}

export function activateDialogFocusTrap(
  container: HTMLElement,
  options: ActivateDialogFocusTrapOptions = {},
): () => void {
  const doc = options.doc ?? container.ownerDocument ?? document;
  const restoreFocus = options.restoreFocus ?? true;

  let previousFocus: HTMLElement | null = null;
  if (options.previousFocus && !container.contains(options.previousFocus)) {
    previousFocus = options.previousFocus;
  } else if (
    isFocusableHTMLElement(doc.activeElement) &&
    !container.contains(doc.activeElement)
  ) {
    previousFocus = doc.activeElement;
  }

  pushTrap(container);

  if (!hasBlockingOverlay(container, doc.activeElement, doc)) {
    focusInitialDialogElement(container, { preferred: options.initialFocus, doc });
  }

  const onKeyDown = (e: KeyboardEvent) => {
    handleDialogTabKeyDown(e, container, doc);
  };
  doc.addEventListener("keydown", onKeyDown);

  let deactivated = false;
  return () => {
    if (deactivated) return;
    deactivated = true;
    doc.removeEventListener("keydown", onKeyDown);
    popTrap(container);

    if (!restoreFocus || !previousFocus || !isElementConnected(previousFocus)) return;
    const current = doc.activeElement;
    const shouldRestore =
      !current ||
      current === doc.body ||
      current === doc.documentElement ||
      container.contains(current) ||
      !isElementConnected(current);
    if (shouldRestore) {
      focusElement(previousFocus, true);
    }
  };
}
