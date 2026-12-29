/**
 * Global unified context menu store & pure decision helpers.
 *
 * Zero React dependency so menu builders, fallback target classification,
 * viewport clamping, keyboard containment, and cross-menu mutual exclusion can
 * be unit-tested directly under Node.
 */

export type ContextMenuIcon =
  | "reply"
  | "quote"
  | "copy"
  | "scissors"
  | "clipboard"
  | "check-square"
  | "at"
  | "reuse"
  | "branch"
  | "eye"
  | "external"
  | "message"
  | "play"
  | "pause"
  | "refresh"
  | "eraser";

export interface ContextMenuItemEntry {
  kind: "item";
  id: string;
  label: string;
  icon?: ContextMenuIcon;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
}

export interface ContextMenuSeparatorEntry {
  kind: "separator";
}

export type ContextMenuEntry = ContextMenuItemEntry | ContextMenuSeparatorEntry;

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuEntry[];
  ariaLabel?: string;
  returnFocusEl?: HTMLElement | null;
}

export interface OpenContextMenuInput {
  x: number;
  y: number;
  items: readonly ContextMenuEntry[];
  ariaLabel?: string;
  returnFocusEl?: HTMLElement | null;
}

export interface ContextMenuMouseEventLike {
  preventDefault(): void;
  stopPropagation(): void;
  clientX: number;
  clientY: number;
  altKey?: boolean;
  shiftKey?: boolean;
  currentTarget?: unknown;
}

type StateListener = () => void;
type ExternalCloseListener = () => void;

let currentMenu: ContextMenuState | null = null;
const stateListeners = new Set<StateListener>();
const externalCloseListeners = new Set<ExternalCloseListener>();

function emitState(): void {
  for (const listener of stateListeners) {
    listener();
  }
}

function broadcastCloseExternal(exclude?: ExternalCloseListener): void {
  for (const listener of externalCloseListeners) {
    if (listener === exclude) continue;
    listener();
  }
}

/**
 * Strips leading/trailing/duplicate separators and collapses separator-only
 * lists to an empty array so we never render an empty popup.
 */
export function normalizeContextMenuEntries(
  entries: readonly ContextMenuEntry[],
): ContextMenuEntry[] {
  const cleaned: ContextMenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "separator") {
      if (cleaned.length === 0 || cleaned[cleaned.length - 1].kind === "separator") continue;
      cleaned.push(entry);
      continue;
    }
    cleaned.push(entry);
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].kind === "separator") {
    cleaned.pop();
  }
  return cleaned;
}

export function getContextMenuState(): ContextMenuState | null {
  return currentMenu;
}

export function subscribeContextMenu(listener: StateListener): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

/**
 * Registers a specialized external context menu (TopicContextMenu / FileContextMenu)
 * so opening any other context menu closes it immediately.
 */
export function subscribeExternalContextMenuClose(
  listener: ExternalCloseListener,
): () => void {
  externalCloseListeners.add(listener);
  return () => {
    externalCloseListeners.delete(listener);
  };
}

/**
 * Called by specialized external context menus right before opening so any
 * active GlobalContextMenu or sibling specialized menu is dismissed first.
 */
export function notifyExternalContextMenuOpened(
  selfClose?: ExternalCloseListener,
): void {
  if (currentMenu !== null) {
    currentMenu = null;
    emitState();
  }
  broadcastCloseExternal(selfClose);
}

export function closeContextMenu(): void {
  if (currentMenu === null) return;
  currentMenu = null;
  emitState();
}

export function openContextMenu(input: OpenContextMenuInput): boolean {
  broadcastCloseExternal();
  const items = normalizeContextMenuEntries(input.items);
  if (items.length === 0) {
    if (currentMenu !== null) {
      currentMenu = null;
      emitState();
    }
    return false;
  }
  currentMenu = {
    x: input.x,
    y: input.y,
    items,
    ariaLabel: input.ariaLabel,
    returnFocusEl: input.returnFocusEl ?? null,
  };
  emitState();
  return true;
}

export function openContextMenuFromEvent(
  e: ContextMenuMouseEventLike,
  items: readonly ContextMenuEntry[],
  opts?: { ariaLabel?: string; returnFocusEl?: HTMLElement | null },
): boolean {
  if (shouldAllowNativeContextMenu({ altKey: Boolean(e.altKey), shiftKey: Boolean(e.shiftKey) })) {
    closeContextMenu();
    return false;
  }
  e.preventDefault();
  e.stopPropagation();
  const returnFocusEl =
    opts?.returnFocusEl !== undefined
      ? opts.returnFocusEl
      : typeof HTMLElement !== "undefined" && e.currentTarget instanceof HTMLElement
        ? e.currentTarget
        : null;
  return openContextMenu({
    x: e.clientX,
    y: e.clientY,
    items,
    ariaLabel: opts?.ariaLabel,
    returnFocusEl,
  });
}

