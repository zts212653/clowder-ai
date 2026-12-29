export interface CatEmote {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly nameEn: string;
  readonly url: string;
  readonly secret?: boolean;
}

export const COFFEE_EMOTE_ID = "coffee";
export const ICED_COFFEE_EMOTE_ID = "iced-coffee";

const CAT_EMOTE_SPECS: ReadonlyArray<
  readonly [id: string, name: string, nameEn: string, secret?: boolean]
> = [
  // Joy & warmth (11)
  ["smile", "猫笑", "Happy Cat"],
  ["facepalm", "捂脸", "Facepalm"],
  ["smirk", "旺猫", "Smirk"],
  ["joytears", "破涕为笑", "Laughing Tears"],
  ["snicker", "偷笑", "Snicker"],
  ["starry", "星星眼", "Starry Eyed"],
  ["heart", "比心", "Heart"],
  ["confetti", "撒花", "Celebrate"],
  ["kiss", "飞吻", "Blow Kiss"],
  ["evilgrin", "坏笑", "Evil Grin"],
  ["snuggle", "贴贴", "Snuggle"],
  // Praise & etiquette (9)
  ["thumbsup", "点赞", "Thumbs Up"],
  ["hug", "拥抱", "Hug"],
  ["okhead", "好的", "On It"],
  ["clap", "鼓掌", "Clap"],
  ["salute", "抱拳", "Respect"],
  ["pray", "合十", "Please"],
  ["fight", "加油", "Let's Go"],
  ["rich", "发财", "Lucky"],
  ["bye", "拜拜", "Bye"],
  // Reactions & commentary (11)
  ["melon", "吃瓜", "Watching"],
  ["peek", "暗中观察", "Peeking"],
  ["cool", "墨镜", "Cool"],
  ["shock", "惊呆", "Shocked"],
  ["think", "思考", "Thinking"],
  ["huh", "问号", "Confused"],
  ["eyeroll", "白眼", "Eye Roll"],
  ["sweat", "流汗", "Awkward"],
  ["oops", "捂嘴", "Oops"],
  ["shh", "嘘", "Shh"],
  ["picknose", "抠鼻", "Meh"],
  // Dramatic moods & fatigue (12)
  ["crack", "裂开", "Cracked"],
  ["cry", "大哭", "Crying"],
  ["shrug", "摊手", "Shrug"],
  ["plead", "委屈", "Pleading"],
  ["angry", "生气", "Angry"],
  ["frantic", "抓狂", "Frantic"],
  ["soul", "石化", "Soul Left"],
  ["dizzy", "晕", "Dizzy"],
  ["sleepy", "犯困", "Sleepy"],
  ["sigh", "叹气", "Sigh"],
  ["shy", "害羞", "Shy"],
  ["ko", "阵亡", "Knocked Out"],
  // Cat cafe work & daily life (8)
  ["fish", "摸鱼", "Slacking"],
  ["code", "敲代码", "Coding"],
  [COFFEE_EMOTE_ID, "喝咖啡", "Coffee"],
  [ICED_COFFEE_EMOTE_ID, "冰美式", "Iced Americano", true],
  ["idea", "灵感", "Eureka"],
  ["bug", "找Bug", "Bug Hunt"],
  ["surrender", "投降", "Surrender"],
  ["drool", "馋", "Drooling"],
];

export const CAT_EMOTES: readonly CatEmote[] = CAT_EMOTE_SPECS.map(
  ([id, name, nameEn, secret]) => ({
    id,
    code: `[${name}]`,
    name,
    nameEn,
    url: `/emotes/cozy-cat/${id}.webp`,
    ...(secret ? { secret: true } : {}),
  }),
);

export const CAT_EMOTE_BY_CODE: ReadonlyMap<string, CatEmote> = new Map(
  CAT_EMOTES.map((e) => [e.code, e]),
);

const DEFAULT_VISIBLE_CAT_EMOTES: readonly CatEmote[] = CAT_EMOTES.filter((e) => !e.secret);

export function getVisibleCatEmotes(unlockedSecretIds?: ReadonlySet<string>): readonly CatEmote[] {
  if (!unlockedSecretIds || unlockedSecretIds.size === 0) {
    return DEFAULT_VISIBLE_CAT_EMOTES;
  }
  return CAT_EMOTES.filter((e) => !e.secret || unlockedSecretIds.has(e.id));
}

