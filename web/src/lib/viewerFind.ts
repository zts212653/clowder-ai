export const MAX_FIND_MATCHES = 5000;
export const MAX_HIGHLIGHT_RANGES = 2000;
export const MAX_FALLBACK_RECTS = 300;
export const VIEWER_FIND_HIGHLIGHT_NAME = "clowder-viewer-find";
export const VIEWER_FIND_ACTIVE_HIGHLIGHT_NAME = "clowder-viewer-find-active";

export interface TextSegment<TNode = Text> {
  node: TNode;
  text: string;
  start: number;
  end: number;
}

export interface TextRun<TNode = Text> {
  text: string;
  segments: TextSegment<TNode>[];
}

export interface RunMatch<TNode = Text> {
  startNode: TNode;
  startOffset: number;
  endNode: TNode;
  endOffset: number;
}

export interface FindMatchesResult<TNode = Text> {
  matches: RunMatch<TNode>[];
  capped: boolean;
}

export interface FallbackHighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  active: boolean;
}

interface RememberedViewerFindState {
  query: string;
  caseSensitive: boolean;
}

let rememberedState: RememberedViewerFindState = { query: "", caseSensitive: false };

export function getLastViewerFindState(): Readonly<RememberedViewerFindState> {
  return rememberedState;
}

export function setLastViewerFindState(patch: Partial<RememberedViewerFindState>): void {
  rememberedState = { ...rememberedState, ...patch };
}

function scanIndexOf(haystack: string, needle: string, maxCount: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const step = needle.length;
  let from = 0;
  while (from <= haystack.length - step && ranges.length < maxCount) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    ranges.push([idx, idx + step]);
    from = idx + step;
  }
  return ranges;
}

/**
 * Finds up to `maxCount` non-overlapping [start, end) UTF-16 offset pairs of `query` in `text`.
 * Handles rare Unicode characters whose lowercase expands in UTF-16 length (e.g. U+0130).
 */
export function findOffsetsInText(
  text: string,
  query: string,
  caseSensitive: boolean,
  maxCount: number,
): Array<[number, number]> {
  if (!query || !text || maxCount <= 0) return [];
  if (caseSensitive) return scanIndexOf(text, query, maxCount);

  const lowerNeedle = query.toLowerCase();
  const lowerText = text.toLowerCase();
  if (lowerText.length === text.length) return scanIndexOf(lowerText, lowerNeedle, maxCount);

  // Fallback when toLowerCase() expands string length: map lowered offsets back to source UTF-16 indices.
  let folded = "";
  const mapStart: number[] = [];
  const mapEnd: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const low = text[i].toLowerCase();
    for (let j = 0; j < low.length; j += 1) {
      mapStart.push(i);
      mapEnd.push(i + 1);
    }
    folded += low;
  }
  const ranges: Array<[number, number]> = [];
  for (const [s, e] of scanIndexOf(folded, lowerNeedle, maxCount)) {
    const start = mapStart[s];
    const end = mapEnd[e - 1];
    if (start !== undefined && end !== undefined && end > start) ranges.push([start, end]);
  }
  return ranges;
}

function locateSegment<TNode>(
  segments: readonly TextSegment<TNode>[],
  offset: number,
  isEnd: boolean,
): TextSegment<TNode> | null {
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
): FindMatchesResult<TNode> {
  if (!query || runs.length === 0 || maxMatches <= 0) return { matches: [], capped: false };
  const matches: RunMatch<TNode>[] = [];
  // Probe up to maxMatches + 1 across runs so cross-run exact caps never misreport overflow as exact.
  const probeLimit = maxMatches + 1;

  for (const run of runs) {
    if (!run.text || run.segments.length === 0) continue;
    for (const [start, end] of findOffsetsInText(run.text, query, caseSensitive, probeLimit - matches.length)) {
      const startSeg = locateSegment(run.segments, start, false);
      const endSeg = locateSegment(run.segments, end, true);
      if (!startSeg || !endSeg) continue;
      matches.push({
        startNode: startSeg.node,
        startOffset: start - startSeg.start,
        endNode: endSeg.node,
        endOffset: end - endSeg.start,
      });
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

export function formatFindCountLabel(
  activeIndex: number,
  total: number,
  capped: boolean,
  hasQuery: boolean,
  noMatchesLabel: string,
): string {
  if (!hasQuery) return "";
  if (total <= 0) return noMatchesLabel;
  const displayIndex = activeIndex >= 0 && activeIndex < total ? activeIndex + 1 : 1;
  return `${displayIndex} / ${capped ? `${total}+` : total}`;
}

export function sliceHighlightWindow<T>(
  items: readonly T[],
  activeIndex: number,
  limit: number,
): { start: number; end: number } {
  if (items.length <= limit) return { start: 0, end: items.length };
  const center = activeIndex >= 0 && activeIndex < items.length ? activeIndex : 0;
  let start = Math.max(0, center - Math.floor(limit / 2));
  let end = start + limit;
  if (end > items.length) {
    end = items.length;
    start = Math.max(0, end - limit);
  }
  return { start, end };
}

const SKIP_TAG_NAMES = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "SVG", "CANVAS",
  "AUDIO", "VIDEO", "BUTTON", "INPUT", "TEXTAREA", "SELECT",
]);

const SKIP_ELEMENT_SELECTOR =
  "[hidden], [data-viewer-find-ignore], .md-file-ln, .git-diff-ln, .md-file-truncated, .md-block-head, .md-code-fold-btn, .md-visual-wrap, .katex-mathml";

const BLOCK_TAG_NAMES = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BR", "CAPTION", "DD", "DETAILS", "DIV", "DL", "DT",
  "FIGCAPTION", "FIGURE", "FOOTER", "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI",
  "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TBODY", "TD", "TFOOT", "TH",
  "THEAD", "TR", "UL",
]);

