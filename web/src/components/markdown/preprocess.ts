export interface FrontmatterEntry {
  key: string;
  value: string;
}

export type ContentSegment =
  | { kind: "frontmatter"; raw: string; entries: FrontmatterEntry[] }
  | { kind: "markdown"; text: string; unclosedFence?: boolean }
  | { kind: "visual"; file: string; title?: string };

export interface PreprocessResult {
  segments: ContentSegment[];
  hasMath: boolean;
  hasHtml: boolean;
}

const MAX_VISUALS_PER_MESSAGE = 8;
const STREAMING_CHUNK_TARGET_CHARS = 900;

function isSafeStreamingSplitBoundary(
  nextLine: string | undefined,
  inMathBlock: boolean,
  htmlBlockDepth: number,
): boolean {
  if (inMathBlock || htmlBlockDepth > 0 || nextLine === undefined) return false;
  const trimmed = nextLine.trim();
  if (!trimmed) return false;
  // Avoid splitting inside indented continuations, tables, list items, or blockquotes
  // where breaking across ReactMarkdown roots could alter list numbering or table parsing.
  if (/^[ \t]{2,}/.test(nextLine)) return false;
  if (/^(?:[-*+]|\d+[.)])\s/.test(trimmed)) return false;
  if (trimmed.startsWith("|") || trimmed.startsWith(">")) return false;
  return true;
}

function updateHtmlBlockDepth(line: string, depth: number): number {
  const opens = (line.match(/<(?:details|pre|table)\b[^>]*>/gi) ?? []).length;
  const closes = (line.match(/<\/(?:details|pre|table)\s*>/gi) ?? []).length;
  return Math.max(0, depth + opens - closes);
}

const VISUAL_DIRECTIVE_RE =
  /^\s*::(?:clowder|orca)-visual\{([^}]*)\}\s*$/;

const ATTR_RE = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const SAFE_VISUAL_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.html?$/i;

const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*:(.*)$/;

/**
 * Extracts a valid leading YAML frontmatter block (`---\nkey: value\n---`) so
 * CommonMark does not misinterpret the closing `---` as a Setext H2 underline.
 */
function extractLeadingFrontmatter(
  lines: string[],
): { raw: string; entries: FrontmatterEntry[]; bodyStartLine: number } | null {
  if (lines.length < 3) return null;
  if (lines[0].trim() !== "---") return null;

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx <= 1) return null;

  const yamlLines = lines.slice(1, closeIdx);
  let hasTopLevelKey = false;
  const entries: FrontmatterEntry[] = [];

  for (const rawLine of yamlLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Indented continuation or YAML list item
    if (/^[ \t]+/.test(rawLine) || /^-\s+/.test(trimmed)) {
      if (entries.length > 0) {
        const prev = entries[entries.length - 1];
        const piece = trimmed.replace(/^-\s+/, "• ");
        prev.value = prev.value ? `${prev.value}\n${piece}` : piece;
      }
      continue;
    }

    const km = rawLine.match(FRONTMATTER_KEY_RE);
    if (!km) {
      // Non-YAML prose line between `---` horizontal rules: abort frontmatter extraction.
      return null;
    }
    hasTopLevelKey = true;
    const key = km[1].trim();
    let val = km[2].trim();
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      val = "";
    } else if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    entries.push({ key, value: val });
  }

  if (!hasTopLevelKey) return null;
  return {
    raw: yamlLines.join("\n"),
    entries,
    bodyStartLine: closeIdx + 1,
  };
}

export interface PreprocessOptions {
  /** Skip `::clowder-visual` directives and `html preview` auto-rewrites (used for untrusted external content). */
  disableVisuals?: boolean;
}

/**
 * Prepares raw agent/user markdown for safe, streaming-friendly rendering:
 * 1. Extracts leading YAML frontmatter into a dedicated collapsible segment.
 * 2. Splits standalone ::clowder-visual{...} / ::orca-visual{...} directives outside fences.
 * 3. Converts \(...\) and \[...\] math delimiters outside code spans/fences to $/$$,
 *    preserving blockquote/list prefixes and guarding non-math inline currency/env `$`.
 * 4. Marks segments ending with an unclosed fenced block during streaming.
 */
