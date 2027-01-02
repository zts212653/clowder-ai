/**
 * Clean plain-text extraction for rich DOM selections and Markdown elements.
 *
 * Restores KaTeX formulas (`.katex` / `.katex-display`) to LaTeX (`$...$` / `$$...$$`),
 * restores inline cat emoticons and mention/mode chips to their source tokens,
 * and strips non-content UI chrome (code headers, fold buttons, line numbers, hidden MathML)
 * while preserving natural paragraph, list, preformatted, and table whitespace.
 */

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_FRAGMENT_NODE = 11;

const COPY_IGNORE_SELECTOR = [
  "[hidden]",
  "[data-copy-ignore]",
  ".katex-mathml",
  ".md-block-head",
  ".md-code-fold-btn",
  ".md-table-sticky-bar",
  ".md-table-actions",
  ".md-table-xscroll",
  ".md-block-warn",
  ".md-file-ln",
  ".git-diff-ln",
  ".md-file-truncated",
  ".sr-only",
  ".human-avatar-wrap",
  ".agent-avatar-wrap",
].join(", ");

const SPECIAL_COPY_SELECTOR = [
  ".katex",
  ".katex-display",
  ".md-cat-emote",
  "[data-copy-text]",
  COPY_IGNORE_SELECTOR,
].join(", ");

const EDITABLE_SELECTOR =
  'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

const PARAGRAPH_BREAK_TAGS = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "TABLE", "UL", "OL", "DL", "HR",
]);

const LINE_BREAK_TAGS = new Set([
  "DIV", "LI", "TR", "DT", "DD", "SECTION", "ARTICLE", "DETAILS", "SUMMARY",
]);

const PREFORMATTED_SELECTOR = "pre, .md-diff-line, .md-file-code, .git-diff-code";

const closestEl = (node: Node | null): Element | null =>
  !node ? null : node.nodeType === ELEMENT_NODE ? (node as Element) : node.parentElement;

const isEditable = (el: Element | null): boolean => Boolean(el?.closest?.(EDITABLE_SELECTOR));

const matchesSel = (el: Element, sel: string): boolean =>
  typeof el.matches === "function" && el.matches(sel);

function formatKatexElement(el: Element): string | null {
  const tex = (
    el.querySelector?.('annotation[encoding="application/x-tex"]') ?? el.querySelector?.("annotation")
  )?.textContent?.trim();
  if (!tex) return null;
  const isDisplay = el.classList?.contains("katex-display") || Boolean(el.closest?.(".katex-display"));
  if (!isDisplay) return `$${tex}$`;
  return tex.includes("\n") ? `$$\n${tex}\n$$` : `$$${tex}$$`;
}

interface SerializeState {
  chunks: string[];
  hasOutput: boolean;
  pendingBreak: 0 | 1 | 2;
}

function appendText(state: SerializeState, text: string, preserveWhitespace: boolean): void {
  if (!text) return;
  if (!preserveWhitespace) {
    if (/^[\r\n\t ]*$/.test(text) && /[\r\n]/.test(text)) return;
    text = text.replace(/[\r\n\t ]+/g, " ");
    const trimLeading =
      state.pendingBreak > 0 ||
      !state.hasOutput ||
      (text.startsWith(" ") && state.chunks[state.chunks.length - 1]?.endsWith(" "));
    if (trimLeading) {
      text = text.replace(/^ +/, "");
      if (!text) return;
    }
  }
  if (state.hasOutput && state.pendingBreak > 0) {
    state.chunks.push(state.pendingBreak === 2 ? "\n\n" : "\n");
  }
  state.pendingBreak = 0;
  state.chunks.push(text);
  state.hasOutput = true;
}

function requestBreak(state: SerializeState, count: 1 | 2): void {
  if (state.hasOutput && count > state.pendingBreak) state.pendingBreak = count;
}

function serializeTableRow(tr: Element, inPre: boolean): string {
  const cells: string[] = [];
  for (let c = tr.firstChild; c; c = c.nextSibling) {
    if (c.nodeType !== ELEMENT_NODE) continue;
    const tag = (c as Element).tagName?.toUpperCase() ?? "";
    if (tag === "TD" || tag === "TH") cells.push(serializeCleanDomText(c, inPre).trim());
  }
  return cells.every((cell) => cell === "") ? "" : cells.join("\t");
}

