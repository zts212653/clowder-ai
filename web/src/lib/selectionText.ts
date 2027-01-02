/**
 * Clean plain-text (and table HTML) extraction for rich DOM selections and Markdown elements.
 *
 * Restores KaTeX (`$...$` / `$$...$$`), Markdown tables (plus clean `<table>` HTML for spreadsheets),
 * ordered/unordered/task lists, fenced code blocks on cross-block selections, blockquotes/alerts,
 * inline cat emoticons, and mention/mode/work chips while stripping non-content UI chrome.
 */

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_FRAGMENT_NODE = 11;

const COPY_IGNORE_SELECTOR =
  "[hidden], [data-copy-ignore], .katex-mathml, .md-block-head, .md-code-fold-btn, .md-table-sticky-bar, .md-table-actions, .md-table-xscroll, .md-block-warn, .md-file-ln, .git-diff-ln, .md-file-truncated, .sr-only, .human-avatar-wrap, .agent-avatar-wrap, a[data-footnote-backref]";

const SPECIAL_COPY_SELECTOR =
  `.katex, .katex-display, .md-cat-emote, .md-file-ref, .md-work-ref, .md-topic-ref, .md-loop-ref, [data-copy-text], table, thead, tbody, tfoot, tr, ul, ol, li, blockquote, .md-alert, .md-code-block, .md-rich-block, ${COPY_IGNORE_SELECTOR}`;

const EDITABLE_SELECTOR =
  'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

const PARAGRAPH_BREAK_TAGS = new Set([
  "P", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "TABLE", "UL", "OL", "DL", "HR",
]);
const LINE_BREAK_TAGS = new Set([
  "DIV", "LI", "TR", "DT", "DD", "SECTION", "ARTICLE", "DETAILS", "SUMMARY",
]);
const TABLE_CONTAINER_TAGS = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR"]);
const TABLE_CELL_TAGS = new Set(["TD", "TH"]);
const PREFORMATTED_SELECTOR = "pre, .md-diff-line, .md-file-code, .git-diff-code";

type CellAlign = "left" | "center" | "right" | null;
interface ParsedTable { rows: Array<{ cells: string[]; isHeader: boolean; alignments: CellAlign[] }>; }
export interface CleanSelectionPayload { plain: string; html?: string; }
export interface ListContext { ordered: boolean; nextIndex: number; depth: number; }
interface SerializeState { chunks: string[]; hasOutput: boolean; pendingBreak: 0 | 1 | 2; }

const closestEl = (n: Node | null): Element | null => (!n ? null : n.nodeType === ELEMENT_NODE ? (n as Element) : n.parentElement);
const isEditable = (el: Element | null): boolean => Boolean(el?.closest?.(EDITABLE_SELECTOR));
const matchesSel = (el: Element, sel: string): boolean => typeof el.matches === "function" && el.matches(sel);
const tagOf = (n: Node): string => (n.nodeType === ELEMENT_NODE ? ((n as Element).tagName?.toUpperCase() ?? "") : "");

function formatKatexElement(el: Element): string | null {
  const tex = (el.querySelector?.('annotation[encoding="application/x-tex"]') ?? el.querySelector?.("annotation"))?.textContent?.trim();
  if (!tex) return null;
  const isDisplay = el.classList?.contains("katex-display") || Boolean(el.closest?.(".katex-display"));
  if (!isDisplay) return `$${tex}$`;
  return tex.includes("\n") ? `$$\n${tex}\n$$` : `$$${tex}$$`;
}

function appendText(state: SerializeState, text: string, preserveWhitespace: boolean): void {
  if (!text) return;
  if (!preserveWhitespace) {
    if (/^[\r\n\t ]*$/.test(text) && /[\r\n]/.test(text)) return;
    text = text.replace(/[\r\n\t ]+/g, " ");
    if (
      state.pendingBreak > 0 ||
      !state.hasOutput ||
      (text.startsWith(" ") && state.chunks[state.chunks.length - 1]?.endsWith(" "))
    ) {
      text = text.replace(/^ +/, "");
      if (!text) return;
    }
  }
  if (state.hasOutput && state.pendingBreak > 0) state.chunks.push(state.pendingBreak === 2 ? "\n\n" : "\n");
  state.pendingBreak = 0;
  state.chunks.push(text);
  state.hasOutput = true;
}

const requestBreak = (state: SerializeState, count: 1 | 2): void => {
  if (state.hasOutput && count > state.pendingBreak) state.pendingBreak = count;
};