export const SYSTEM_EMOJIS: readonly string[] = [
  "😂", "🥹", "🤣", "😊", "😎", "🤔", "🫠", "😭",
  "🤯", "😮‍💨", "🥳", "🤩", "🫡", "🤝", "👍", "👏",
  "🙏", "💪", "👀", "❤️", "🔥", "✨", "🎉", "💯",
  "🐱", "🐾", "🍉", "☕", "🍵", "🚀", "⚡", "🐛",
  "🛠️", "✅", "⚠️", "💡", "📌", "🎯", "📦", "💤",
  "🫶", "🤌", "🙌", "😅", "🙈", "🤯", "🎈", "🌟",
].filter((e, i, arr) => arr.indexOf(e) === i);

export type InlineEmoteSegment =
  | { kind: "text"; text: string }
  | { kind: "emote"; emote: CatEmote };

const CAT_EMOTE_TOKEN_RE = /\[[^[\]\s]{1,8}\]/g;

export interface CatEmoteMatch {
  start: number;
  end: number;
  emote: CatEmote;
}

/**
 * Finds all recognized `[猫笑]` shortcodes and their UTF-16 `[start, end)` ranges.
 */
export function findCatEmoteMatches(text: string): CatEmoteMatch[] {
  if (!text || !text.includes("[")) return [];
  CAT_EMOTE_TOKEN_RE.lastIndex = 0;
  const out: CatEmoteMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = CAT_EMOTE_TOKEN_RE.exec(text)) !== null) {
    const emote = CAT_EMOTE_BY_CODE.get(match[0]);
    if (!emote) continue;
    out.push({ start: match.index, end: match.index + match[0].length, emote });
  }
  return out;
}

/**
 * Splits a plain text segment into alternating text & known cat emote tokens.
 * Returns null when the text contains no recognized cat emote shortcodes (zero-allocation fast path).
 */
export function splitTextWithCatEmotes(text: string): InlineEmoteSegment[] | null {
  const matches = findCatEmoteMatches(text);
  if (matches.length === 0) return null;
  const segments: InlineEmoteSegment[] = [];
  let lastIndex = 0;
  for (const m of matches) {
    if (m.start > lastIndex) {
      segments.push({ kind: "text", text: text.slice(lastIndex, m.start) });
    }
    segments.push({ kind: "emote", emote: m.emote });
    lastIndex = m.end;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return segments;
}

/**
 * Removes either one trailing known `[猫笑]` shortcode or one trailing Unicode code point.
 */
export function backspaceEmoteOrChar(text: string): string {
  if (!text) return "";
  const m = text.match(/\[[^[\]\s]{1,8}\]$/);
  if (m && CAT_EMOTE_BY_CODE.has(m[0])) {
    return text.slice(0, -m[0].length);
  }
  const chars = Array.from(text);
  chars.pop();
  return chars.join("");
}

/**
 * Returns true when a message contains only sticker image attachment(s) with no text body,
 * so both desktop and mobile chat timelines can render it framelessly.
 */
export function isStickerOnlyMessage(
  content: string | undefined | null,
  attachments: readonly { isImage?: boolean; isSticker?: boolean; url?: string }[] | undefined,
): boolean {
  if (content && content.trim().length > 0) return false;
  if (!attachments || attachments.length === 0) return false;
  return attachments.every((a) => Boolean(a.isSticker && a.isImage && a.url));
}

const RECENT_STORAGE_KEY = "clowder.recentEmotes.v1";
const MAX_RECENT_EMOTES = 8;
const DEFAULT_RECENT_EMOTES: readonly string[] = [
  "[捂脸]",
  "[旺猫]",
  "[吃瓜]",
  "[破涕为笑]",
  "[点赞]",
  "[喝咖啡]",
  "😂",
  "🔥",
];

export function loadRecentEmotes(): string[] {
  if (typeof window === "undefined") return [...DEFAULT_RECENT_EMOTES];
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [...DEFAULT_RECENT_EMOTES];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_RECENT_EMOTES];
    const valid = parsed
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .slice(0, MAX_RECENT_EMOTES);
    return valid.length > 0 ? valid : [...DEFAULT_RECENT_EMOTES];
  } catch {
    return [...DEFAULT_RECENT_EMOTES];
  }
}

export function recordRecentEmote(token: string): string[] {
  const prev = loadRecentEmotes();
  const next = [token, ...prev.filter((x) => x !== token)].slice(0, MAX_RECENT_EMOTES);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  }
  return next;
}
