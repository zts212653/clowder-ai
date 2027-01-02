const TRAILING_BR_ATTR = "data-trailing-br";
const TOKEN_ATTR = "data-token";

function normalizeTextValue(raw: string): string {
  return raw.replace(/\u00a0/g, " ");
}

/**
 * A <br> that closes its parent draws no extra line: it is either our own marked sentinel or
 * the filler browsers add after deleting next to a pill. Only the <br>s before it are newlines.
 */
function isFillerBr(el: HTMLElement): boolean {
  return el.hasAttribute(TRAILING_BR_ATTR) || (el.tagName === "BR" && !el.nextSibling);
}

function serializeChildList(nodes: NodeListOf<ChildNode> | ChildNode[]): string {
  let out = "";
  const arr = Array.from(nodes);
  for (let i = 0; i < arr.length; i++) {
    const node = arr[i];
    if (node.nodeType === Node.TEXT_NODE) {
      out += normalizeTextValue(node.nodeValue ?? "");
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const el = node as HTMLElement;
    if (isFillerBr(el)) continue;
    const token = el.getAttribute(TOKEN_ATTR);
    if (token !== null) {
      out += token;
      continue;
    }
    if (el.tagName === "BR") {
      out += "\n";
      continue;
    }
    if (el.tagName === "DIV" || el.tagName === "P") {
      const inner = serializeChildList(el.childNodes);
      if (out.length > 0 && !out.endsWith("\n")) {
        out += "\n";
      }
      out += inner;
      if (i < arr.length - 1 && !out.endsWith("\n")) {
        out += "\n";
      }
      continue;
    }
    out += serializeChildList(el.childNodes);
  }
  return out;
}

export function serializeEditorDom(root: HTMLElement): string {
  return serializeChildList(root.childNodes);
}

function nodeSerializedLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return normalizeTextValue(node.nodeValue ?? "").length;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return 0;
  const el = node as HTMLElement;
  if (isFillerBr(el)) return 0;
  const token = el.getAttribute(TOKEN_ATTR);
  if (token !== null) return token.length;
  if (el.tagName === "BR") return 1;
  return serializeChildList(el.childNodes).length;
}

function resolveOffsetInRoot(root: HTMLElement, targetNode: Node, targetOffset: number): number | null {
  let acc = 0;

  const walk = (parent: Node): number | null => {
    if (parent === targetNode) {
      const children = parent.childNodes;
      const limit = Math.min(targetOffset, children.length);
      for (let i = 0; i < limit; i++) {
        acc += nodeSerializedLength(children[i]);
      }
      return acc;
    }

    const children = parent.childNodes;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child === targetNode) {
        if (child.nodeType === Node.TEXT_NODE) {
          const val = normalizeTextValue(child.nodeValue ?? "");
          return acc + Math.min(targetOffset, val.length);
        }
        if (child.nodeType === Node.ELEMENT_NODE) {
          const el = child as HTMLElement;
          const token = el.getAttribute(TOKEN_ATTR);
          if (token !== null) {
            return acc + (targetOffset > 0 ? token.length : 0);
          }
          const found = walk(child);
          if (found !== null) return found;
        }
        return acc;
      }

      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as HTMLElement;
        const token = el.getAttribute(TOKEN_ATTR);
        if (token !== null) {
          if (el.contains(targetNode)) {
            return acc + token.length;
          }
          acc += token.length;
          continue;
        }
        if (el.contains(targetNode)) {
          const found = walk(el);
          if (found !== null) return found;
        }
      }

      acc += nodeSerializedLength(child);
    }
    return null;
  };

  return walk(root);
}

export function getTextOffsetsFromSelection(
  root: HTMLElement,
): { start: number; end: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const start = resolveOffsetInRoot(root, range.startContainer, range.startOffset);
  const end = resolveOffsetInRoot(root, range.endContainer, range.endOffset);
  if (start === null || end === null) return null;
  return start <= end ? { start, end } : { start: end, end: start };
}