function parseCellAlign(cell: Element): CellAlign {
  const raw = ((cell as HTMLElement).style?.textAlign || cell.getAttribute?.("align") || "").toLowerCase();
  return raw === "left" || raw === "center" || raw === "right" ? raw : null;
}

function formatCellForMarkdown(cell: Element): string {
  const raw = serializeCleanDomText(cell).trim();
  if (!raw) return "";
  return raw.split(/\n+/).map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("<br>").replace(/\|/g, "\\|");
}

function collectRowsFromNode(node: Node, inHead: boolean, out: ParsedTable["rows"]): void {
  const tag = tagOf(node);
  if (tag === "TR") {
    const cells: string[] = [];
    const alignments: CellAlign[] = [];
    let allTh = true;
    for (let c = node.firstChild; c; c = c.nextSibling) {
      const ct = tagOf(c);
      if (!TABLE_CELL_TAGS.has(ct)) continue;
      if (ct !== "TH") allTh = false;
      cells.push(formatCellForMarkdown(c as Element));
      alignments.push(parseCellAlign(c as Element));
    }
    if (cells.some((v) => v !== "")) out.push({ cells, isHeader: inHead || allTh, alignments });
    return;
  }
  if (TABLE_CONTAINER_TAGS.has(tag)) {
    const nextHead = inHead || tag === "THEAD";
    for (let c = node.firstChild; c; c = c.nextSibling) collectRowsFromNode(c, nextHead, out);
  }
}

function parseTableFromNodes(nodes: Node[]): ParsedTable | null {
  const rows: ParsedTable["rows"] = [];
  const looseCells: string[] = [];
  const looseAligns: CellAlign[] = [];
  let looseAllTh = true;
  for (const n of nodes) {
    const tag = tagOf(n);
    if (TABLE_CONTAINER_TAGS.has(tag)) collectRowsFromNode(n, false, rows);
    else if (TABLE_CELL_TAGS.has(tag)) {
      if (tag !== "TH") looseAllTh = false;
      looseCells.push(formatCellForMarkdown(n as Element));
      looseAligns.push(parseCellAlign(n as Element));
    }
  }
  if (looseCells.some((v) => v !== "")) rows.push({ cells: looseCells, isHeader: looseAllTh, alignments: looseAligns });
  if (rows.length === 0) return null;
  const maxCols = Math.max(...rows.map((r) => r.cells.length));
  return rows.length === 1 && maxCols < 2 ? null : { rows };
}

function formatParsedTableMarkdown(table: ParsedTable): string {
  const colCount = Math.max(...table.rows.map((r) => r.cells.length));
  const padRow = (cells: string[]) => `| ${Array.from({ length: colCount }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  const sep = (a: CellAlign) => (a === "center" ? ":---:" : a === "right" ? "---:" : a === "left" ? ":---" : "---");
  const lines = [padRow(table.rows[0].cells)];
  if (table.rows[0].isHeader) {
    lines.push(`| ${Array.from({ length: colCount }, (_, i) => sep(table.rows[0].alignments[i] ?? null)).join(" | ")} |`);
  }
  for (let i = 1; i < table.rows.length; i++) lines.push(padRow(table.rows[i].cells));
  return lines.join("\n");
}

const escapeHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function formatParsedTableHtml(table: ParsedTable): string {
  const colCount = Math.max(...table.rows.map((r) => r.cells.length));
  const renderRow = (cells: string[], cellTag: "th" | "td") =>
    `<tr>${Array.from({ length: colCount }, (_, i) => {
      const val = (cells[i] ?? "").replace(/\\\|/g, "|").split("<br>").map(escapeHtml).join("<br>");
      return `<${cellTag}>${val}</${cellTag}>`;
    }).join("")}</tr>`;
  const hasHeader = table.rows[0]?.isHeader;
  const headHtml = hasHeader ? `<thead>${renderRow(table.rows[0].cells, "th")}</thead>` : "";
  const bodyRows = (hasHeader ? table.rows.slice(1) : table.rows).map((r) => renderRow(r.cells, "td")).join("");
  return `<table>${headHtml}${bodyRows ? `<tbody>${bodyRows}</tbody>` : ""}</table>`;
}

function unwrapPureTableNodes(root: Node): Node[] | null {
  const collected: Node[] = [];
  const visit = (parent: Node): boolean => {
    for (let c = parent.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === TEXT_NODE) {
        if ((c.nodeValue ?? "").trim() !== "") return false;
        continue;
      }
      if (c.nodeType !== ELEMENT_NODE) continue;
      const el = c as Element;
      if (matchesSel(el, COPY_IGNORE_SELECTOR)) continue;
      const tag = tagOf(el);
      if (TABLE_CONTAINER_TAGS.has(tag) || TABLE_CELL_TAGS.has(tag)) {
        collected.push(el);
      } else if (el.classList?.contains("md-table-outer") || el.classList?.contains("md-table-wrap")) {
        if (!visit(el)) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  return visit(root) && collected.length > 0 ? collected : null;
}

function fenceCodeText(code: string, lang: string): string {
  const clean = code.replace(/\n$/, "");
  const runs = clean.match(/`+/g);
  const fence = "`".repeat(Math.max(3, ...(runs ? runs.map((r) => r.length + 1) : [3])));
  return `${fence}${lang.trim()}\n${clean}\n${fence}`;
}

