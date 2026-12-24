export type CompletionKind = "mention" | "hash";

export interface CompletionTrigger {
  kind: CompletionKind;
  /** Index of the trigger character ('@' or '#') in the draft text. */
  start: number;
  /** Caret position at detection time. */
  end: number;
  /** Query text between trigger character and caret (raw case). */
  query: string;
  /** Contiguous ASCII token characters immediately following the caret, if any. */
  tail: string;
  /** Whether inserting the completed token needs a leading space for backend parsing. */
  needsLeadingSpace: boolean;
}

const ASCII_MENTION_BLOCK_PREV = /[A-Za-z0-9_.@]/;
const ASCII_HASH_BLOCK_PREV = /[A-Za-z0-9_./:#]/;
const BACKEND_WORD_CHAR = /[\p{L}\p{N}_.]/u;
const MENTION_TAIL_RE = /^[A-Za-z0-9_.-]+/;
const HASH_TAIL_RE = /^[A-Za-z0-9_./-]+/;

/**
 * Returns true if the given offset falls inside an unclosed inline code span
 * or fenced code block in `text.slice(0, offset)`.
 */
export function isInsideCodeSpan(text: string, offset: number): boolean {
  let i = 0;
  let inFence = false;
  let fenceLen = 0;
  let inlineLen = 0;

  while (i < offset) {
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    let run = 0;
    while (i + run < offset && text[i + run] === "`") {
      run += 1;
    }
    if (inFence) {
      if (run >= fenceLen) {
        inFence = false;
        fenceLen = 0;
      }
    } else if (inlineLen > 0) {
      if (run === inlineLen) {
        inlineLen = 0;
      }
    } else if (run >= 3) {
      inFence = true;
      fenceLen = run;
    } else {
      inlineLen = run;
    }
    i += run;
  }

  return inFence || inlineLen > 0;
}

function isValidTriggerBoundary(kind: CompletionKind, prevChar: string): {
  valid: boolean;
  needsLeadingSpace: boolean;
} {
  if (!prevChar) {
    return { valid: true, needsLeadingSpace: false };
  }
  const blockRe = kind === "mention" ? ASCII_MENTION_BLOCK_PREV : ASCII_HASH_BLOCK_PREV;
  if (blockRe.test(prevChar)) {
    return { valid: false, needsLeadingSpace: false };
  }
  // Allow triggering directly after CJK/non-ASCII words (e.g. "请问@cla"),
  // and insert a leading space on commit so backend mention/tag parsers match it.
  const needsLeadingSpace = BACKEND_WORD_CHAR.test(prevChar);
  return { valid: true, needsLeadingSpace };
}

/**
 * Detects an active `@` mention or `#` file/tag completion trigger at the current caret.
 * Returns null when a non-empty text range is selected or the caret is inside code.
 */
export function detectCompletionTrigger(
  text: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
): CompletionTrigger | null {
  if (selectionStart !== selectionEnd) return null;
  const caret = Math.max(0, Math.min(selectionStart, text.length));

  // Scan backwards from caret until whitespace or start of string.
  let idx = caret - 1;
  while (idx >= 0) {
    const ch = text[idx];
    if (/\s/.test(ch)) return null;

    if (ch === "@" || ch === "#") {
      const kind: CompletionKind = ch === "@" ? "mention" : "hash";
      const prevChar = idx > 0 ? text[idx - 1] : "";
      const boundary = isValidTriggerBoundary(kind, prevChar);
      if (!boundary.valid) {
        return null;
      }
      if (/https?:\/\/\S*$/i.test(text.slice(0, idx)) || isInsideCodeSpan(text, idx)) {
        return null;
      }
      const query = text.slice(idx + 1, caret);
      // Do not cross another trigger symbol inside the query itself.
      if (query.includes("@") || query.includes("#")) {
        return null;
      }
      const after = text.slice(caret);
      const tailRe = kind === "mention" ? MENTION_TAIL_RE : HASH_TAIL_RE;
      const tail = after.match(tailRe)?.[0] ?? "";

      return {
        kind,
        start: idx,
        end: caret,
        query,
        tail,
        needsLeadingSpace: boundary.needsLeadingSpace,
      };
    }

    idx -= 1;
  }

  return null;
}

/**
 * Decides whether the contiguous ASCII tail right after the caret belongs to
 * the in-progress token being completed (e.g. `@c|la` or `@|cla` -> Claude),
 * rather than an unrelated following word (e.g. `@|fix bug` -> `@Claude fix bug`).
 */
function shouldConsumeTail(
  query: string,
  tail: string,
  candidateMatchStrings: readonly string[],
): boolean {
  if (!tail) return false;
  const full = `${query}${tail}`.toLowerCase();
  const normalized = candidateMatchStrings
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (query.length > 0) {
    return normalized.some((s) => s.includes(full));
  }
  return normalized.some((s) => s.startsWith(full));
}

/**
 * Replaces the detected trigger range with `replacement` (without trailing space),
 * avoids double spaces, preserves surrounding text, and returns the updated text + caret.
 */
export function applyCompletionReplacement(
  text: string,
  trigger: CompletionTrigger,
  replacement: string,
  candidateMatchStrings: readonly string[] = [],
): { text: string; caret: number } {
  const consumeTail = shouldConsumeTail(trigger.query, trigger.tail, candidateMatchStrings);
  const replaceEnd = consumeTail ? trigger.end + trigger.tail.length : trigger.end;

  const before = text.slice(0, trigger.start);
  const after = text.slice(replaceEnd);
  const leading = trigger.needsLeadingSpace ? " " : "";
  const hasTrailingSpace = after.startsWith(" ");
  const trailing = hasTrailingSpace ? "" : " ";

  const nextText = `${before}${leading}${replacement}${trailing}${after}`;
  const caret = before.length + leading.length + replacement.length + 1;
  return { text: nextText, caret };
}

export interface MentionCandidateInput {
  id: string;
  handle: string;
  label: string;
  aliases: string[];
}

/**
 * Filters and ranks mention candidates by exact match -> prefix match -> substring match,
 * preserving the original order within the same tier.
 */
export function filterAndRankMentions<T extends MentionCandidateInput>(
  items: readonly T[],
  rawQuery: string,
): T[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...items];

  const scored: Array<{ item: T; rank: number; index: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const keys = [item.handle, item.label, ...item.aliases]
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);

    let bestRank = Infinity;
    for (const k of keys) {
      if (k === q) {
        bestRank = 0;
        break;
      }
      if (k.startsWith(q)) {
        bestRank = Math.min(bestRank, 1);
      } else if (k.includes(q)) {
        bestRank = Math.min(bestRank, 2);
      }
    }
    if (bestRank < Infinity) {
      scored.push({ item, rank: bestRank, index: i });
    }
  }

  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return scored.map((s) => s.item);
}
