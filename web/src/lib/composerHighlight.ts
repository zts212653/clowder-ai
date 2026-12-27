import { isAutolinkUrlBoundary, trimAutolinkTrailingPunctuation } from "./autolinkBoundary.ts";
import { findCatEmoteMatches, type CatEmote } from "./catEmotes.ts";
import { isInsideCodeSpan } from "./composerCompletion.ts";
import { parseCodePathRef, type CodePathRef } from "./codePathRef.ts";
import { isAgentReady, type Agent, type CatCafePreset, type Work } from "./api.ts";
import { tr } from "./i18n.ts";
import {
  formatLoopChipFallbackLabel,
  parseLoopDeepLink,
  RE_BARE_LOOP_LINK,
  RE_MD_LOOP_LINK,
  type LoopLinkRef,
} from "./loopLink.ts";
import {
  formatMessageChipFallbackLabel,
  formatTopicChipFallbackLabel,
  parseTopicDeepLink,
  RE_BARE_TOPIC_LINK,
  RE_MD_TOPIC_LINK,
  type TopicLinkRef,
} from "./topicLink.ts";
import { parseWorkTokenRef, type WorkTokenRef } from "./works.ts";

export interface MentionAliasEntry {
  aliasLower: string;
  codePointLen: number;
  agent: Agent;
}

export type HighlightKind =
  | "plain"
  | "mention"
  | "friend"
  | "group"
  | "mode"
  | "file"
  | "work"
  | "topic"
  | "loop"
  | "emote";

export interface FriendChipTarget {
  id: string;
  friendDeviceId: string;
  friendName: string;
  catName: string;
  handle: string;
  displayLabel: string;
  color: string;
  avatar: string;
  adapter: string;
}

export interface HighlightSegment {
  text: string;
  kind: HighlightKind;
  start: number;
  end: number;
  isChip: boolean;
  agent?: Agent;
  friendTarget?: FriendChipTarget;
  color?: string;
  fileRef?: CodePathRef;
  fileLabel?: string;
  workRef?: WorkTokenRef;
  work?: Work;
  workLabel?: string;
  topicRef?: TopicLinkRef;
  topicLabel?: string;
  loopRef?: LoopLinkRef;
  loopLabel?: string;
  emote?: CatEmote;
}

export interface InlineTokenMatch {
  start: number;
  end: number;
  kind: "mention" | "friend" | "group" | "mode" | "topic" | "loop";
  agent?: Agent;
  friendTarget?: FriendChipTarget;
  topicRef?: TopicLinkRef;
  loopRef?: LoopLinkRef;
  emote?: CatEmote;
}

export const GROUP_MENTION_TOKENS = [
  "本话题",
  "thread",
  "topic",
  "全体",
  "本帖",
  "all",
] as const;

export const ALL_GROUP_MENTION_TOKENS: ReadonlySet<string> = new Set(["all", "全体"]);

export const MODE_TAG_TOKENS = ["critique", "execute", "ideate"] as const;

export const GROUP_DISPLAY_LABELS: Record<string, string> = {
  get all() { return tr("全体成员", "All members"); },
  get 全体() { return tr("全体成员", "All members"); },
  get topic() { return tr("本话题", "This topic"); },
  get thread() { return tr("本话题", "This topic"); },
  get 本帖() { return tr("本话题", "This topic"); },
  get 本话题() { return tr("本话题", "This topic"); },
};

export const MODE_DISPLAY_LABELS: Record<string, string> = {
  get ideate() { return tr("并行发散", "Ideate"); },
  get execute() { return tr("串行执行", "Execute"); },
  get critique() { return tr("尖锐审校", "Critique"); },
};

