import { tr } from "./i18n.ts";

export const TOPIC_LINK_PREFIX = "clowder://topic/";

const TOPIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BARE_TOPIC_LINK_EXACT_RE =
  /^clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:#([A-Za-z0-9][A-Za-z0-9._-]{0,127}))?$/i;
const MD_TOPIC_LINK_EXACT_RE =
  /^\[((?:\\.|[^\]\\\r\n])*)\]\((clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:#([A-Za-z0-9][A-Za-z0-9._-]{0,127}))?)\)$/i;

export const RE_MD_TOPIC_LINK =
  /\[((?:\\.|[^\]\\\r\n])+)\]\((clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:#([A-Za-z0-9][A-Za-z0-9._-]{0,127}))?)\)/gi;
export const RE_BARE_TOPIC_LINK =
  /clowder:\/\/topic\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:#([A-Za-z0-9][A-Za-z0-9._-]{0,127}))?/gi;

export interface TopicLinkRef {
  topicId: string;
  messageId?: string;
  raw: string;
  label?: string;
}

export interface TopicLinkMatch extends TopicLinkRef {
  start: number;
  end: number;
}

function cleanLinkId(rawId: string): string {
  return rawId.trim().replace(/\.+$/, "");
}

export function buildTopicDeepLink(topicId: string, messageId?: string): string {
  const cleanTopic = cleanLinkId(topicId);
  const cleanMessage = messageId ? cleanLinkId(messageId) : "";
  return cleanMessage
    ? `${TOPIC_LINK_PREFIX}${cleanTopic}#${cleanMessage}`
    : `${TOPIC_LINK_PREFIX}${cleanTopic}`;
}

export function buildTopicMarkdownLink(
  topicId: string,
  title: string,
  messageId?: string,
): string {
  const cleanTitle =
    (title || "").trim() ||
    (messageId ? formatMessageChipFallbackLabel() : formatTopicChipFallbackLabel(topicId));
  const escapedTitle = cleanTitle.replace(/[[\]\\]/g, "\\$&");
  return `[${escapedTitle}](${buildTopicDeepLink(topicId, messageId)})`;
}

export function formatTopicChipFallbackLabel(topicId: string): string {
  const clean = cleanLinkId(topicId);
  return clean.length > 10
    ? tr(`话题 ${clean.slice(0, 8)}`, `Topic ${clean.slice(0, 8)}`)
    : tr(`话题 ${clean || "?"}`, `Topic ${clean || "?"}`);
}

export function formatMessageChipFallbackLabel(topicTitle?: string): string {
  const cleanTitle = topicTitle?.trim();
  return cleanTitle
    ? tr(`${cleanTitle} · 原消息`, `${cleanTitle} · Original message`)
    : tr("原消息", "Original message");
}

/**
 * Parses either a bare `clowder://topic/<id>[#<messageId>]` URI or a Markdown
 * `[title](clowder://topic/<id>[#<messageId>])` token into a structured TopicLinkRef.
 */
export function parseTopicDeepLink(raw: string | undefined): TopicLinkRef | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;

  const md = MD_TOPIC_LINK_EXACT_RE.exec(trimmed);
  if (md) {
    const topicId = cleanLinkId(md[3]);
    if (!TOPIC_ID_RE.test(topicId)) return null;
    const messageId = md[4] ? cleanLinkId(md[4]) : undefined;
    if (messageId !== undefined && !MESSAGE_ID_RE.test(messageId)) return null;
    const label = md[1].replace(/\\([[\]\\])/g, "$1").trim();
    return {
      topicId,
      ...(messageId ? { messageId } : {}),
      raw: buildTopicDeepLink(topicId, messageId),
      label: label || undefined,
    };
  }

  const bare = BARE_TOPIC_LINK_EXACT_RE.exec(trimmed);
  if (bare) {
    const topicId = cleanLinkId(bare[1]);
    if (!TOPIC_ID_RE.test(topicId)) return null;
    const messageId = bare[2] ? cleanLinkId(bare[2]) : undefined;
    if (messageId !== undefined && !MESSAGE_ID_RE.test(messageId)) return null;
    return {
      topicId,
      ...(messageId ? { messageId } : {}),
      raw: buildTopicDeepLink(topicId, messageId),
    };
  }
  return null;
}

/**
 * Finds bare `clowder://topic/<id>[#<messageId>]` links inside a plain text node (e.g. rendered Markdown text).
 */
export function findBareTopicLinksInText(text: string): TopicLinkMatch[] {
  if (!text || !text.toLowerCase().includes("clowder://topic/")) return [];
  const matches: TopicLinkMatch[] = [];
  RE_BARE_TOPIC_LINK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE_BARE_TOPIC_LINK.exec(text)) !== null) {
    const rawMatched = m[0];
    const cleanedRaw = rawMatched.replace(/\.+$/, "");
    const parsed = parseTopicDeepLink(cleanedRaw);
    if (!parsed) continue;
    matches.push({
      ...parsed,
      start: m.index,
      end: m.index + cleanedRaw.length,
    });
  }
  return matches;
}

/**
 * If clipboard text consists exclusively of one or more `clowder://topic/<id>[#<messageId>]` or
 * `[title](clowder://topic/<id>[#<messageId>])` links (separated by whitespace), returns their
 * canonical tokens so the Composer can insert and fold them into chips immediately.
 */
export function extractPastedTopicLinks(rawPlain: string): string[] | null {
  const trimmed = rawPlain.trim();
  if (!trimmed || !trimmed.toLowerCase().includes("clowder://topic/")) {
    return null;
  }

  const formatCanonical = (parsed: TopicLinkRef) =>
    parsed.messageId && parsed.label
      ? buildTopicMarkdownLink(parsed.topicId, parsed.label, parsed.messageId)
      : parsed.raw;

  const single = parseTopicDeepLink(trimmed);
  if (single) {
    return [formatCanonical(single)];
  }

  // Support multiple topic links pasted on separate lines or whitespace-separated.
  // Match either markdown link or bare link greedily across whitespace boundaries.
  const tokenRe =
    /\[(?:\\.|[^\]\\\r\n])+\]\(clowder:\/\/topic\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:#[A-Za-z0-9][A-Za-z0-9._-]{0,127})?\)|clowder:\/\/topic\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:#[A-Za-z0-9][A-Za-z0-9._-]{0,127})?/gi;
  const tokens: string[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(trimmed)) !== null) {
    if (trimmed.slice(cursor, m.index).trim() !== "") {
      return null;
    }
    const parsed = parseTopicDeepLink(m[0]);
    if (!parsed) return null;
    tokens.push(formatCanonical(parsed));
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
    const id = cleanLinkId(m[1]);
    if (!id || !TOPIC_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Returns `prev` when `next` has identical key/value pairs so downstream contexts
 * (e.g. TopicLinkProvider -> MarkdownContent) keep referential stability across unrelated updates.
 */
export function stabilizeStringMap(
  prev: Map<string, string>,
  next: Map<string, string>,
): Map<string, string> {
  if (prev.size !== next.size) return next;
  for (const [k, v] of next) {
    if (prev.get(k) !== v) return next;
  }
  return prev;
}
