import {
  FRIEND_TOPIC_EXTERNAL_KEY_PREFIX,
  type Agent,
  type CatCafePreset,
  type FriendTransportVia,
  type FriendView,
  type Topic,
} from "./api.ts";
import {
  buildMentionAliasTable,
  GROUP_MENTION_TOKENS,
  isMentionBoundaryAfter,
  isMentionBoundaryBefore,
  stripNonMentionSegments,
} from "./composerHighlight.ts";

export interface FriendDirectTarget {
  id: string;
  friendDeviceId: string;
  friendName: string;
  catName: string;
  catQuery: string;
  handle: string;
  displayLabel: string;
  role: string;
  color: string;
  avatar: string;
  adapter: string;
  isDefault: boolean;
  status: FriendTransportVia;
  latencyMs?: number;
}

export interface FriendDirectMatch {
  start: number;
  end: number;
  target: FriendDirectTarget;
}

export interface FriendDirectDraftInspection {
  isDirect: boolean;
  target: FriendDirectTarget | null;
  outboundText: string;
  hasLocalMention: boolean;
  matches: FriendDirectMatch[];
}

const DEFAULT_FRIEND_CAT_COLOR = "#d97724";

function compactTokenPart(raw: string): string {
  return raw.trim().replace(/\s+/g, "");
}

/** Extracts friend device ID from a dedicated friend topic's externalKey. */
export function extractFriendDeviceIdFromTopic(
  topic: Pick<Topic, "externalKey"> | null | undefined,
): string {
  const key = topic?.externalKey?.trim() ?? "";
  if (key.startsWith(FRIEND_TOPIC_EXTERNAL_KEY_PREFIX)) {
    return key.slice(FRIEND_TOPIC_EXTERNAL_KEY_PREFIX.length).trim();
  }
  if (key.startsWith("friend:")) {
    return key.slice("friend:".length).trim();
  }
  return "";
}

/** Builds ordered direct-send targets for a friend (default reception cat first; falls back to friend default when unsynced). */
export function buildFriendDirectTargets(friend: FriendView | null | undefined): FriendDirectTarget[] {
  if (!friend || !friend.deviceId.trim()) return [];
  const friendName = friend.name.trim() || friend.deviceName?.trim() || friend.friendId || friend.deviceId;
  const friendPart = compactTokenPart(friendName) || friend.deviceId;
  const rawCats = friend.cats ?? [];

  if (rawCats.length === 0) {
    return [
      {
        id: "__default__",
        friendDeviceId: friend.deviceId,
        friendName,
        catName: "",
        catQuery: "",
        handle: friendPart,
        displayLabel: friendName,
        role: "",
        color: DEFAULT_FRIEND_CAT_COLOR,
        avatar: "",
        adapter: "claude",
        isDefault: true,
        status: friend.status,
        latencyMs: friend.latencyMs,
      },
    ];
  }

  const ordered = [...rawCats].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  const seenHandles = new Set<string>();
  return ordered.map((cat, idx) => {
    const catName = cat.name.trim() || cat.id.trim() || `Cat${idx + 1}`;
    const catPart = compactTokenPart(catName) || `cat${idx + 1}`;
    let handle = `${friendPart}·${catPart}`;
    let suffix = 2;
    while (seenHandles.has(handle.toLowerCase())) {
      handle = `${friendPart}·${catPart}${suffix}`;
      suffix += 1;
    }
    seenHandles.add(handle.toLowerCase());
    return {
      id: cat.id.trim() || catName,
      friendDeviceId: friend.deviceId,
      friendName,
      catName,
      catQuery: cat.isDefault ? "" : (cat.id.trim() || catName),
      handle,
      displayLabel: `${friendName} · ${catName}`,
      role: (cat.role ?? "").trim(),
      color: (cat.color ?? "").trim() || DEFAULT_FRIEND_CAT_COLOR,
      avatar: (cat.avatar ?? "").trim(),
      adapter: (cat.adapter ?? "").trim() || "claude",
      isDefault: Boolean(cat.isDefault) || idx === 0,
      status: friend.status,
      latencyMs: friend.latencyMs,
    };
  });
}

/** Converts a FriendDirectTarget into an Agent-compatible object for <AgentAvatar />. */
export function friendDirectTargetToAgent(target: FriendDirectTarget): Agent {
  const displayName = target.catName || target.friendName;
  return {
    id: `friend-cat:${target.friendDeviceId}:${target.id}`,
    name: displayName,
    displayName,
    avatar: target.avatar,
    color: target.color,
    adapter: target.adapter,
    model: "",
    reasoningEffort: "",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  };
}

/** Finds all `@<friendHandle>` direct-send tokens in raw text (respecting code/URL/email masking). */
export function scanFriendDirectMatches(
  text: string,
  targets: readonly FriendDirectTarget[],
): FriendDirectMatch[] {
  if (!text || !text.includes("@") || targets.length === 0) return [];
  const sorted = [...targets]
    .map((target) => ({
      target,
      lower: target.handle.toLowerCase(),
      len: Array.from(target.handle).length,
    }))
    .filter((entry) => entry.lower.length > 0)
    .sort((a, b) => b.len - a.len || a.lower.localeCompare(b.lower));
  if (sorted.length === 0) return [];

  const maskedLower = maskNonMentionChars(text).toLowerCase();
  const out: FriendDirectMatch[] = [];
  for (let i = 0; i < maskedLower.length; i += 1) {
    if (maskedLower[i] !== "@") continue;
    if (!isMentionBoundaryBefore(maskedLower, i)) continue;
    const rest = maskedLower.slice(i + 1);
    for (const entry of sorted) {
      if (rest.startsWith(entry.lower) && isMentionBoundaryAfter(rest, entry.lower.length)) {
        const end = i + 1 + entry.lower.length;
        out.push({ start: i, end, target: entry.target });
        i = end - 1;
        break;
      }
    }
  }
  return out;
}