const RE_FENCED_CODE = /```[\s\S]*?```/g;
const RE_INLINE_CODE = /`[^`]+`/g;
const RE_URL = /https?:\/\/\S+/gi;
const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function stripNonMentionSegments(text: string): string {
  return text.replace(RE_FENCED_CODE, " ").replace(RE_INLINE_CODE, " ").replace(RE_URL, " ").replace(RE_EMAIL, " ");
}

// Display follows bare Markdown URL boundaries. Routing masks the entire non-space run.
export function composerUrlRanges(text: string) {
  const ranges: { start: number; end: number }[] = [];
  const protocol = /https?:\/\//gi;
  let match: RegExpExecArray | null;
  while ((match = protocol.exec(text))) {
    if (isInsideCodeSpan(text, match.index)) continue;
    let end = protocol.lastIndex;
    while (end < text.length && !isAutolinkUrlBoundary(text.charCodeAt(end))) end++;
    const [url] = trimAutolinkTrailingPunctuation(text.slice(match.index, end));
    if (url.length > match[0].length) ranges.push({ start: match.index, end: match.index + url.length });
    protocol.lastIndex = end;
  }
  return ranges;
}

const BOUNDARY_BEFORE_BLOCK_RE = /[\p{L}\p{N}_.]/u;
const BOUNDARY_AFTER_BLOCK_RE = /[\p{L}\p{N}_-]/u;

function codePointAtBefore(text: string, idx: number): string {
  const code = text.charCodeAt(idx - 1);
  if (idx >= 2 && code >= 0xdc00 && code <= 0xdfff) {
    const hi = text.charCodeAt(idx - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return text.slice(idx - 2, idx);
    }
  }
  return text[idx - 1];
}

function codePointAtIndex(text: string, idx: number): string {
  const cp = text.codePointAt(idx);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

export function isMentionBoundaryBefore(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  return !BOUNDARY_BEFORE_BLOCK_RE.test(codePointAtBefore(text, idx));
}

export function isMentionBoundaryAfter(text: string, idx: number): boolean {
  if (idx >= text.length) return true;
  return !BOUNDARY_AFTER_BLOCK_RE.test(codePointAtIndex(text, idx));
}

/**
 * Builds an alias lookup table matching internal/engine/mention.go buildAliasTable:
 * explicit name/displayName/aliases take precedence over implicit preset aliases,
 * and longer aliases match before shorter ones.
 */
export function buildMentionAliasTable(
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
  options: { includeUnavailable?: boolean } = {},
): MentionAliasEntry[] {
  const { includeUnavailable = false } = options;
  const scoped = includeUnavailable ? agents : agents.filter((a) => isAgentReady(a));
  const list: (MentionAliasEntry & { priority: number })[] = [];
  const seen = new Set<string>();
  const tier3Claimed = new Set<string>();
  const tier2Claimed = new Set<string>();

  const addEntry = (raw: string, agent: Agent, priority: number) => {
    const clean = raw.trim().replace(/^@+/, "");
    if (!clean) return;
    const low = clean.toLowerCase();
    const key = `${low}\0${agent.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({
      aliasLower: low,
      codePointLen: Array.from(low).length,
      agent,
      priority,
    });
  };

  // Tier 3 (highest): user-customized Name/DisplayName and explicit Aliases.
  for (const a of scoped) {
    const explicitCandidates = [
      ...(a.customName ? [a.name, a.displayName] : []),
      ...(a.aliases ?? []),
    ];
    for (const raw of explicitCandidates) {
      const clean = raw.trim().replace(/^@+/, "");
      if (!clean) continue;
      tier3Claimed.add(clean.toLowerCase());
      addEntry(clean, a, 3);
    }
  }

  // Tier 2: active default Name/DisplayName for non-customized agents (yields to Tier 3).
  for (const a of scoped) {
    if (a.customName) continue;
    for (const raw of [a.name, a.displayName]) {
      const clean = raw.trim().replace(/^@+/, "");
      if (!clean) continue;
      const low = clean.toLowerCase();
      if (tier3Claimed.has(low)) continue;
      tier2Claimed.add(low);
      addEntry(clean, a, 2);
    }
  }

  // Tier 1: cross-style / cross-locale implicit preset aliases (yields to Tier 3 and Tier 2).
  if (presets.length > 0) {
    const presetMap = new Map(presets.map((p) => [p.adapter.trim().toLowerCase(), p]));
    for (const a of scoped) {
      if (a.customName) continue;
      const preset = presetMap.get(a.adapter.trim().toLowerCase());
      if (!preset) continue;
      for (const raw of [
        preset.nickname,
        preset.nicknameZh ?? "",
        preset.nicknameEn ?? "",
        preset.minimalName,
        preset.adapter,
      ]) {
        const clean = raw.trim().replace(/^@+/, "");
        if (!clean) continue;
        const low = clean.toLowerCase();
        if (tier3Claimed.has(low) || tier2Claimed.has(low)) continue;
        addEntry(clean, a, 1);
      }
    }
  }

  list.sort((a, b) => {
    if (b.codePointLen !== a.codePointLen) {
      return b.codePointLen - a.codePointLen;
    }
    if (b.priority !== a.priority) {
      return b.priority - a.priority;
    }
    return a.aliasLower.localeCompare(b.aliasLower);
  });

  return list.map(({ aliasLower, codePointLen, agent }) => ({
    aliasLower,
    codePointLen,
    agent,
  }));
}

