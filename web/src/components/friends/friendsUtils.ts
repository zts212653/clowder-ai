import type { Agent, FriendCat, FriendView } from "../../lib/api";
import { effectiveReplyPolicy } from "../../lib/friendPrivacy.ts";

export type FriendReplyPolicy = "ask_before_send" | "auto";

export interface ReplyPolicyTransition {
  friendName: string;
  fromPolicy: FriendReplyPolicy;
  toPolicy: FriendReplyPolicy;
  isEscalation: boolean;
}

export function buildReplyPolicyTransition(
  friendName: string,
  currentRawPolicy: string | undefined,
  targetPolicy: FriendReplyPolicy,
): ReplyPolicyTransition | null {
  const fromPolicy = effectiveReplyPolicy(currentRawPolicy);
  if (fromPolicy === targetPolicy) return null;
  return {
    friendName: friendName.trim(),
    fromPolicy,
    toPolicy: targetPolicy,
    isEscalation: targetPolicy === "auto",
  };
}

export interface FriendPrivacyEntryTarget {
  autoAllowFriends: Array<{ deviceId: string; name: string }>;
  targetFriendId: string | null;
}

export function resolveFriendPrivacyEntryTarget(
  friends: ReadonlyArray<{ deviceId: string; name: string; replyPolicy?: string }>,
  selectedFriendId?: string | null,
): FriendPrivacyEntryTarget {
  const autoAllowFriends = friends
    .filter((f) => effectiveReplyPolicy(f.replyPolicy) === "auto")
    .map((f) => ({ deviceId: f.deviceId, name: f.name }));

  if (friends.length === 0) {
    return { autoAllowFriends, targetFriendId: null };
  }

  const selectedExists = Boolean(
    selectedFriendId && friends.some((f) => f.deviceId === selectedFriendId),
  );
  if (autoAllowFriends.length > 0) {
    const selectedIsAuto = Boolean(
      selectedFriendId && autoAllowFriends.some((f) => f.deviceId === selectedFriendId),
    );
    return {
      autoAllowFriends,
      targetFriendId: selectedIsAuto && selectedFriendId ? selectedFriendId : autoAllowFriends[0].deviceId,
    };
  }

  return {
    autoAllowFriends,
    targetFriendId: selectedExists && selectedFriendId ? selectedFriendId : friends[0].deviceId,
  };
}

export function formatFriendStatusLabel(
  status: FriendView["status"],
  latencyMs: number | undefined,
  L: (zh: string, en: string) => string,
): string {
  if (status === "lan") {
    return `${L("内网直连", "LAN Direct")}${latencyMs ? ` · ${latencyMs}ms` : ""}`;
  }
  if (status === "relay") {
    return `${L("中继在线", "Relay Online")}${latencyMs ? ` · ${latencyMs}ms` : ""}`;
  }
  return L("当前离线", "Offline");
}

const RE_PERMANENT_CARD = /clowder-card:\/\/([A-Za-z0-9_-]+)/i;
const RE_GROUPED_FRIEND_ID =
  /(?:^|[^0-9A-F])(?:CAT[\s\-·–—]?)?([0-9A-F]{4})[\s\-·–—]+([0-9A-F]{4})[\s\-·–—]+([0-9A-F]{4})[\s\-·–—]+([0-9A-F]{4})(?:$|[^0-9A-F])/i;
const RE_RAW_FRIEND_ID_EXACT = /^(?:(?:clowder-id:|cat-))?([0-9A-F]{16})$/i;
const RE_RAW_FRIEND_ID_LABEL =
  /(?:clowder-id:|猫咖号\s*[:：]\s*|friend\s*id\s*[:：]\s*)([0-9A-F]{16})(?:$|[^0-9A-F])/i;

function formatFriendID(hex16: string): string {
  const up = hex16.toUpperCase();
  return `${up.slice(0, 4)}-${up.slice(4, 8)}-${up.slice(8, 12)}-${up.slice(12, 16)}`;
}

export function detectFriendInput(raw: string): {
  kind: "empty" | "id" | "card" | "unknown";
  normalized: string;
} {
  const s = raw.trim();
  if (!s) return { kind: "empty", normalized: "" };
  const cardMatch = s.match(RE_PERMANENT_CARD);
  if (cardMatch) return { kind: "card", normalized: `clowder-card://${cardMatch[1]}` };
  const rawExact = s.match(RE_RAW_FRIEND_ID_EXACT);
  if (rawExact) return { kind: "id", normalized: formatFriendID(rawExact[1]) };
  const grouped = s.match(RE_GROUPED_FRIEND_ID);
  if (grouped) {
    return {
      kind: "id",
      normalized: `${grouped[1]}-${grouped[2]}-${grouped[3]}-${grouped[4]}`.toUpperCase(),
    };
  }
  const labeled = s.match(RE_RAW_FRIEND_ID_LABEL);
  if (labeled) return { kind: "id", normalized: formatFriendID(labeled[1]) };
  return { kind: "unknown", normalized: s };
}

export function shellQuote(raw: string): string {
  return "'" + raw.replace(/'/g, "'\\''") + "'";
}

export function parseLanPortDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) return null;
  return parsed;
}

export function resolveLanPortRollback(
  currentDraft: string,
  attemptedPort: number,
  fallbackPort: number,
): string {
  return parseLanPortDraft(currentDraft) === attemptedPort ? String(fallbackPort) : currentDraft;
}

export function friendCatToAgent(cat: FriendCat): Agent {
  return {
    id: cat.id || cat.name,
    name: cat.name,
    displayName: cat.name,
    customName: true,
    avatar: cat.avatar || "",
    color: cat.color || "#3186FF",
    adapter: cat.adapter || "antigravity",
    accountId: "",
    model: "",
    reasoningEffort: "",
    aliases: [],
    profile: {
      summary: cat.role || "",
      strengths: "",
      cautions: "",
      personality: "",
      moments: "",
      autoUpdate: false,
      sources: [],
    },
    available: true,
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  };
}
