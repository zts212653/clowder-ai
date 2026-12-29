export const MAX_FIND_MATCHES = 5000;
export const MAX_HIGHLIGHT_RANGES = 2000;
export const VIEWER_FIND_HIGHLIGHT_NAME = "clowder-viewer-find";
export const VIEWER_FIND_ACTIVE_HIGHLIGHT_NAME = "clowder-viewer-find-active";

export interface TextSegment<TNode = Text> { node: TNode; start: number; end: number; }
export interface TextRun<TNode = Text> { text: string; segments: TextSegment<TNode>[]; }
export interface RunMatch<TNode = Text> { startNode: TNode; startOffset: number; endNode: TNode; endOffset: number; }

function scanIndexOf(haystack: string, needle: string, maxCount: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const step = needle.length;
  for (let from = 0; from <= haystack.length - step && ranges.length < maxCount; ) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    ranges.push([idx, idx + step]);
    from = idx + step;
  }
  return ranges;
}

export function findOffsetsInText(text: string, query: string, caseSensitive: boolean, maxCount: number): Array<[number, number]> {
  if (!query || !text || maxCount <= 0) return [];
  if (caseSensitive) return scanIndexOf(text, query, maxCount);
  const lowerNeedle = query.toLowerCase();
  const lowerText = text.toLowerCase();
  if (lowerText.length === text.length) return scanIndexOf(lowerText, lowerNeedle, maxCount);
  // Rare UTF-16 length expansion (e.g. U+0130 -> "i\u0307"): map lowered indices back to source offsets.
  let folded = "";
  const srcIndex: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const low = text[i].toLowerCase();
    for (let j = 0; j < low.length; j += 1) srcIndex.push(i);
    folded += low;
  }
  return scanIndexOf(folded, lowerNeedle, maxCount)
    .map(([s, e]): [number, number] => [srcIndex[s], srcIndex[e - 1] + 1])
    .filter(([s, e]) => s !== undefined && e > s);
}

function locateSegment<TNode>(segments: readonly TextSegment<TNode>[], offset: number, isEnd: boolean) {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid];
    if (isEnd ? offset <= seg.start : offset < seg.start) hi = mid - 1;
    else if (isEnd ? offset > seg.end : offset >= seg.end) lo = mid + 1;
    else return seg;
  }
  return null;
}

export function findMatchesInRuns<TNode>(
  runs: readonly TextRun<TNode>[],
  query: string,
  caseSensitive: boolean,
  maxMatches = MAX_FIND_MATCHES,
): { matches: RunMatch<TNode>[]; capped: boolean } {
  if (!query || runs.length === 0 || maxMatches <= 0) return { matches: [], capped: false };
  const matches: RunMatch<TNode>[] = [];
  const probeLimit = maxMatches + 1; // Probe +1 so cross-run exact caps never misreport overflow.
  for (const run of runs) {
    if (!run.text || run.segments.length === 0) continue;
    for (const [start, end] of findOffsetsInText(run.text, query, caseSensitive, probeLimit - matches.length)) {
      const s = locateSegment(run.segments, start, false);
      const e = locateSegment(run.segments, end, true);
      if (!s || !e) continue;
      matches.push({ startNode: s.node, startOffset: start - s.start, endNode: e.node, endOffset: end - e.start });
      if (matches.length > maxMatches) {
        matches.length = maxMatches;
        return { matches, capped: true };
      }
    }
  }
  return { matches, capped: false };
}

export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return delta > 0 ? 0 : total - 1;
  return (current + delta + total) % total;
}

export function formatFindCountLabel(activeIndex: number, total: number, capped: boolean, hasQuery: boolean, noMatchesLabel: string): string {
  if (!hasQuery) return "";
  if (total <= 0) return noMatchesLabel;
  return `${activeIndex >= 0 && activeIndex < total ? activeIndex + 1 : 1} / ${capped ? `${total}+` : total}`;
}

export function sliceHighlightWindow<T>(items: readonly T[], activeIndex: number, limit: number) {
  if (items.length <= limit) return { start: 0, end: items.length };
  const center = activeIndex >= 0 && activeIndex < items.length ? activeIndex : 0;
  const end = Math.min(items.length, Math.max(0, center - Math.floor(limit / 2)) + limit);
  return { start: Math.max(0, end - limit), end };
}

const SKIP_TAGS = new Set("SCRIPT STYLE NOSCRIPT TEMPLATE IFRAME SVG CANVAS AUDIO VIDEO BUTTON INPUT TEXTAREA SELECT".split(" "));
const SKIP_SELECTOR =
  "[hidden], [data-viewer-find-ignore], .md-file-ln, .git-diff-ln, .md-file-truncated, .md-block-head, .md-code-fold-btn, .md-visual-wrap, .katex-mathml";
const BLOCK_TAGS = new Set(
  "ADDRESS ARTICLE ASIDE BLOCKQUOTE BR CAPTION DD DETAILS DIV DL DT FIGCAPTION FIGURE FOOTER H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TBODY TD TFOOT TH THEAD TR UL".split(" "),
);

export function collectViewerTextRuns(root: HTMLElement): TextRun<Text>[] {
  const runs: TextRun<Text>[] = [];
  let segments: TextSegment<Text>[] = [];
  let text = "";
  const flush = () => {
    if (!segments.length) return;
    runs.push({ text, segments });
    segments = [];
    text = "";
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node as Text;
      if (t.data.length) segments.push({ node: t, start: text.length, end: (text += t.data).length });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag) || el.matches(SKIP_SELECTOR)) return;
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) flush();
    for (let c = el.firstChild; c; c = c.nextSibling) {
      if (tag === "DETAILS" && !el.hasAttribute("open") && (c.nodeType !== Node.ELEMENT_NODE || (c as Element).tagName !== "SUMMARY")) continue;
      walk(c);
    }
    if (isBlock) flush();
  };
  walk(root);
  flush();
  return runs;
}