function maskRange(chars: string[], start: number, end: number): void {
  for (let i = start; i < end; i++) {
    chars[i] = " ";
  }
}

function scanMaskedTokens(
  maskedLower: string,
  aliasTable: readonly MentionAliasEntry[],
  friendTargets: readonly FriendChipTarget[] = [],
): InlineTokenMatch[] {
  const matches: InlineTokenMatch[] = [];
  const friendEntries =
    friendTargets.length > 0
      ? [...friendTargets]
          .map((t) => ({
            target: t,
            lower: t.handle.toLowerCase(),
            codePointLen: Array.from(t.handle).length,
          }))
          .filter((e) => e.lower.length > 0)
          .sort((a, b) => b.codePointLen - a.codePointLen || a.lower.localeCompare(b.lower))
      : [];

  for (let i = 0; i < maskedLower.length; i++) {
    const ch = maskedLower[i];
    if (ch !== "@" && ch !== "#") continue;
    if (!isMentionBoundaryBefore(maskedLower, i)) continue;

    const rest = maskedLower.slice(i + 1);

    if (ch === "@") {
      let matched = false;
      for (const grp of GROUP_MENTION_TOKENS) {
        if (rest.startsWith(grp) && isMentionBoundaryAfter(rest, grp.length)) {
          const end = i + 1 + grp.length;
          matches.push({ start: i, end, kind: "group" });
          i = end - 1;
          matched = true;
          break;
        }
      }
      if (matched) continue;

      let bestFriend: { len: number; target: FriendChipTarget } | null = null;
      for (const fe of friendEntries) {
        if (rest.startsWith(fe.lower) && isMentionBoundaryAfter(rest, fe.lower.length)) {
          bestFriend = { len: fe.lower.length, target: fe.target };
          break;
        }
      }

      let bestLocal: { len: number; agent: Agent } | null = null;
      for (const entry of aliasTable) {
        if (
          rest.startsWith(entry.aliasLower) &&
          isMentionBoundaryAfter(rest, entry.aliasLower.length)
        ) {
          bestLocal = { len: entry.aliasLower.length, agent: entry.agent };
          break;
        }
      }

      if (bestFriend && (!bestLocal || bestFriend.len >= bestLocal.len)) {
        const end = i + 1 + bestFriend.len;
        matches.push({ start: i, end, kind: "friend", friendTarget: bestFriend.target });
        i = end - 1;
      } else if (bestLocal) {
        const end = i + 1 + bestLocal.len;
        matches.push({ start: i, end, kind: "mention", agent: bestLocal.agent });
        i = end - 1;
      }
      continue;
    }

    // ch === '#'
    for (const tag of MODE_TAG_TOKENS) {
      if (rest.startsWith(tag) && isMentionBoundaryAfter(rest, tag.length)) {
        const end = i + 1 + tag.length;
        matches.push({ start: i, end, kind: "mode" });
        i = end - 1;
        break;
      }
    }
  }

  return matches;
}

export function formatFileChipLabel(ref: CodePathRef): string {
  const base = ref.path.split(/[/\\]/).filter(Boolean).pop() ?? ref.path;
  if (ref.isDir) {
    return `${base}/`;
  }
  if (ref.startLine !== undefined && ref.endLine !== undefined) {
    return `${base}:${ref.startLine}-${ref.endLine}`;
  }
  if (ref.startLine !== undefined) {
    return `${base}:${ref.startLine}`;
  }
  return base;
}

export interface LocalPathInsertInput {
  path: string;
  isDir?: boolean;
}

/**
 * Formats one or more inline reference tokens (e.g. `` `path/file.ts` ``, `` `work:slug@v1` ``)
 * with clean boundary spacing around the insertion point so each token folds into an atomic
 * chip immediately and the caret lands ready for typing.
 */