/**
 * Walks rendered viewer DOM and groups contiguous inline Text nodes into block-scoped runs.
 * Cross-span tokens (syntax highlighting, bold/inline code in Markdown) stay in one run,
 * while separate code lines, diff columns, table cells, and headings stay isolated.
 */
export function collectViewerTextRuns(root: HTMLElement): TextRun<Text>[] {
  const runs: TextRun<Text>[] = [];
  let curSegments: TextSegment<Text>[] = [];
  let curText = "";

  const flush = () => {
    if (curSegments.length === 0) return;
    runs.push({ text: curText, segments: curSegments });
    curSegments = [];
    curText = "";
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      if (textNode.data.length > 0) {
        const start = curText.length;
        curText += textNode.data;
        curSegments.push({ node: textNode, text: textNode.data, start, end: curText.length });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName;
    if (SKIP_TAG_NAMES.has(tag) || el.matches(SKIP_ELEMENT_SELECTOR)) return;

    const isBlock = BLOCK_TAG_NAMES.has(tag);
    if (isBlock) flush();

    if (tag === "DETAILS" && !el.hasAttribute("open")) {
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === Node.ELEMENT_NODE && (child as Element).tagName === "SUMMARY") walk(child);
      }
      flush();
      return;
    }

    for (let child = el.firstChild; child; child = child.nextSibling) walk(child);
    if (isBlock) flush();
  };

  walk(root);
  flush();
  return runs;
}

export function createDomRange(match: RunMatch<Text>): Range | null {
  if (!match.startNode.isConnected || !match.endNode.isConnected) return null;
  if (match.startOffset < 0 || match.startOffset > match.startNode.data.length) return null;
  if (match.endOffset < 0 || match.endOffset > match.endNode.data.length) return null;
  try {
    const range = document.createRange();
    range.setStart(match.startNode, match.startOffset);
    range.setEnd(match.endNode, match.endOffset);
    return range;
  } catch {
    return null;
  }
}

