// Keep tables, lists, quotations and fenced code intact. Count top-level
// rendered blocks, not lines of Markdown or the characters in a link target.
type ReadingBlock = Pick<Element, "tagName" | "textContent"> & { classList?: Pick<DOMTokenList, "contains"> };

export function visibleBlockCount(blocks: readonly ReadingBlock[]): number {
  const count = blocks.length;
  if (count < 2) return count;
  if (count <= 6 && blocks.reduce((n, b) => n + (b.textContent?.length ?? 0), 0) <= 750) {
    return count;
  }
  let end = 0;
  let chars = 0;
  while (end < count && end < 4 && chars < 600) {
    chars += blocks[end++].textContent?.length ?? 0;
  }
  // A section label should keep the content it introduces.
  while (end < count && /^(H[1-6]|HR)$/.test(blocks[end - 1].tagName)) end++;
  // Keep a short takeaway with a table even when an extra introductory
  // paragraph has moved the table to the very end of the preview.
  const last = blocks[end - 1];
  const next = blocks[end];
  if ((last.tagName === "TABLE" || last.classList?.contains("md-table-outer")) &&
      next?.tagName === "P" && (next.textContent?.length ?? 0) <= 150) {
    end++;
  }
  return end;
}