export function formatInlineTokensInsertText(
  rawTokens: readonly string[],
  beforeText: string,
  afterText: string,
): string {
  const tokens = rawTokens.map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return "";
  const needsLeadSpace = beforeText.length > 0 && !/[\s(（[【]$/.test(beforeText);
  const needsTrailSpace = afterText.length === 0 || !/^[\s)）\]】.,，。;；:：!?！？]/.test(afterText);
  return `${needsLeadSpace ? " " : ""}${tokens.join(" ")}${needsTrailSpace ? " " : ""}`;
}

/**
 * Appends inline reference tokens to the end of a draft string using the exact same
 * spacing contract as caret-aware insertion.
 */
export function appendInlineTokensToDraftText(
  currentText: string,
  rawTokens: readonly string[],
): string {
  const inserted = formatInlineTokensInsertText(rawTokens, currentText, "");
  return inserted ? `${currentText}${inserted}` : currentText;
}

/**
 * Formats one or more local file/directory paths into backtick-wrapped inline reference
 * tokens with clean boundary spacing around the insertion point so each token folds into
 * an atomic file chip immediately.
 */
export function formatLocalPathInsertText(
  items: readonly (string | LocalPathInsertInput)[],
  beforeText: string,
  afterText: string,
): string {
  const tokens: string[] = [];
  for (const rawItem of items) {
    const rawPath = (typeof rawItem === "string" ? rawItem : rawItem.path).trim();
    if (!rawPath) continue;
    const isDir = typeof rawItem === "string" ? false : Boolean(rawItem.isDir);
    let formatted = rawPath;
    if (isDir && !formatted.endsWith("/") && !formatted.endsWith("\\")) {
      const sep = formatted.includes("\\") && !formatted.includes("/") ? "\\" : "/";
      formatted += sep;
    }
    tokens.push(formatted.includes("`") ? formatted : `\`${formatted}\``);
  }
  return formatInlineTokensInsertText(tokens, beforeText, afterText);
}

interface HighlightSpan {
  start: number;
  end: number;
  kind: Exclude<HighlightKind, "plain">;
  agent?: Agent;
  friendTarget?: FriendChipTarget;
  fileRef?: CodePathRef;
  workRef?: WorkTokenRef;
  work?: Work;
  topicRef?: TopicLinkRef;
  loopRef?: LoopLinkRef;
  emote?: CatEmote;
}

