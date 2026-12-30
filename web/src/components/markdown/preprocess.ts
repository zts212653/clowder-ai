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
  if (!raw) return { segments: [], hasMath: false };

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

  const flushMarkdown = (unclosed = false) => {
    if (buf.length === 0) return;
    const joined = buf.join("\n");
    buf = [];
    bufChars = 0;
    if (!joined.trim()) return;
    const normalized = normalizeMathOutsideCode(joined);
    if (normalized.hasMath) hasMath = true;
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
      if (trimmed === "$$" || trimmed === "\\[") inMathBlock = !inMathBlock;
      else if (trimmed === "\\]") inMathBlock = false;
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
  return { segments, hasMath };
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
function normalizeMathOutsideCode(md: string): { text: string; hasMath: boolean } {
  const lines = md.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let hasMath = false;

  let nonCodeChunk: string[] = [];
  const flushChunk = () => {
    if (nonCodeChunk.length === 0) return;
    const converted = convertMathInText(nonCodeChunk.join("\n"));
    if (converted.hasMath) hasMath = true;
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
  return { text: out.join("\n"), hasMath };
}

const CJK_OR_FULLWIDTH_PUNCT_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const LATEX_TEXT_CMD_RE = /\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|mbox|operatorname)\s*\{[^{}]*\}/g;

function extractContainerContinuationPrefix(beforeOnLine: string): {
  prefix: string;
  hasTextBefore: boolean;
} {
  const bq = beforeOnLine.match(/^([ \t]*(?:>[ \t]*)+)(.*)$/);
  if (bq) {
    const rest = bq[2];
    const listInBq = rest.match(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)(.*)$/);
    if (listInBq) {
      return {
        prefix: `${bq[1]}${" ".repeat(listInBq[1].length)}`,
        hasTextBefore: listInBq[2].trim().length > 0,
      };
    }
    return { prefix: bq[1], hasTextBefore: rest.trim().length > 0 };
  }
  const list = beforeOnLine.match(/^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)(.*)$/);
  if (list) {
    return {
      prefix: " ".repeat(list[1].length),
      hasTextBefore: list[2].trim().length > 0,
    };
  }
  const indent = beforeOnLine.match(/^([ \t]*)(.*)$/);
  return {
    prefix: indent ? indent[1] : "",
    hasTextBefore: Boolean(indent && indent[2].trim().length > 0),
  };
}

function stripLeadingBlockquoteMarkers(line: string, quoteDepth: number): string {
  let out = line;
  for (let i = 0; i < quoteDepth; i++) {
    const m = out.match(/^[ \t]*>[ \t]?(.*)$/);
    if (!m) break;
    out = m[1];
  }
  return out;
}

function isEscapedAt(line: string, idx: number): boolean {
  let backslashes = 0;
  for (let k = idx - 1; k >= 0 && line[k] === "\\"; k--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

function isValidInlineMathContent(inner: string): boolean {
  if (!inner) return false;
  if (/^\s|\s$/.test(inner)) return false;
  const withoutLatexText = inner.replace(LATEX_TEXT_CMD_RE, "");
  if (CJK_OR_FULLWIDTH_PUNCT_RE.test(withoutLatexText)) return false;
  return true;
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
    const stripped = line
      .replace(/^[ \t]*(?:(?:>[ \t]*)|(?:(?:[-*+]|\d+[.)])[ \t]+))*/, "")
      .trim();
    if (stripped === "$$") {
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
          // Skip inline `$$...$$` span if closed on the same line.
          let close = -1;
          for (let j = i + 2; j < line.length - 1; j++) {
            if (line[j] === "$" && line[j + 1] === "$" && !isEscapedAt(line, j)) {
              close = j;
              break;
            }
          }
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

      let matchedCloseIdx = -1;
      if (openAllowed) {
        for (let k = idx + 1; k < singleDollars.length; k++) {
          const closePos = singleDollars[k];
          const afterClose = closePos + 1 < line.length ? line[closePos + 1] : "";
          // Pandoc/GitHub rule: closing `$` cannot be followed by a digit (blocks `$10 ... $20`)
          // or uppercase env var char (blocks `$HOME:$PATH`), while keeping `$n$th` and `$x$s`.
          if (/[0-9A-Z]/.test(afterClose)) continue;
          const inner = line.slice(openPos + 1, closePos);
          if (isValidInlineMathContent(inner)) {
            matchedCloseIdx = k;
            break;
          }
        }
      }

      if (matchedCloseIdx >= 0) {
        hasMath = true;
        idx = matchedCloseIdx + 1;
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

function convertMathInText(text: string): { text: string; hasMath: boolean } {
  // Split around inline code spans (`...`, ``...``) so backticks are never touched.
  const parts = text.split(/(`+[^`]*?`+)/g);
  let hasMath = false;
  const converted = parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // inline code span
      // Block math \[ ... \] -> $$ block, preserving blockquote/list container prefixes.
      let res = part.replace(
        /\\\[([\s\S]+?)\\\]/g,
        (_m, inner: string, offset: number, full: string) => {
          const lineStart = full.lastIndexOf("\n", offset - 1) + 1;
          const beforeOnLine = full.slice(lineStart, offset);
          const { prefix, hasTextBefore } = extractContainerContinuationPrefix(beforeOnLine);
          const quoteDepth = (prefix.match(/>/g) ?? []).length;
          const innerLines = inner
            .trim()
            .split("\n")
            .map((l) => (quoteDepth > 0 ? stripLeadingBlockquoteMarkers(l, quoteDepth) : l));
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
      // Guard non-math inline `$` (currencies like `$10 ... $20`, env vars like `$HOME ... $PATH`).
      const guarded = guardNonMathInlineDollars(res);
      if (guarded.hasMath) hasMath = true;
      return guarded.text;
    })
    .join("");
  return { text: converted, hasMath };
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