export function clampContextMenuPosition(
  x: number,
  y: number,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  pad = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(pad, viewport.width - menuSize.width - pad);
  const maxTop = Math.max(pad, viewport.height - menuSize.height - pad);
  return {
    left: Math.round(Math.min(Math.max(x, pad), maxLeft)),
    top: Math.round(Math.min(Math.max(y, pad), maxTop)),
  };
}

/**
 * Only allows the browser's native context menu when the user intentionally
 * holds Alt+Shift+Right-Click as a developer/inspect escape hatch.
 */
export function shouldAllowNativeContextMenu(opts: {
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return Boolean(opts.altKey && opts.shiftKey);
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export function isTextInputType(rawType?: string | null): boolean {
  const normalized = (rawType ?? "text").trim().toLowerCase() || "text";
  return !NON_TEXT_INPUT_TYPES.has(normalized);
}

export interface EditableFieldSnapshot {
  tagName: string;
  inputType?: string | null;
  readOnly: boolean;
  disabled: boolean;
  hasSelection: boolean;
  hasValue: boolean;
}

export type FallbackContextMenuDecision =
  | {
      kind: "editable";
      canCut: boolean;
      canCopy: boolean;
      canPaste: boolean;
      canSelectAll: boolean;
    }
  | {
      kind: "link";
      url: string;
      selectedText: string;
    }
  | {
      kind: "selection";
      text: string;
    }
  | {
      kind: "suppress";
    };

export function isEditableFieldTarget(
  target: Pick<EditableFieldSnapshot, "tagName" | "inputType" | "disabled">,
): boolean {
  if (target.disabled) return false;
  const tag = target.tagName.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") return isTextInputType(target.inputType);
  return false;
}

export function resolveFallbackContextMenuDecision(input: {
  editable: EditableFieldSnapshot | null;
  linkUrl?: string | null;
  selectedText: string;
}): FallbackContextMenuDecision {
  const { editable, linkUrl, selectedText } = input;
  if (editable && isEditableFieldTarget(editable)) {
    const canModify = !editable.readOnly && !editable.disabled;
    return {
      kind: "editable",
      canCut: canModify && editable.hasSelection,
      canCopy: editable.hasSelection,
      canPaste: canModify,
      canSelectAll: editable.hasValue,
    };
  }
  const cleanLink = linkUrl?.trim() ?? "";
  if (cleanLink) {
    return { kind: "link", url: cleanLink, selectedText };
  }
  if (selectedText.trim().length > 0) {
    return { kind: "selection", text: selectedText };
  }
  return { kind: "suppress" };
}

export interface ClipboardReadPayload {
  blocked: boolean;
  files: File[];
  text: string;
}

export async function readClipboardPlainText(): Promise<string | null> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return null;
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

export async function readClipboardPayload(): Promise<ClipboardReadPayload> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return { blocked: true, files: [], text: "" };
  }
  const files: File[] = [];
  if (typeof navigator.clipboard.read === "function") {
    try {
      const items = await navigator.clipboard.read();
      let plainText = "";
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          const ext = imgType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
          files.push(new File([blob], `clipboard-${Date.now()}.${ext}`, { type: imgType }));
        } else if (!plainText && item.types.includes("text/plain")) {
          const blob = await item.getType("text/plain");
          plainText = await blob.text();
        }
      }
      return { blocked: false, files, text: plainText };
    } catch {
      // Fall back to readText() when clipboard.read() is unsupported or blocked.
    }
  }
  const text = await readClipboardPlainText();
  if (text === null) return { blocked: true, files: [], text: "" };
  return { blocked: false, files: [], text };
}

export function buildStandardEditMenuEntries(input: {
  labels: { cut: string; copy: string; paste: string; selectAll: string };
  canCut: boolean;
  canCopy: boolean;
  canPaste: boolean;
  canSelectAll: boolean;
  onCut: () => void | Promise<void>;
  onCopy: () => void | Promise<void>;
  onPaste: () => void | Promise<void>;
  onSelectAll: () => void;
}): ContextMenuEntry[] {
  return [
    {
      kind: "item",
      id: "edit-cut",
      label: input.labels.cut,
      icon: "scissors",
      disabled: !input.canCut,
      onSelect: input.onCut,
    },
    {
      kind: "item",
      id: "edit-copy",
      label: input.labels.copy,
      icon: "copy",
      disabled: !input.canCopy,
      onSelect: input.onCopy,
    },
    {
      kind: "item",
      id: "edit-paste",
      label: input.labels.paste,
      icon: "clipboard",
      disabled: !input.canPaste,
      onSelect: input.onPaste,
    },
    { kind: "separator" },
    {
      kind: "item",
      id: "edit-select-all",
      label: input.labels.selectAll,
      icon: "check-square",
      disabled: !input.canSelectAll,
      onSelect: input.onSelectAll,
    },
  ];
}