function extractTaskCheckboxState(li: Element): { checked: boolean; inputEl: Element } | null {
  const checkIn = (parent: Element): { checked: boolean; inputEl: Element } | null => {
    for (let c = parent.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== ELEMENT_NODE) continue;
      const el = c as Element;
      const tag = tagOf(el);
      if (tag === "INPUT" && (el.getAttribute?.("type") ?? "").toLowerCase() === "checkbox") {
        return { checked: Boolean((el as HTMLInputElement).checked) || el.hasAttribute("checked"), inputEl: el };
      }
      if (tag === "P" && parent === li) return checkIn(el);
      break;
    }
    return null;
  };
  return checkIn(li);
}

function serializeBlockquote(el: Element, alertKind: string | null): string {
  const bodyEl = alertKind ? (el.querySelector?.(".md-alert-body") ?? el) : el;
  const innerState: SerializeState = { chunks: [], hasOutput: false, pendingBreak: 0 };
  walkChildrenWithTableGrouping(bodyEl, innerState, false);
  const inner = innerState.chunks.join("").trim();
  const lines = inner ? inner.split("\n").map((l) => (l ? `> ${l}` : ">")) : [];
  return alertKind ? [`> [!${alertKind.toUpperCase()}]`, ...lines].join("\n") : lines.join("\n");
}

function serializeListChildren(parent: Node, state: SerializeState, inPre: boolean, listCtx: ListContext): void {
  const indent = "  ".repeat(listCtx.depth);
  let idx = listCtx.nextIndex;
  for (let c = parent.firstChild; c; c = c.nextSibling) {
    if (tagOf(c) !== "LI") continue;
    const li = c as Element;
    const task = extractTaskCheckboxState(li);
    const marker = task ? (task.checked ? "- [x] " : "- [ ] ") : listCtx.ordered ? `${idx++}. ` : "- ";
    const itemState: SerializeState = { chunks: [], hasOutput: false, pendingBreak: 0 };
    const nestedLists: Element[] = [];
    for (let child = li.firstChild; child; child = child.nextSibling) {
      const childTag = tagOf(child);
      if (child === task?.inputEl) continue;
      if (childTag === "UL" || childTag === "OL") {
        nestedLists.push(child as Element);
        continue;
      }
      walkCleanNode(child, itemState, inPre, undefined, task?.inputEl ?? null);
    }
    const itemText = itemState.chunks.join("").trim();
    if (itemText) {
      const prefixed = itemText.split("\n").map((line, i) => (i === 0 ? `${indent}${marker}${line}` : `${indent}  ${line}`)).join("\n");
      requestBreak(state, 1);
      appendText(state, prefixed, true);
    }
    for (const sub of nestedLists) {
      const subOrdered = tagOf(sub) === "OL";
      const subStart = subOrdered ? Number.parseInt(sub.getAttribute?.("start") ?? "1", 10) || 1 : 1;
      serializeListChildren(sub, state, inPre, { ordered: subOrdered, nextIndex: subStart, depth: listCtx.depth + 1 });
    }
  }
}