function maskHighlightPattern(
  utf16Chars: string[],
  re: RegExp,
  onMatch?: (start: number, end: number, raw: string) => void,
): void {
  re.lastIndex = 0;
  const snapshot = utf16Chars.join("");
  let m: RegExpExecArray | null;
  while ((m = re.exec(snapshot)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    onMatch?.(start, end, m[0]);
    maskRange(utf16Chars, start, end);
  }
}

function collectDeepLinkSpans(
  text: string,
  utf16Chars: string[],
  spans: HighlightSpan[],
): void {
  const lower = text.toLowerCase();
  if (lower.includes("clowder://topic/")) {
    maskHighlightPattern(utf16Chars, RE_MD_TOPIC_LINK, (start, end, raw) => {
      const topicRef = parseTopicDeepLink(raw);
      if (topicRef) spans.push({ start, end, kind: "topic", topicRef });
    });
    maskHighlightPattern(utf16Chars, RE_BARE_TOPIC_LINK, (start, _end, raw) => {
      const cleanedRaw = raw.replace(/\.+$/, "");
      const topicRef = parseTopicDeepLink(cleanedRaw);
      if (topicRef) spans.push({ start, end: start + cleanedRaw.length, kind: "topic", topicRef });
    });
  }
  if (lower.includes("clowder://loop/")) {
    maskHighlightPattern(utf16Chars, RE_MD_LOOP_LINK, (start, end, raw) => {
      const loopRef = parseLoopDeepLink(raw);
      if (loopRef) spans.push({ start, end, kind: "loop", loopRef });
    });
    maskHighlightPattern(utf16Chars, RE_BARE_LOOP_LINK, (start, _end, raw) => {
      const cleanedRaw = raw.replace(/\.+$/, "");
      const loopRef = parseLoopDeepLink(cleanedRaw);
      if (loopRef) spans.push({ start, end: start + cleanedRaw.length, kind: "loop", loopRef });
    });
  }
}

function buildHighlightSegments(
  text: string,
  activeSpans: HighlightSpan[],
  topicTitles?: ReadonlyMap<string, string>,
  loopTitles?: ReadonlyMap<string, string>,
): HighlightSegment[] {
  const out: HighlightSegment[] = [];
  let cursor = 0;
  for (const sp of activeSpans) {
    if (sp.start < cursor) continue;
    if (sp.start > cursor) {
      out.push({ text: text.slice(cursor, sp.start), kind: "plain", start: cursor, end: sp.start, isChip: false });
    }
    const resolvedTopicTitle = sp.topicRef
      ? sp.topicRef.messageId
        ? sp.topicRef.label?.trim() ||
          formatMessageChipFallbackLabel(topicTitles?.get(sp.topicRef.topicId))
        : topicTitles?.get(sp.topicRef.topicId)?.trim() ||
          sp.topicRef.label?.trim() ||
          formatTopicChipFallbackLabel(sp.topicRef.topicId)
      : undefined;
    const resolvedLoopTitle = sp.loopRef
      ? loopTitles?.get(sp.loopRef.loopId)?.trim() ||
        sp.loopRef.label?.trim() ||
        formatLoopChipFallbackLabel(sp.loopRef.loopId)
      : undefined;
    out.push({
      text: text.slice(sp.start, sp.end),
      kind: sp.kind,
      start: sp.start,
      end: sp.end,
      isChip: true,
      agent: sp.agent,
      friendTarget: sp.friendTarget,
      color: sp.agent?.color ?? sp.friendTarget?.color,
      fileRef: sp.fileRef,
      fileLabel: sp.fileRef ? formatFileChipLabel(sp.fileRef) : undefined,
      workRef: sp.workRef,
      work: sp.work,
      workLabel: sp.workRef ? sp.work?.title?.trim() || sp.workRef.slug : undefined,
      topicRef: sp.topicRef,
      topicLabel: resolvedTopicTitle,
      loopRef: sp.loopRef,
      loopLabel: resolvedLoopTitle,
      emote: sp.emote,
    });
    cursor = sp.end;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), kind: "plain", start: cursor, end: text.length, isChip: false });
  }
  return out;
}

/**
 * Splits composer draft text into character-exact segments.
 * When `activeCaret` is provided and falls within `[start, end]` of a token,
 * that token stays plain text so the user can continue editing (e.g. `@砚砚` -> `@砚砚2`)
 * before it folds into an atomic pill once the caret moves away or a delimiter is typed.
 */
export function tokenizeComposerHighlights(
  text: string,
  agents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
  activeCaret?: number,
  works: readonly Work[] = [],
  topicTitles?: ReadonlyMap<string, string>,
  loopTitles?: ReadonlyMap<string, string>,
  friendTargets: readonly FriendChipTarget[] = [],
): HighlightSegment[] {
  if (!text) return [];

  const aliasTable = buildMentionAliasTable(agents, presets, { includeUnavailable: false });
  const workBySlug = new Map<string, Work>();
  for (const w of works) {
    if (w.slug) workBySlug.set(w.slug, w);
  }
  // Use UTF-16 code-unit array so regex match.index and slice() indices match verbatim.
  const utf16Chars = text.split("");
  const spans: HighlightSpan[] = [];

  maskHighlightPattern(utf16Chars, RE_FENCED_CODE);
  maskHighlightPattern(utf16Chars, RE_INLINE_CODE, (start, end, raw) => {
    const inner = raw.slice(1, -1);
    const workRef = parseWorkTokenRef(inner);
    if (workRef) {
      spans.push({ start, end, kind: "work", workRef, work: workBySlug.get(workRef.slug) });
      return;
    }
    const ref = parseCodePathRef(inner);
    if (ref) spans.push({ start, end, kind: "file", fileRef: ref });
  });
  collectDeepLinkSpans(text, utf16Chars, spans);
  maskHighlightPattern(utf16Chars, RE_URL);
  maskHighlightPattern(utf16Chars, RE_EMAIL);

  const maskedLower = utf16Chars.join("").toLowerCase();
  for (const tok of scanMaskedTokens(maskedLower, aliasTable, friendTargets)) {
    spans.push({
      start: tok.start,
      end: tok.end,
      kind: tok.kind,
      agent: tok.agent,
      friendTarget: tok.friendTarget,
    });
    maskRange(utf16Chars, tok.start, tok.end);
  }
  for (const em of findCatEmoteMatches(utf16Chars.join(""))) {
    spans.push({
      start: em.start,
      end: em.end,
      kind: "emote",
      emote: em.emote,
    });
  }

  const activeSpans = spans.filter((sp) => {
    if (activeCaret === undefined) return true;
    if (sp.kind === "topic" || sp.kind === "loop" || sp.kind === "emote") {
      // Deep links and completed [emote] shortcodes fold immediately even when the caret sits at the boundary.
      return activeCaret <= sp.start || activeCaret >= sp.end;
    }
    return activeCaret < sp.start || activeCaret > sp.end;
  });

  if (activeSpans.length === 0) {
    return [{ text, kind: "plain", start: 0, end: text.length, isChip: false }];
  }

  activeSpans.sort((a, b) => a.start - b.start);
  return buildHighlightSegments(text, activeSpans, topicTitles, loopTitles);
}