export function preprocessMarkdown(
  raw: string,
  streaming = false,
  options?: PreprocessOptions,
): PreprocessResult {
  if (!raw) return { segments: [], hasMath: false, hasHtml: false };

  const disableVisuals = options?.disableVisuals ?? false;

  const text = raw.replace(/\r\n/g, "\n");

  const lines = text.split("\n");
  const segments: ContentSegment[] = [];
  let buf: string[] = [];
  let visualCount = 0;

  let startLine = 0;
  const fm = extractLeadingFrontmatter(lines);
  if (fm) {
    segments.push({
      kind: "frontmatter",
      raw: fm.raw,
      entries: fm.entries,
    });
    startLine = fm.bodyStartLine;
  }

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inMathBlock = false;
  let htmlBlockDepth = 0;
  let bufChars = 0;
  let hasMath = false;
  let hasHtml = false;

  const flushMarkdown = (unclosed = false) => {
    if (buf.length === 0) return;
    const joined = buf.join("\n");
    buf = [];
    bufChars = 0;
    if (!joined.trim()) return;
    const normalized = normalizeMathOutsideCode(joined);
    if (normalized.hasMath) hasMath = true;
    if (normalized.hasHtml) hasHtml = true;
    segments.push({
      kind: "markdown",
      text: normalized.text,
      unclosedFence: unclosed,
    });
  };

  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);

    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      // Preserve ```html preview / interactive flags across rehype-raw + sanitize.
      const info = fenceMatch[2].trim();
      const pushed =
        !disableVisuals &&
        /^(?:html|htm)\s+(?:preview|interactive|live|widget|render)\b/i.test(info)
          ? `${fenceMatch[1]}html-preview`
          : line;
      buf.push(pushed);
      bufChars += pushed.length + 1;
      continue;
    }

    if (inFence) {
      buf.push(line);
      bufChars += line.length + 1;
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (!disableVisuals && visualCount < MAX_VISUALS_PER_MESSAGE) {
      const m = line.match(VISUAL_DIRECTIVE_RE);
      if (m) {
        const parsed = parseVisualAttrs(m[1]);
        if (parsed && SAFE_VISUAL_FILE_RE.test(parsed.file)) {
          flushMarkdown(false);
          segments.push({
            kind: "visual",
            file: parsed.file,
            title: parsed.title,
          });
          visualCount++;
          continue;
        }
      }
    }

    if (streaming) {
      const trimmed = line.trim();
      inMathBlock = updateStreamingMathBlock(line, inMathBlock);
      if (trimmed.includes("<")) htmlBlockDepth = updateHtmlBlockDepth(trimmed, htmlBlockDepth);

      // During streaming, seal completed top-level blocks at blank lines once a chunk reaches
      // ~900 chars so MemoizedMarkdownSegment skips re-parsing/re-highlighting prior paragraphs & code blocks.
      if (
        trimmed === "" &&
        bufChars >= STREAMING_CHUNK_TARGET_CHARS &&
        isSafeStreamingSplitBoundary(lines[i + 1], inMathBlock, htmlBlockDepth)
      ) {
        flushMarkdown(false);
        continue;
      }
    }

    buf.push(line);
    bufChars += line.length + 1;
  }

  flushMarkdown(inFence && streaming);
  return { segments, hasMath, hasHtml };
}

function parseVisualAttrs(raw: string): { file: string; title?: string } | null {
  let file = "";
  let title: string | undefined;
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw)) !== null) {
    const key = m[1].toLowerCase();
    const val = (m[2] ?? m[3] ?? "").trim();
    if (key === "file") file = val;
    else if (key === "title" && val) title = val;
  }
  if (!file) return null;
  return { file, title };
}

/**
 * Converts LaTeX \(...\) and \[...\] delimiters into remark-math compatible $...$ and $$...$$
 * while leaving fenced code blocks and inline backtick spans untouched.
 */