function walkChildrenWithTableGrouping(
  parent: Node,
  state: SerializeState,
  inPre: boolean,
  listCtx?: ListContext,
  skipNode?: Node | null,
): void {
  if (listCtx) {
    serializeListChildren(parent, state, inPre, listCtx);
    return;
  }
  let c = parent.firstChild;
  while (c) {
    const tag = tagOf(c);
    if (TABLE_CONTAINER_TAGS.has(tag) || TABLE_CELL_TAGS.has(tag)) {
      const group: Node[] = [];
      while (c) {
        const curTag = tagOf(c);
        if (TABLE_CONTAINER_TAGS.has(curTag) || TABLE_CELL_TAGS.has(curTag)) {
          group.push(c);
          c = c.nextSibling;
        } else if (c.nodeType === TEXT_NODE && (c.nodeValue ?? "").trim() === "") {
          c = c.nextSibling;
        } else {
          break;
        }
      }
      const parsed = parseTableFromNodes(group);
      if (parsed) {
        requestBreak(state, 2);
        appendText(state, formatParsedTableMarkdown(parsed), true);
        requestBreak(state, 2);
      } else {
        for (const item of group) walkCleanNode(item, state, inPre, undefined, skipNode);
      }
      continue;
    }
    walkCleanNode(c, state, inPre, undefined, skipNode);
    c = c.nextSibling;
  }
}

function walkCleanNode(node: Node, state: SerializeState, inPre: boolean, listCtx?: ListContext, skipNode?: Node | null): void {
  if (skipNode && node === skipNode) return;
  if (node.nodeType === TEXT_NODE) {
    appendText(state, node.nodeValue ?? "", inPre);
    return;
  }
  if (node.nodeType === DOCUMENT_FRAGMENT_NODE) {
    walkChildrenWithTableGrouping(node, state, inPre, listCtx, skipNode);
    return;
  }
  if (node.nodeType !== ELEMENT_NODE) return;

  const el = node as Element;
  const tag = tagOf(el);
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" || tag === "INPUT") return;
  if (tag === "BR") {
    if (state.hasOutput) { state.pendingBreak = 0; state.chunks.push("\n"); }
    return;
  }
  if (tag === "HR") {
    requestBreak(state, 2);
    appendText(state, "---", true);
    requestBreak(state, 2);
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
  if (copyText) { appendText(state, copyText, true); return; }
  if (tag === "IMG" && el.classList?.contains("md-cat-emote")) {
    const alt = el.getAttribute?.("alt");
    if (alt) appendText(state, alt, true);
    return;
  }

  if (el.classList?.contains("md-code-block") || el.classList?.contains("md-rich-block")) {
    const codeHost = el.querySelector?.("pre, .md-diff-body");
    if (codeHost) {
      const code = serializeCleanDomText(codeHost, true);
      if (code) {
        requestBreak(state, 2);
        appendText(state, fenceCodeText(code, el.getAttribute?.("data-code-lang") ?? ""), true);
        requestBreak(state, 2);
      }
    }
    return;
  }

  if (tag === "BLOCKQUOTE" || el.classList?.contains("md-alert")) {
    const alertKind = el.classList?.contains("md-alert") ? (el.getAttribute?.("data-alert-kind") ?? "note") : null;
    const quoted = serializeBlockquote(el, alertKind);
    if (quoted) { requestBreak(state, 2); appendText(state, quoted, true); requestBreak(state, 2); }
    return;
  }

  if (tag === "UL" || tag === "OL") {
    const ordered = tag === "OL";
    const start = ordered ? Number.parseInt(el.getAttribute?.("start") ?? "1", 10) || 1 : 1;
    requestBreak(state, 2);
    serializeListChildren(el, state, inPre, { ordered, nextIndex: start, depth: 0 });
    requestBreak(state, 2);
    return;
  }

  if (tag === "TABLE") {
    const parsed = parseTableFromNodes([el]);
    if (parsed) { requestBreak(state, 2); appendText(state, formatParsedTableMarkdown(parsed), true); requestBreak(state, 2); return; }
  }

  const breakKind: 0 | 1 | 2 = PARAGRAPH_BREAK_TAGS.has(tag) ? 2 : LINE_BREAK_TAGS.has(tag) ? 1 : 0;
  if (breakKind) requestBreak(state, breakKind);

  const nextInPre = inPre || matchesSel(el, PREFORMATTED_SELECTOR);
  if (tag === "DETAILS" && !el.hasAttribute("open")) {
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (tagOf(c) === "SUMMARY") { walkCleanNode(c, state, nextInPre, undefined, skipNode); break; }
    }
  } else {
    walkChildrenWithTableGrouping(el, state, nextInPre, undefined, skipNode);
  }
  if (breakKind) requestBreak(state, breakKind);
}