const RE_MASK_FENCED = /```[\s\S]*?```/g;
const RE_MASK_INLINE = /`[^`]+`/g;
const RE_MASK_URL = /https?:\/\/\S+/gi;
const RE_MASK_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function maskNonMentionChars(text: string): string {
  const chars = text.split("");
  for (const re of [RE_MASK_FENCED, RE_MASK_INLINE, RE_MASK_URL, RE_MASK_EMAIL]) {
    re.lastIndex = 0;
    const snap = chars.join("");
    let m: RegExpExecArray | null;
    while ((m = re.exec(snap)) !== null) {
      for (let i = m.index; i < m.index + m[0].length; i += 1) {
        chars[i] = " ";
      }
    }
  }
  return chars.join("");
}

function hasAnyLocalMention(
  textWithoutFriendTokens: string,
  localAgents: readonly Agent[],
  presets: readonly CatCafePreset[],
): boolean {
  const cleaned = stripNonMentionSegments(textWithoutFriendTokens).toLowerCase();
  if (!cleaned.includes("@")) return false;
  const aliasTable = buildMentionAliasTable(localAgents, presets, { includeUnavailable: false });

  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== "@") continue;
    if (!isMentionBoundaryBefore(cleaned, i)) continue;
    const rest = cleaned.slice(i + 1);
    for (const grp of GROUP_MENTION_TOKENS) {
      if (rest.startsWith(grp) && isMentionBoundaryAfter(rest, grp.length)) {
        return true;
      }
    }
    for (const entry of aliasTable) {
      if (rest.startsWith(entry.aliasLower) && isMentionBoundaryAfter(rest, entry.aliasLower.length)) {
        return true;
      }
    }
  }
  return false;
}

function stripMatchesFromText(text: string, matches: readonly FriendDirectMatch[]): string {
  if (matches.length === 0) return text.trim();
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    if (m.start < cursor) continue;
    out += text.slice(cursor, m.start);
    cursor = m.end;
  }
  out += text.slice(cursor);
  return out
    .replace(/^[ \t]+/, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/**
 * Resolves whether a composer draft in a friend topic should direct-send to a remote friend cat.
 * Rule: direct-send activates if and only if the draft mentions at least one remote friend target
 * and does NOT mention any local agent or group (@all / @topic).
 */
export function inspectFriendDirectDraft(
  draft: string,
  friendTargets: readonly FriendDirectTarget[],
  localAgents: readonly Agent[],
  presets: readonly CatCafePreset[] = [],
): FriendDirectDraftInspection {
  if (!draft || friendTargets.length === 0) {
    return { isDirect: false, target: null, outboundText: draft.trim(), hasLocalMention: false, matches: [] };
  }
  const matches = scanFriendDirectMatches(draft, friendTargets);
  if (matches.length === 0) {
    return { isDirect: false, target: null, outboundText: draft.trim(), hasLocalMention: false, matches: [] };
  }
  const stripped = stripMatchesFromText(draft, matches);
  const localMentioned = hasAnyLocalMention(stripped, localAgents, presets);
  return {
    isDirect: !localMentioned,
    target: localMentioned ? null : matches[0].target,
    outboundText: stripped,
    hasLocalMention: localMentioned,
    matches,
  };
}

/** Removes all friend direct-send tokens from draft text while preserving the rest of the message. */
export function clearFriendTargetsInDraft(
  draft: string,
  allTargets: readonly FriendDirectTarget[],
): string {
  const matches = scanFriendDirectMatches(draft, allTargets);
  if (matches.length === 0) return draft;
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    if (m.start < cursor) continue;
    let end = m.end;
    if (draft[end] === " ") end += 1;
    out += draft.slice(cursor, m.start);
    cursor = end;
  }
  out += draft.slice(cursor);
  return out.replace(/^[ \t]+/, "");
}

/**
 * Toggles or switches the remote friend cat mention token at the start of the draft:
 * - clicking the already-selected target removes it (returning to local host cat);
 * - clicking a different target replaces any existing friend target with the new one;
 * - clicking when none is active prepends `@<handle> ` cleanly.
 */
export function toggleFriendTargetInDraft(
  draft: string,
  target: FriendDirectTarget,
  allTargets: readonly FriendDirectTarget[],
): string {
  const matches = scanFriendDirectMatches(draft, allTargets);
  const alreadyPicked = matches.some((m) => m.target.id === target.id && m.target.handle === target.handle);
  const cleaned = clearFriendTargetsInDraft(draft, allTargets);
  if (alreadyPicked) {
    return cleaned;
  }
  return cleaned ? `@${target.handle} ${cleaned}` : `@${target.handle} `;
}