function normalizeMathOutsideCode(md: string): { text: string; hasMath: boolean; hasHtml: boolean } {
  const lines = md.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let hasMath = false;
  let hasHtml = false;

  let nonCodeChunk: string[] = [];
  const flushChunk = () => {
    if (nonCodeChunk.length === 0) return;
    const converted = convertMathInText(nonCodeChunk.join("\n"));
    if (converted.hasMath) hasMath = true;
    if (converted.hasHtml) hasHtml = true;
    out.push(converted.text);
    nonCodeChunk = [];
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!inFence && fenceMatch) {
      flushChunk();
      inFence = true;
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      if ((fenceMatch[2].trim().split(/\s+/)[0]?.toLowerCase() ?? "") === "math") {
        hasMath = true;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    nonCodeChunk.push(line);
  }
  flushChunk();
  return { text: out.join("\n"), hasMath, hasHtml };
}

const CONTAINER_PREFIX_RE = /^([ \t]*(?:(?:>[ \t]*)|(?:(?:[-*+]|\d+[.)])[ \t]+))*)(.*)$/;
const NON_MATH_BLOCK_LINE_RE = /^(?:#{1,6}\s|[-*_]{3,}\s*$|\|?[-: ]+\|)/;

function splitContainerPrefix(line: string): {
  openPrefix: string;
  contPrefix: string;
  rest: string;
  quoteDepth: number;
} {
  const m = line.match(CONTAINER_PREFIX_RE);
  const openPrefix = m ? m[1] : "";
  const rest = m ? m[2] : line;
  const contPrefix = openPrefix.replace(
    /(?:[-*+]|\d+[.)])(?=[ \t])/g,
    (tok) => " ".repeat(tok.length),
  );
  return { openPrefix, contPrefix, rest, quoteDepth: (openPrefix.match(/>/g) ?? []).length };
}

function splitQuotePrefix(
  line: string,
  quoteDepth: number,
): { prefix: string; rest: string; matched: number } {
  let pos = 0;
  let matched = 0;
  while (matched < quoteDepth) {
    const m = line.slice(pos).match(/^[ \t]*>[ \t]?/);
    if (!m) break;
    pos += m[0].length;
    matched++;
  }
  return { prefix: line.slice(0, pos), rest: line.slice(pos), matched };
}

function isEscapedAt(line: string, idx: number): boolean {
  let backslashes = 0;
  for (let k = idx - 1; k >= 0 && line[k] === "\\"; k--) backslashes++;
  return backslashes % 2 === 1;
}

function findUnescapedDoubleDollar(line: string, from = 0): number {
  for (let i = from; i < line.length - 1; i++) {
    if (line[i] === "$" && line[i + 1] === "$" && !isEscapedAt(line, i)) return i;
  }
  return -1;
}

function updateStreamingMathBlock(line: string, inMathBlock: boolean): boolean {
  const trimmed = line.trim();
  if (inMathBlock) return !(trimmed === "\\]" || findUnescapedDoubleDollar(trimmed) >= 0);
  if (trimmed === "\\[") return true;
  const { rest } = splitContainerPrefix(line);
  return rest.startsWith("$$") && rest[2] !== "$" && findUnescapedDoubleDollar(rest, 2) < 0;
}

/**
 * Masks CommonMark inline code spans (matching exact backtick run lengths within a paragraph)
 * so math normalization never mutates code spans or loses line-level container prefixes.
 */
function maskInlineCodeSpans(text: string): { masked: string; restore: (s: string) => string } {
  if (!text.includes("`")) return { masked: text, restore: (s) => s };
  let sentinel = "\uE000";
  while (text.includes(sentinel)) sentinel += "\uE001";

  const spans: string[] = [];
  let out = "";
  let last = 0;
  for (let i = 0; i < text.length; ) {
    if (text[i] !== "`" || isEscapedAt(text, i)) {
      i++;
      continue;
    }
    let tickLen = 0;
    while (text[i + tickLen] === "`") tickLen++;

    let close = -1;
    for (let j = i + tickLen; j < text.length; ) {
      if (text[j] === "\n") {
        let k = j + 1;
        while (text[k] === " " || text[k] === "\t") k++;
        if (text[k] === "\n") break;
        j++;
      } else if (text[j] === "`") {
        let run = 0;
        while (text[j + run] === "`") run++;
        if (run === tickLen) {
          close = j;
          break;
        }
        j += run;
      } else {
        j++;
      }
    }

    if (close >= 0) {
      out += `${text.slice(last, i)}${sentinel}${spans.length}${sentinel}`;
      spans.push(text.slice(i, close + tickLen));
      i = close + tickLen;
      last = i;
    } else {
      i += tickLen;
    }
  }

  if (spans.length === 0) return { masked: text, restore: (s) => s };
  out += text.slice(last);
  const restoreRe = new RegExp(`${sentinel}(\\d+)${sentinel}`, "g");
  return { masked: out, restore: (s) => s.replace(restoreRe, (_m, n: string) => spans[Number(n)]) };
}

/**
 * Normalizes `$$...$$` display math blocks into canonical fenced form (`$$\n...\n$$`)
 * so `remark-math` never treats inline opening tokens (e.g. `$$\boxed{`, `$$\begin{aligned}`)
 * as fence metadata or leaves inline closing lines (e.g. `}$$`, `\end{aligned}$$`) unclosed,
 * and elevates standalone single-line `$$...$$` equations to display mode.
 */