/**
 * Finds `@member`, `@all`/`@全体`, `#mode`, bare `clowder://topic/<id>`, and bare
 * `clowder://loop/<id>` tokens in rendered markdown text nodes while ignoring external URLs
 * and email addresses.
 */
export function findInlineTokensInText(
  text: string,
  aliasTable: readonly MentionAliasEntry[],
  options: { maskCode?: boolean; friendTargets?: readonly FriendChipTarget[] } = {},
): InlineTokenMatch[] {
  const lower = text.toLowerCase();
  const hasTopicLink = lower.includes("clowder://topic/");
  const hasLoopLink = lower.includes("clowder://loop/");
  if (!text || (!text.includes("@") && !text.includes("#") && !hasTopicLink && !hasLoopLink)) {
    return [];
  }
  const utf16Chars = text.split("");
  const extraMatches: InlineTokenMatch[] = [];

  if (options.maskCode) {
    for (const re of [RE_FENCED_CODE, RE_INLINE_CODE]) {
      re.lastIndex = 0;
      const snapshot = utf16Chars.join("");
      let m: RegExpExecArray | null;
      while ((m = re.exec(snapshot)) !== null) {
        maskRange(utf16Chars, m.index, m.index + m[0].length);
      }
    }
  }

  if (hasTopicLink) {
    RE_BARE_TOPIC_LINK.lastIndex = 0;
    const snapshot = utf16Chars.join("");
    let m: RegExpExecArray | null;
    while ((m = RE_BARE_TOPIC_LINK.exec(snapshot)) !== null) {
      const cleanedRaw = m[0].replace(/\.+$/, "");
      const topicRef = parseTopicDeepLink(cleanedRaw);
      if (topicRef) {
        const start = m.index;
        const end = start + cleanedRaw.length;
        extraMatches.push({ start, end, kind: "topic", topicRef });
        maskRange(utf16Chars, start, end);
      }
    }
  }

  if (hasLoopLink) {
    RE_BARE_LOOP_LINK.lastIndex = 0;
    const snapshot = utf16Chars.join("");
    let m: RegExpExecArray | null;
    while ((m = RE_BARE_LOOP_LINK.exec(snapshot)) !== null) {
      const cleanedRaw = m[0].replace(/\.+$/, "");
      const loopRef = parseLoopDeepLink(cleanedRaw);
      if (loopRef) {
        const start = m.index;
        const end = start + cleanedRaw.length;
        extraMatches.push({ start, end, kind: "loop", loopRef });
        maskRange(utf16Chars, start, end);
      }
    }
  }

  for (const re of [RE_URL, RE_EMAIL]) {
    re.lastIndex = 0;
    const snapshot = utf16Chars.join("");
    let m: RegExpExecArray | null;
    while ((m = re.exec(snapshot)) !== null) {
      maskRange(utf16Chars, m.index, m.index + m[0].length);
    }
  }

  const tokenMatches = scanMaskedTokens(
    utf16Chars.join("").toLowerCase(),
    aliasTable,
    options.friendTargets,
  );
  if (extraMatches.length === 0) return tokenMatches;
  return [...extraMatches, ...tokenMatches].sort((a, b) => a.start - b.start);
}