export function readSeedSelectionFromContainer(container: HTMLElement | null): string | null {
  if (!container || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  if (startEl?.closest(SKIP_ELEMENT_SELECTOR)) return null;
  const text = sel.toString();
  return text && text.length <= 120 && !/[\r\n]/.test(text) ? text : null;
}

export function supportsCssHighlight(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

const cssHighlightOwners = new Map<string, { all: Range[]; active: Range | null }>();

function syncGlobalCssHighlights(): void {
  if (!supportsCssHighlight()) return;
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  for (const entry of cssHighlightOwners.values()) {
    allRanges.push(...entry.all);
    if (entry.active) activeRanges.push(entry.active);
  }
  const setOrDelete = (name: string, ranges: Range[], priority: number) => {
    if (ranges.length === 0) {
      CSS.highlights.delete(name);
      return;
    }
    const hl = new Highlight(...ranges);
    hl.priority = priority;
    CSS.highlights.set(name, hl);
  };
  setOrDelete(VIEWER_FIND_HIGHLIGHT_NAME, allRanges, 1);
  setOrDelete(VIEWER_FIND_ACTIVE_HIGHLIGHT_NAME, activeRanges, 2);
}

export function applyViewerCssHighlights(
  ownerId: string,
  matches: readonly RunMatch<Text>[],
  activeIndex: number,
): void {
  if (!supportsCssHighlight()) return;
  if (matches.length === 0) {
    cssHighlightOwners.delete(ownerId);
    syncGlobalCssHighlights();
    return;
  }
  const { start, end } = sliceHighlightWindow(matches, activeIndex, MAX_HIGHLIGHT_RANGES);
  const all: Range[] = [];
  let active: Range | null = null;
  for (let i = start; i < end; i += 1) {
    const range = createDomRange(matches[i]);
    if (!range) continue;
    if (i === activeIndex) active = range;
    else all.push(range);
  }
  cssHighlightOwners.set(ownerId, { all, active });
  syncGlobalCssHighlights();
}

export function clearViewerCssHighlights(ownerId: string): void {
  if (cssHighlightOwners.delete(ownerId)) syncGlobalCssHighlights();
}

export function measureFallbackHighlightRects(
  scrollContainer: HTMLElement,
  matches: readonly RunMatch<Text>[],
  activeIndex: number,
): FallbackHighlightRect[] {
  if (matches.length === 0) return [];
  const base = scrollContainer.getBoundingClientRect();
  const baseLeft = base.left - scrollContainer.scrollLeft;
  const baseTop = base.top - scrollContainer.scrollTop;
  const { start, end } = sliceHighlightWindow(matches, activeIndex, MAX_FALLBACK_RECTS);
  const out: FallbackHighlightRect[] = [];

  for (let i = start; i < end; i += 1) {
    const range = createDomRange(matches[i]);
    if (!range) continue;
    for (const r of Array.from(range.getClientRects())) {
      if (r.width <= 0 || r.height <= 0) continue;
      out.push({
        left: r.left - baseLeft,
        top: r.top - baseTop,
        width: r.width,
        height: r.height,
        active: i === activeIndex,
      });
    }
  }
  return out;
}

function getRangeDisplayRect(range: Range): DOMRect | null {
  for (const r of Array.from(range.getClientRects())) {
    if (r.width > 0 || r.height > 0) return r;
  }
  const box = range.getBoundingClientRect();
  return box.width > 0 || box.height > 0 ? box : null;
}

export function findInitialMatchIndex(
  scrollContainer: HTMLElement,
  matches: readonly RunMatch<Text>[],
): number {
  if (matches.length === 0) return -1;
  if (scrollContainer.scrollTop <= 8) return 0;
  const thresholdTop = scrollContainer.getBoundingClientRect().top - 4;
  for (let i = 0; i < matches.length; i += 1) {
    const range = createDomRange(matches[i]);
    const rect = range ? getRangeDisplayRect(range) : null;
    if (rect && rect.bottom >= thresholdTop) return i;
  }
  return 0;
}

function scrollHorizontalIfNeeded(container: HTMLElement, rect: DOMRect, padRatio: number, maxPad: number): void {
  if (container.scrollWidth <= container.clientWidth + 1) return;
  const box = container.getBoundingClientRect();
  const pad = Math.min(maxPad, box.width * padRatio);
  if (rect.left >= box.left + pad && rect.right <= box.right - pad) return;
  const next = container.scrollLeft + (rect.left - box.left) - pad;
  container.scrollLeft = Math.max(0, Math.min(next, container.scrollWidth - container.clientWidth));
}

function applyScrollMatch(
  scrollContainer: HTMLElement,
  match: RunMatch<Text>,
  opts?: { forceCenter?: boolean },
): void {
  if (!scrollContainer.isConnected) return;
  const range = createDomRange(match);
  if (!range) return;

  let cur: HTMLElement | null = match.startNode.parentElement;
  while (cur && cur !== scrollContainer) {
    const ox = window.getComputedStyle(cur).overflowX;
    if (ox === "auto" || ox === "scroll") {
      const innerRect = getRangeDisplayRect(range);
      if (innerRect) scrollHorizontalIfNeeded(cur, innerRect, 0.18, 48);
    }
    cur = cur.parentElement;
  }

  const rect = getRangeDisplayRect(range);
  if (!rect) return;
  const box = scrollContainer.getBoundingClientRect();
  const vPad = Math.min(40, box.height * 0.15);
  if (opts?.forceCenter || rect.top < box.top + vPad || rect.bottom > box.bottom - vPad) {
    const nextTop =
      scrollContainer.scrollTop + (rect.top - box.top) - Math.max(24, (box.height - rect.height) * 0.38);
    scrollContainer.scrollTop = Math.max(0, Math.min(nextTop, scrollContainer.scrollHeight - scrollContainer.clientHeight));
  }
  scrollHorizontalIfNeeded(scrollContainer, rect, 0.18, 64);
}

export function scrollMatchIntoView(
  scrollContainer: HTMLElement,
  match: RunMatch<Text>,
  opts?: { forceCenter?: boolean },
): void {
  if (!scrollContainer.isConnected) return;
  const range = createDomRange(match);
  if (!range) return;

  // Auto-expand collapsed Markdown code blocks only when the active match is clipped below the fold.
  const collapsed = match.startNode.parentElement?.closest<HTMLElement>(".md-code-scroll.is-collapsed");
  if (collapsed) {
    const clippedRect = getRangeDisplayRect(range);
    if (clippedRect && clippedRect.bottom > collapsed.getBoundingClientRect().bottom - 2) {
      const foldBtn = collapsed.parentElement?.querySelector<HTMLButtonElement>(".md-code-fold-btn");
      if (foldBtn) {
        foldBtn.click();
        window.requestAnimationFrame(() => applyScrollMatch(scrollContainer, match, opts));
        return;
      }
    }
  }

  applyScrollMatch(scrollContainer, match, opts);
}