function walkCleanNode(node: Node, state: SerializeState, inPre: boolean): void {
  if (node.nodeType === TEXT_NODE) {
    appendText(state, node.nodeValue ?? "", inPre);
    return;
  }
  if (node.nodeType === DOCUMENT_FRAGMENT_NODE) {
    for (let c = node.firstChild; c; c = c.nextSibling) walkCleanNode(c, state, inPre);
    return;
  }
  if (node.nodeType !== ELEMENT_NODE) return;

  const el = node as Element;
  const tag = el.tagName?.toUpperCase() ?? "";
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") return;
  if (tag === "BR") {
    if (state.hasOutput) {
      state.pendingBreak = 0;
      state.chunks.push("\n");
    }
    return;
  }

  // Restore KaTeX LaTeX source before COPY_IGNORE skips `.katex-mathml`.
  if (el.classList?.contains("katex-display") || el.classList?.contains("katex")) {
    const tex = formatKatexElement(el);
    if (tex !== null) {
      const isDisplay = el.classList.contains("katex-display");
      if (isDisplay) requestBreak(state, 2);
      appendText(state, tex, true);
      if (isDisplay) requestBreak(state, 2);
      return;
    }
  }

  if (matchesSel(el, COPY_IGNORE_SELECTOR)) return;

  const copyText = el.getAttribute?.("data-copy-text");
  if (copyText) {
    appendText(state, copyText, true);
    return;
  }
  if (tag === "IMG" && el.classList?.contains("md-cat-emote")) {
    const alt = el.getAttribute?.("alt");
    if (alt) appendText(state, alt, true);
    return;
  }

  const breakKind: 0 | 1 | 2 = PARAGRAPH_BREAK_TAGS.has(tag) ? 2 : LINE_BREAK_TAGS.has(tag) ? 1 : 0;
  if (breakKind) requestBreak(state, breakKind);

  const nextInPre = inPre || matchesSel(el, PREFORMATTED_SELECTOR);
  if (tag === "TR") {
    const row = serializeTableRow(el, nextInPre);
    if (row) appendText(state, row, true);
  } else if (tag === "DETAILS" && !el.hasAttribute("open")) {
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === ELEMENT_NODE && (c as Element).tagName?.toUpperCase() === "SUMMARY") {
        walkCleanNode(c, state, nextInPre);
        break;
      }
    }
  } else {
    for (let c = el.firstChild; c; c = c.nextSibling) walkCleanNode(c, state, nextInPre);
  }

  if (breakKind) requestBreak(state, breakKind);
}

/** Serializes a DOM element or DocumentFragment into clean plain text. */
export function serializeCleanDomText(root: Node, startInPre = false): string {
  const state: SerializeState = { chunks: [], hasOutput: false, pendingBreak: 0 };
  const pre =
    startInPre || (root.nodeType === ELEMENT_NODE && matchesSel(root as Element, PREFORMATTED_SELECTOR));
  walkCleanNode(root, state, pre);
  return state.chunks.join("");
}

/** Extracts clean plain text from an element (fast-paths when no rich math/chrome exists). */
export function extractCleanElementText(el: Element): string {
  if (matchesSel(el, SPECIAL_COPY_SELECTOR) || Boolean(el.querySelector?.(SPECIAL_COPY_SELECTOR))) {
    return serializeCleanDomText(el);
  }
  return (el as HTMLElement).innerText ?? el.textContent ?? "";
}

function expandRangeForMath(range: Range): { expanded: Range; touchedMath: boolean } {
  const cloned = range.cloneRange();
  let touchedMath = false;
  const doc = range.startContainer.ownerDocument;
  if (!doc) return { expanded: cloned, touchedMath };

  const startEl = closestEl(range.startContainer);
  const startMath = startEl?.closest?.(".katex-display") ?? startEl?.closest?.(".katex") ?? null;
  if (startMath) {
    const mathEnd = doc.createRange();
    mathEnd.selectNodeContents(startMath);
    mathEnd.collapse(false);
    if (range.compareBoundaryPoints(Range.START_TO_START, mathEnd) < 0) {
      cloned.setStartBefore(startMath);
      touchedMath = true;
    }
  }

  const endEl = closestEl(range.endContainer);
  const endMath = endEl?.closest?.(".katex-display") ?? endEl?.closest?.(".katex") ?? null;
  if (endMath) {
    const mathStart = doc.createRange();
    mathStart.selectNodeContents(endMath);
    mathStart.collapse(true);
    if (range.compareBoundaryPoints(Range.END_TO_END, mathStart) > 0) {
      cloned.setEndAfter(endMath);
      touchedMath = true;
    }
  }

  return { expanded: cloned, touchedMath };
}

/**
 * Extracts cleaned plain text only when a Selection spans math, emoticons,
 * copy-text chips, or UI chrome; returns `null` to keep native browser copy untouched.
 */
export function extractCleanSelectionTextIfSpecial(selection: Selection | null): string | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (isEditable(closestEl(range.startContainer)) || isEditable(closestEl(range.endContainer))) {
    return null;
  }
  const { expanded, touchedMath } = expandRangeForMath(range);
  const fragment = expanded.cloneContents();
  if (!touchedMath && !fragment.querySelector?.(SPECIAL_COPY_SELECTOR)) return null;
  const startInPre = Boolean(closestEl(expanded.commonAncestorContainer)?.closest?.(PREFORMATTED_SELECTOR));
  return serializeCleanDomText(fragment, startInPre);
}

/** Reads the active Selection as clean plain text across copy/quote/context-menu flows. */
export function readCleanSelectionText(selection: Selection | null): string {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  return extractCleanSelectionTextIfSpecial(selection) ?? selection.toString();
}

/** Installs a single document-level `copy` listener rewriting `text/plain` for rich selections. */
export function installRichCopyHandler(doc: Document = document): () => void {
  const onCopy = (event: ClipboardEvent) => {
    if (event.defaultPrevented || !event.clipboardData) return;
    const activeEl = doc.activeElement;
    if (activeEl && activeEl.nodeType === ELEMENT_NODE && isEditable(activeEl)) return;
    const sel =
      doc.defaultView?.getSelection?.() ??
      (typeof window !== "undefined" ? window.getSelection?.() : null);
    const cleaned = extractCleanSelectionTextIfSpecial(sel);
    if (cleaned === null) return;
    event.clipboardData.setData("text/plain", cleaned);
    event.preventDefault();
  };
  doc.addEventListener("copy", onCopy);
  return () => doc.removeEventListener("copy", onCopy);
}