/** Serializes a DOM element or DocumentFragment into clean plain text. */
export function serializeCleanDomText(root: Node, startInPre = false, listCtx?: ListContext): string {
  const state: SerializeState = { chunks: [], hasOutput: false, pendingBreak: 0 };
  const pre = startInPre || (root.nodeType === ELEMENT_NODE && matchesSel(root as Element, PREFORMATTED_SELECTOR));
  walkCleanNode(root, state, pre, listCtx);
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

function resolveFragmentListContext(range: Range, fragment: Node): ListContext | undefined {
  let hasDirectLi = false;
  for (let c = fragment.firstChild; c; c = c.nextSibling) {
    if (tagOf(c) === "LI") { hasDirectLi = true; break; }
  }
  if (!hasDirectLi) return undefined;
  const listEl = closestEl(range.commonAncestorContainer)?.closest?.("ol, ul");
  if (!listEl) return undefined;
  const ordered = tagOf(listEl) === "OL";
  let nextIndex = ordered ? Number.parseInt(listEl.getAttribute?.("start") ?? "1", 10) || 1 : 1;
  if (ordered) {
    const startLi = closestEl(range.startContainer)?.closest?.("li");
    if (startLi) {
      for (let c = listEl.firstChild; c && c !== startLi; c = c.nextSibling) {
        if (tagOf(c) === "LI") nextIndex += 1;
      }
    }
  }
  return { ordered, nextIndex, depth: 0 };
}

function hasSpecialContent(fragment: ParentNode): boolean {
  if (fragment.querySelector?.(SPECIAL_COPY_SELECTOR)) return true;
  const cells = fragment.querySelectorAll?.("td, th");
  return Boolean(cells && cells.length >= 2);
}

/**
 * Extracts cleaned plain text (and clean `<table>` HTML for pure table selections)
 * only when a Selection spans rich math, tables, lists, code/quote blocks, chips, or UI chrome.
 * Returns `null` to keep native browser selection/copy behavior untouched.
 */
export function extractCleanSelectionPayloadIfSpecial(selection: Selection | null): CleanSelectionPayload | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (isEditable(closestEl(range.startContainer)) || isEditable(closestEl(range.endContainer))) return null;
  const { expanded, touchedMath } = expandRangeForMath(range);
  const fragment = expanded.cloneContents();
  if (!touchedMath && !hasSpecialContent(fragment)) return null;

  const listCtx = resolveFragmentListContext(expanded, fragment);
  const startInPre = Boolean(closestEl(expanded.commonAncestorContainer)?.closest?.(PREFORMATTED_SELECTOR));
  const plain = serializeCleanDomText(fragment, startInPre, listCtx);

  const pureTableNodes = unwrapPureTableNodes(fragment);
  const parsedPureTable = pureTableNodes ? parseTableFromNodes(pureTableNodes) : null;
  return parsedPureTable ? { plain, html: formatParsedTableHtml(parsedPureTable) } : { plain };
}

/** Backwards-compatible text-only helper for selection cleaning. */
export function extractCleanSelectionTextIfSpecial(selection: Selection | null): string | null {
  return extractCleanSelectionPayloadIfSpecial(selection)?.plain ?? null;
}

/** Reads the active Selection as clean plain text across copy/quote/context-menu flows. */
export function readCleanSelectionText(selection: Selection | null): string {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  return extractCleanSelectionTextIfSpecial(selection) ?? selection.toString();
}

/** Installs a single document-level `copy` listener rewriting clipboard payloads for rich selections. */
export function installRichCopyHandler(doc: Document = document): () => void {
  const onCopy = (event: ClipboardEvent) => {
    if (event.defaultPrevented || !event.clipboardData) return;
    const activeEl = doc.activeElement;
    if (activeEl && activeEl.nodeType === ELEMENT_NODE && isEditable(activeEl)) return;
    const sel =
      doc.defaultView?.getSelection?.() ??
      (typeof window !== "undefined" ? window.getSelection?.() : null);
    const payload = extractCleanSelectionPayloadIfSpecial(sel);
    if (payload === null) return;
    event.clipboardData.setData("text/plain", payload.plain);
    if (payload.html) event.clipboardData.setData("text/html", payload.html);
    event.preventDefault();
  };
  doc.addEventListener("copy", onCopy);
  return () => doc.removeEventListener("copy", onCopy);
}