function normalizeDisplayDollarBlocks(text: string): string {
  if (!text.includes("$$")) return text;

  const lines = text.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const { openPrefix, contPrefix, rest, quoteDepth } = splitContainerPrefix(line);
    if (!rest.startsWith("$$") || rest[2] === "$") {
      out.push(line);
      i++;
      continue;
    }

    const afterOpen = rest.slice(2);
    const isBareOpen = afterOpen.trim() === "";
    if (!isBareOpen) {
      const sameLineClose = findUnescapedDoubleDollar(afterOpen);
      if (sameLineClose >= 0) {
        const inner = afterOpen.slice(0, sameLineClose).trim();
        const trailing = afterOpen.slice(sameLineClose + 2).trim();
        if (inner && !trailing) out.push(`${openPrefix}$$`, `${contPrefix}${inner}`, `${contPrefix}$$`);
        else out.push(line);
        i++;
        continue;
      }
    }

    let match: { line: number; prefix: string; rest: string; pos: number } | null = null;
    for (let j = i + 1; j < lines.length; j++) {
      const split = splitQuotePrefix(lines[j], quoteDepth);
      if (split.matched < quoteDepth) break;
      const trimmedJ = split.rest.trim();
      if (!isBareOpen && (trimmedJ === "" || NON_MATH_BLOCK_LINE_RE.test(trimmedJ))) break;

      const pos = findUnescapedDoubleDollar(split.rest);
      if (pos < 0) continue;
      if (findUnescapedDoubleDollar(split.rest, pos + 2) >= 0) break;

      const beforeClose = split.rest.slice(0, pos);
      const afterClose = split.rest.slice(pos + 2);
      if (beforeClose.trim() === "" && /^[\\A-Za-z0-9{([]/.test(afterClose)) break;
      match = { line: j, prefix: split.prefix, rest: split.rest, pos };
      break;
    }

    if (!match) {
      out.push(line);
      i++;
      continue;
    }

    out.push(`${openPrefix}$$`);
    if (!isBareOpen) out.push(`${contPrefix}${afterOpen.trimStart()}`);
    for (let k = i + 1; k < match.line; k++) out.push(lines[k]);

    const beforeClose = match.rest.slice(0, match.pos);
    const afterClose = match.rest.slice(match.pos + 2);
    if (beforeClose.trim() !== "") out.push(`${match.prefix}${beforeClose.trimEnd()}`);
    out.push(`${contPrefix}$$`);
    if (afterClose.trim() !== "") out.push(`${contPrefix}${afterClose.trimStart()}`);
    i = match.line + 1;
  }

  return out.join("\n");
}

/**
 * Escapes standalone/non-math single `$` characters (e.g. `$10 ... $20`, `$HOME and $PATH`)
 * into `\$` before `remark-math` parses them, while preserving real inline math (`$x+1$`,
 * `$O(n \log n)$`, `$\text{总价}=10$`) and all `$$...$$` display math blocks.
 */
function guardNonMathInlineDollars(text: string): { text: string; hasMath: boolean } {
  if (!text.includes("$")) return { text, hasMath: false };

  const lines = text.split("\n");
  let inDisplayDollar = false;
  let hasMath = false;
  let unpairedDoubleDollars = 0;

  const outLines = lines.map((line) => {
    // Track multi-line `$$` blocks (with optional blockquote/list prefixes).
    if (splitContainerPrefix(line).rest.trim() === "$$") {
      inDisplayDollar = !inDisplayDollar;
      hasMath = true;
      return line;
    }
    if (inDisplayDollar || !line.includes("$")) return line;

    // Collect single `$` indices outside inline `$$...$$` spans.
    const singleDollars: number[] = [];
    let i = 0;
    while (i < line.length) {
      if (line[i] === "$" && !isEscapedAt(line, i)) {
        if (line[i + 1] === "$") {
          const close = findUnescapedDoubleDollar(line, i + 2);
          if (close >= 0) {
            hasMath = true;
            i = close + 2;
            continue;
          }
          unpairedDoubleDollars += 1;
          if (unpairedDoubleDollars >= 2) hasMath = true;
          i += 2;
          continue;
        }
        singleDollars.push(i);
      }
      i++;
    }

    if (singleDollars.length === 0) return line;

    const escapeIndices = new Set<number>();
    let idx = 0;
    while (idx < singleDollars.length) {
      const openPos = singleDollars[idx];
      const prevChar = openPos > 0 ? line[openPos - 1] : "";
      const nextChar = openPos + 1 < line.length ? line[openPos + 1] : "";

      const openAllowed =
        nextChar !== "" &&
        !/\s/.test(nextChar) &&
        !/[A-Za-z0-9]/.test(prevChar);

      let matched = false;
      // Symmetric delimiter boundary rule (no content-guessing heuristics):
      // pair adjacent single `$` when neither inner side is whitespace and neither
      // outer side is an ASCII word char (blocks `$10 ... $20`, `$HOME:$PATH`, `$foo、$bar`,
      // and `**$10** ... **$x+1$**` while keeping `$x^2、x^3、x^n$`, `$n$-th`, and `设$x=1$`).
      if (openAllowed && idx + 1 < singleDollars.length) {
        const closePos = singleDollars[idx + 1];
        const prevClose = closePos > 0 ? line[closePos - 1] : "";
        const afterClose = closePos + 1 < line.length ? line[closePos + 1] : "";
        if (closePos > openPos + 1 && !/\s/.test(prevClose) && !/[A-Za-z0-9]/.test(afterClose)) {
          matched = true;
        }
      }

      if (matched) {
        hasMath = true;
        idx += 2;
      } else {
        escapeIndices.add(openPos);
        idx++;
      }
    }

    if (escapeIndices.size === 0) return line;

    let rebuilt = "";
    for (let p = 0; p < line.length; p++) {
      if (escapeIndices.has(p)) rebuilt += "\\";
      rebuilt += line[p];
    }
    return rebuilt;
  });

  return { text: outLines.join("\n"), hasMath };
}

const RAW_HTML_TAG_RE = /<(?:[a-zA-Z][a-zA-Z0-9-]*(?:[\s/>]|$)|\/[a-zA-Z][a-zA-Z0-9-]*\s*>|!--)/;

function convertMathInText(text: string): { text: string; hasMath: boolean; hasHtml: boolean } {
  const { masked, restore } = maskInlineCodeSpans(text);
  const hasHtml = masked.includes("<") && RAW_HTML_TAG_RE.test(masked);
  // Block math \[ ... \] -> $$ block, preserving blockquote/list container prefixes.
  let res = masked.replace(
    /\\\[([\s\S]+?)\\\]/g,
    (_m, inner: string, offset: number, full: string) => {
      const lineStart = full.lastIndexOf("\n", offset - 1) + 1;
      const beforeOnLine = full.slice(lineStart, offset);
      const { contPrefix: prefix, rest, quoteDepth } = splitContainerPrefix(beforeOnLine);
      const hasTextBefore = rest.trim().length > 0;
      const innerLines = inner
        .trim()
        .split("\n")
        .map((l) => (quoteDepth > 0 ? splitQuotePrefix(l, quoteDepth).rest : l));
      const lead = hasTextBefore ? `\n${prefix}` : "";
      const body = innerLines.map((l) => `${prefix}${l}`).join("\n");
      const afterPos = offset + _m.length;
      const nextChar = full[afterPos];
      const trail = nextChar === "\n" || nextChar === undefined ? "" : `\n${prefix}`;
      return `${lead}$$\n${body}\n${prefix}$$${trail}`;
    },
  );
  // Inline math \( ... \) -> $...$
  res = res.replace(/\\\((.+?)\\\)/g, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return _m;
    return `$${trimmed}$`;
  });
  // Normalize `$$...$$` display blocks before guarding standalone inline `$`.
  res = normalizeDisplayDollarBlocks(res);
  // Guard non-math inline `$` (currencies like `$10 ... $20`, env vars like `$HOME ... $PATH`).
  const guarded = guardNonMathInlineDollars(res);
  return { text: restore(guarded.text), hasMath: guarded.hasMath, hasHtml };
}

/**
 * Returns true only for the trailing unclosed fenced block at the end of a streaming
 * markdown segment, keeping earlier closed diagrams/code blocks stable while later
 * fences stream in.
 */
export function isTrailingUnclosedFence(
  endOffset: number | undefined,
  trimmedSegmentLength: number,
  segmentUnclosedFence: boolean,
): boolean {
  if (!segmentUnclosedFence) return false;
  return endOffset === undefined || endOffset >= trimmedSegmentLength;
}

export { parseCodePathRef, type CodePathRef } from "../../lib/codePathRef.ts";