export function findDomPointForOffset(
  root: HTMLElement,
  target: number,
): { container: Node; offset: number } {
  const children = Array.from(root.childNodes);
  let acc = 0;

  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.nodeType === Node.TEXT_NODE) {
      const len = normalizeTextValue(child.nodeValue ?? "").length;
      if (target <= acc + len) {
        return { container: child, offset: Math.max(0, target - acc) };
      }
      acc += len;
      continue;
    }

    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      if (isFillerBr(el)) {
        return { container: root, offset: i };
      }
      const token = el.getAttribute(TOKEN_ATTR);
      if (token !== null) {
        if (target <= acc) {
          return { container: root, offset: i };
        }
        if (target <= acc + token.length) {
          return { container: root, offset: i + 1 };
        }
        acc += token.length;
        continue;
      }
      if (el.tagName === "BR") {
        if (target <= acc) {
          return { container: root, offset: i };
        }
        if (target === acc + 1) {
          const next = children[i + 1];
          if (next && next.nodeType === Node.TEXT_NODE) {
            return { container: next, offset: 0 };
          }
          return { container: root, offset: i + 1 };
        }
        acc += 1;
        continue;
      }
      const len = nodeSerializedLength(child);
      if (target <= acc + len) {
        return { container: root, offset: i };
      }
      acc += len;
    }
  }

  return { container: root, offset: children.length };
}

export function setSelectionFromTextOffsets(
  root: HTMLElement,
  start: number,
  end: number = start,
): void {
  const sel = window.getSelection();
  if (!sel) return;
  const s = findDomPointForOffset(root, Math.max(0, start));
  const e = start === end ? s : findDomPointForOffset(root, Math.max(0, end));
  const range = document.createRange();
  range.setStart(s.container, s.offset);
  range.setEnd(e.container, e.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Native focus() drops a missing caret at the start, so place it at the end beforehand. */
export function focusEditorAtCaretOrEnd(root: HTMLElement, value: string): void {
  if (!getTextOffsetsFromSelection(root)) setSelectionFromTextOffsets(root, value.length);
  root.focus();
}

/**
 * Checks whether a DOM already serializing to `text` also has clean flat structure
 * and exact chip tokens matching `expectedChipTokens`.
 */
export function domChipsMatch(
  root: HTMLElement,
  expectedChipTokens: readonly string[],
  text: string,
): boolean {
  if (text === "") {
    return root.childNodes.length === 0;
  }
  const tokens: string[] = [];
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) return false;
    const el = child as HTMLElement;
    const tok = el.getAttribute(TOKEN_ATTR);
    if (tok !== null) {
      tokens.push(tok);
      continue;
    }
    if (el.tagName === "BR") continue;
    // Any browser-injected <div>/<p> wrapper should be normalized.
    return false;
  }
  if (tokens.length !== expectedChipTokens.length) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== expectedChipTokens[i]) return false;
  }
  return true;
}

/**
 * Returns the `[start, end]` range of an adjacent atomic chip token when the collapsed
 * selection sits immediately after it (Backspace) or immediately before it (Delete).
 */
export function findAdjacentChipRangeForDelete(
  root: HTMLElement,
  direction: "backward" | "forward",
): { start: number; end: number } | null {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return null;

  const { startContainer, startOffset } = range;
  let targetChip: HTMLElement | null = null;

  if (startContainer === root) {
    const idx = direction === "backward" ? startOffset - 1 : startOffset;
    const candidate = root.childNodes[idx];
    if (candidate?.nodeType === Node.ELEMENT_NODE && (candidate as HTMLElement).hasAttribute(TOKEN_ATTR)) {
      targetChip = candidate as HTMLElement;
    }
  } else if (startContainer.nodeType === Node.TEXT_NODE && startContainer.parentNode === root) {
    const textLen = (startContainer.nodeValue ?? "").length;
    if (direction === "backward" && startOffset === 0) {
      const prev = startContainer.previousSibling;
      if (prev?.nodeType === Node.ELEMENT_NODE && (prev as HTMLElement).hasAttribute(TOKEN_ATTR)) {
        targetChip = prev as HTMLElement;
      }
    } else if (direction === "forward" && startOffset === textLen) {
      const next = startContainer.nextSibling;
      if (next?.nodeType === Node.ELEMENT_NODE && (next as HTMLElement).hasAttribute(TOKEN_ATTR)) {
        targetChip = next as HTMLElement;
      }
    }
  }

  if (!targetChip) return null;
  const token = targetChip.getAttribute(TOKEN_ATTR) ?? "";
  let offset = 0;
  for (const child of Array.from(root.childNodes)) {
    if (child === targetChip) {
      return { start: offset, end: offset + token.length };
    }
    offset += nodeSerializedLength(child);
  }
  return null;
}