export interface ContextMenuKeyEventLike {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?: () => void;
}

export interface ContextMenuKeyAction {
  kind: "dismiss" | "navigate" | "activate-focused" | "swallow";
  restoreFocus?: boolean;
  key?: string;
}

/**
 * Resolves keyboard handling while a GlobalContextMenu is open and guarantees
 * Enter, Space, Escape, Tab, arrows, and stray printable keys are contained so
 * they never leak to underlying composers, approval forms, or xterm sessions.
 */
export function resolveContextMenuKeyEvent(
  e: ContextMenuKeyEventLike,
  hasFocusedMenuItem: boolean,
): ContextMenuKeyAction | null {
  const stop = () => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
  };

  if (e.key === "Escape") {
    stop();
    return { kind: "dismiss", restoreFocus: true };
  }
  if (e.key === "Tab") {
    stop();
    return { kind: "dismiss", restoreFocus: false };
  }
  if (
    e.key === "ArrowDown" ||
    e.key === "ArrowUp" ||
    e.key === "Home" ||
    e.key === "End"
  ) {
    stop();
    return { kind: "navigate", key: e.key };
  }
  if (e.key === "Enter" || e.key === " ") {
    stop();
    return hasFocusedMenuItem ? { kind: "activate-focused" } : { kind: "swallow" };
  }
  // Keep global OS shortcuts (Cmd/Ctrl/Alt combos) working, but block stray bare keys from
  // leaking into underlying terminals or editors while the menu is open.
  if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    stop();
    return { kind: "swallow" };
  }
  return null;
}

export interface DocumentContextMenuEventLike {
  defaultPrevented: boolean;
  altKey: boolean;
  shiftKey: boolean;
  clientX: number;
  clientY: number;
  preventDefault(): void;
}

export interface DocumentContextMenuResolved<TField = unknown> {
  editable: { snapshot: EditableFieldSnapshot; target: TField; returnFocusEl?: HTMLElement | null } | null;
  linkUrl: string | null;
  selectedText: string;
}

export interface DocumentContextMenuHandlers<TField = unknown> {
  buildEditableItems: (
    target: TField,
    decision: Extract<FallbackContextMenuDecision, { kind: "editable" }>,
  ) => ContextMenuEntry[];
  buildLinkItems: (url: string, selectedText: string) => ContextMenuEntry[];
  buildSelectionItems: (selectedText: string) => ContextMenuEntry[];
  labels: { editable: string; link: string; selection: string };
}

/**
 * Single document-level contextmenu gate bound by <GlobalContextMenu />.
 * Cancels native browser context menus everywhere unless already handled or
 * explicitly bypassed via Alt+Shift+Right-Click, then routes to editable,
 * link, selection, or silent suppression.
 */
export function dispatchDocumentContextMenu<TField = unknown>(
  e: DocumentContextMenuEventLike,
  resolved: DocumentContextMenuResolved<TField>,
  handlers: DocumentContextMenuHandlers<TField>,
): FallbackContextMenuDecision | "already-handled" | "native-bypass" {
  if (e.defaultPrevented) return "already-handled";
  if (shouldAllowNativeContextMenu({ altKey: e.altKey, shiftKey: e.shiftKey })) {
    closeContextMenu();
    return "native-bypass";
  }

  e.preventDefault();
  const decision = resolveFallbackContextMenuDecision({
    editable: resolved.editable?.snapshot ?? null,
    linkUrl: resolved.linkUrl,
    selectedText: resolved.selectedText,
  });

  if (decision.kind === "editable" && resolved.editable) {
    openContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: handlers.buildEditableItems(resolved.editable.target, decision),
      ariaLabel: handlers.labels.editable,
      returnFocusEl: resolved.editable.returnFocusEl ?? null,
    });
    return decision;
  }

  if (decision.kind === "link") {
    openContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: handlers.buildLinkItems(decision.url, decision.selectedText),
      ariaLabel: handlers.labels.link,
    });
    return decision;
  }

  if (decision.kind === "selection") {
    openContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: handlers.buildSelectionItems(decision.text),
      ariaLabel: handlers.labels.selection,
    });
    return decision;
  }

  openContextMenu({ x: e.clientX, y: e.clientY, items: [] });
  return decision;
}