export function createDomRange(match: RunMatch<Text>): Range | null {
  if (
    !match.startNode.isConnected || !match.endNode.isConnected ||
    match.startOffset < 0 || match.startOffset > match.startNode.data.length ||
    match.endOffset < 0 || match.endOffset > match.endNode.data.length
  ) return null;
  try {
    const range = document.createRange();
    range.setStart(match.startNode, match.startOffset);
    range.setEnd(match.endNode, match.endOffset);
    return range;
  } catch {
    return null;
  }
}

let activeHighlightOwner: string | null = null;

function setCssHighlight(name: string, ranges: Range[], priority: number): void {
  if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") return;
  if (!ranges.length) { CSS.highlights.delete(name); return; }
  const hl = new Highlight(...ranges);
  hl.priority = priority;
  CSS.highlights.set(name, hl);
}

export function applyViewerCssHighlights(ownerId: string, matches: readonly RunMatch<Text>[], activeIndex: number): void {
  if (!matches.length) { clearViewerCssHighlights(ownerId); return; }
  activeHighlightOwner = ownerId;
  const { start, end } = sliceHighlightWindow(matches, activeIndex, MAX_HIGHLIGHT_RANGES);
  const all: Range[] = [];
  const active: Range[] = [];
  for (let i = start; i < end; i += 1) {
    const range = createDomRange(matches[i]);
    if (range) (i === activeIndex ? active : all).push(range);
  }
  setCssHighlight(VIEWER_FIND_HIGHLIGHT_NAME, all, 1);
  setCssHighlight(VIEWER_FIND_ACTIVE_HIGHLIGHT_NAME, active, 2);
}

export function clearViewerCssHighlights(ownerId: string): void {
  if (activeHighlightOwner !== ownerId) return;
  activeHighlightOwner = null;
  setCssHighlight(VIEWER_FIND_HIGHLIGHT_NAME, [], 1);
  setCssHighlight(VIEWER_FIND_ACTIVE_HIGHLIGHT_NAME, [], 2);
}

export function findInitialMatchIndex(scrollContainer: HTMLElement, matches: readonly RunMatch<Text>[]): number {
  if (!matches.length) return -1;
  if (scrollContainer.scrollTop <= 8) return 0;
  const top = scrollContainer.getBoundingClientRect().top - 4;
  for (let i = 0; i < matches.length; i += 1) {
    const rect = createDomRange(matches[i])?.getBoundingClientRect();
    if (rect && (rect.width > 0 || rect.height > 0) && rect.bottom >= top) return i;
  }
  return 0;
}

function scrollHorizontalIfNeeded(container: HTMLElement, rect: DOMRect, maxPad: number): void {
  if (container.scrollWidth <= container.clientWidth + 1) return;
  const box = container.getBoundingClientRect();
  const pad = Math.min(maxPad, box.width * 0.18);
  if (rect.left >= box.left + pad && rect.right <= box.right - pad) return;
  container.scrollLeft = Math.max(0, Math.min(container.scrollLeft + (rect.left - box.left) - pad, container.scrollWidth - container.clientWidth));
}

function applyScrollMatch(scrollContainer: HTMLElement, match: RunMatch<Text>, forceCenter: boolean): void {
  const range = scrollContainer.isConnected ? createDomRange(match) : null;
  if (!range) return;
  for (let cur = match.startNode.parentElement; cur && cur !== scrollContainer; cur = cur.parentElement) {
    const ox = window.getComputedStyle(cur).overflowX;
    if (ox === "auto" || ox === "scroll") scrollHorizontalIfNeeded(cur, range.getBoundingClientRect(), 48);
  }
  const rect = range.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return;
  const box = scrollContainer.getBoundingClientRect();
  const vPad = Math.min(40, box.height * 0.15);
  if (forceCenter || rect.top < box.top + vPad || rect.bottom > box.bottom - vPad) {
    const nextTop = scrollContainer.scrollTop + (rect.top - box.top) - Math.max(24, (box.height - rect.height) * 0.38);
    scrollContainer.scrollTop = Math.max(0, Math.min(nextTop, scrollContainer.scrollHeight - scrollContainer.clientHeight));
  }
  scrollHorizontalIfNeeded(scrollContainer, rect, 64);
}

export function scrollMatchIntoView(scrollContainer: HTMLElement, match: RunMatch<Text>, forceCenter = false): void {
  // Auto-expand collapsed Markdown code blocks only when the active match sits below the fold.
  const collapsed = scrollContainer.isConnected ? match.startNode.parentElement?.closest<HTMLElement>(".md-code-scroll.is-collapsed") : null;
  const range = collapsed ? createDomRange(match) : null;
  if (collapsed && range && range.getBoundingClientRect().bottom > collapsed.getBoundingClientRect().bottom - 2) {
    const foldBtn = collapsed.parentElement?.querySelector<HTMLButtonElement>(".md-code-fold-btn");
    if (foldBtn) {
      foldBtn.click();
      window.requestAnimationFrame(() => applyScrollMatch(scrollContainer, match, forceCenter));
      return;
    }
  }
  applyScrollMatch(scrollContainer, match, forceCenter);
}
