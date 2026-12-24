import { tr } from "./i18n.ts";

export const TOPIC_LINK_PREFIX = "clowder://topic/";

const TOPIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BARE_TOPIC_LINK_EXACT_RE = /^clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/i;
const MD_TOPIC_LINK_EXACT_RE =
  /^\[((?:\\.|[^\]\\\r\n])*)\]\((clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}))\)$/i;

export const RE_MD_TOPIC_LINK =
  /\[((?:\\.|[^\]\\\r\n])+)\]\((clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}))\)/gi;
export const RE_BARE_TOPIC_LINK = /clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})/gi;

export interface TopicLinkRef {
  topicId: string;
  raw: string;
  label?: string;
}

export interface TopicLinkMatch extends TopicLinkRef {
  start: number;
  end: number;
}

function cleanTopicId(rawId: string): string {
  return rawId.trim().replace(/\.+$/, "");
}

export function buildTopicDeepLink(topicId: string): string {
  const clean = cleanTopicId(topicId);
  return `${TOPIC_LINK_PREFIX}${clean}`;
}

export function buildTopicMarkdownLink(topicId: string, title: string): string {
  const cleanTitle = (title || "").trim() || formatTopicChipFallbackLabel(topicId);
  const escapedTitle = cleanTitle.replace(/[[\]\\]/g, "\\$&");
  return `[${escapedTitle}](${buildTopicDeepLink(topicId)})`;
}

export function formatTopicChipFallbackLabel(topicId: string): string {
  const clean = cleanTopicId(topicId);
  return clean.length > 10
    ? tr(`话题 ${clean.slice(0, 8)}`, `Topic ${clean.slice(0, 8)}`)
    : tr(`话题 ${clean || "?"}`, `Topic ${clean || "?"}`);
}

/**
 * Parses either a bare `clowder://topic/<id>` URI or a Markdown `[title](clowder://topic/<id>)`
 * token into a structured TopicLinkRef.
 */
export function parseTopicDeepLink(raw: string | undefined): TopicLinkRef | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  const md = MD_TOPIC_LINK_EXACT_RE.exec(trimmed);
  if (md) {
    const topicId = cleanTopicId(md[3]);
    if (!TOPIC_ID_RE.test(topicId)) return null;
    const label = md[1].replace(/\\([[\]\\])/g, "$1").trim();
    return {
      topicId,
      raw: buildTopicDeepLink(topicId),
      label: label || undefined,
    };
  }

  const bare = BARE_TOPIC_LINK_EXACT_RE.exec(trimmed);
  if (bare) {
    const topicId = cleanTopicId(bare[1]);
    if (!TOPIC_ID_RE.test(topicId)) return null;
    return {
      topicId,
      raw: buildTopicDeepLink(topicId),
    };
  }
  return null;
}

/**
 * Finds bare `clowder://topic/<id>` links inside a plain text node (e.g. rendered Markdown text).
 */
export function findBareTopicLinksInText(text: string): TopicLinkMatch[] {
  if (!text || !text.toLowerCase().includes("clowder://topic/")) return [];
  const matches: TopicLinkMatch[] = [];
  RE_BARE_TOPIC_LINK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE_BARE_TOPIC_LINK.exec(text)) !== null) {
    const rawMatched = m[0];
    const topicId = cleanTopicId(m[1]);
    if (!TOPIC_ID_RE.test(topicId)) continue;
    const trimmedLen = rawMatched.length - (m[1].length - topicId.length);
    matches.push({
      topicId,
      raw: buildTopicDeepLink(topicId),
      start: m.index,
      end: m.index + trimmedLen,
    });
  }
  return matches;
}

/**
 * If clipboard text consists exclusively of one or more `clowder://topic/<id>` or
 * `[title](clowder://topic/<id>)` links (separated by whitespace), returns their canonical
 * `clowder://topic/<id>` tokens so the Composer can insert and fold them into chips immediately.
 */
export function extractPastedTopicLinks(rawPlain: string): string[] | null {
  const trimmed = rawPlain.trim();
  if (!trimmed || !trimmed.toLowerCase().includes("clowder://topic/")) {
    return null;
  }

  const single = parseTopicDeepLink(trimmed);
  if (single) {
    return [single.raw];
  }

  // Support multiple topic links pasted on separate lines or whitespace-separated.
  // Match either markdown link or bare link greedily across whitespace boundaries.
  const tokenRe =
    /\[(?:\\.|[^\]\\\r\n])+\]\(clowder:\/\/topic\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\)|clowder:\/\/topic\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}/gi;
  const tokens: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    if (trimmed.slice(cursor, m.index).trim() !== "") {
      return null;
    }
    const parsed = parseTopicDeepLink(m[0]);
    if (!parsed) return null;
    tokens.push(parsed.raw);
    cursor = m.index + m[0].length;
  }
  if (tokens.length === 0 || trimmed.slice(cursor).trim() !== "") {
    return null;
  }
  return tokens;
}

/**
 * Extracts unique referenced topic IDs from arbitrary composer/message text so callers can
 * lazily hydrate titles for topics not yet present in the sidebar cache (e.g. archived topics).
 */
export function extractReferencedTopicIdsFromText(text: string): string[] {
  if (!text || !text.toLowerCase().includes("clowder://topic/")) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  RE_BARE_TOPIC_LINK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE_BARE_TOPIC_LINK.exec(text)) !== null) {
    const id = cleanTopicId(m[1]);
    if (!id || !TOPIC_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
