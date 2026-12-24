import type { Message, WorkCardRef } from "./api";

export type TurnTimelineItem =
  | { kind: "message"; message: Message; workRefs?: WorkCardRef[] }
  | { kind: "dm_group"; id: string; messages: Message[] };

export const MIN_TURNS_FOR_JUMP_RAIL = 3;
export const RAIL_SCROLLABLE_MARGIN_PX = 80;
export const RAIL_GUTTER_NORMAL_PX = 40;
export const RAIL_GUTTER_COMPACT_PX = 18;

export interface ChatTurnAnchor {
  index: number;
  messageId: string;
  summary: string;
  responderAgentIds: string[];
  isHeavy: boolean;
}

export interface TurnSummaryFallbacks {
  image: string;
  file: string;
  empty: string;
}

const DEFAULT_FALLBACKS: TurnSummaryFallbacks = {
  image: "[Image]",
  file: "[Attachment]",
  empty: "(No text)",
};

export function summarizeUserTurn(
  message: Pick<Message, "content" | "attachments">,
  fallbacks: TurnSummaryFallbacks = DEFAULT_FALLBACKS,
): string {
  const cleaned = message.content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned) {
    return cleaned.length <= 72 ? cleaned : `${cleaned.slice(0, 72)}…`;
  }
  const atts = message.attachments ?? [];
  if (atts.length > 0) {
    const allImages = atts.every((a) => a.mimeType?.startsWith("image/"));
    if (allImages) {
      return atts.length > 1 ? `${fallbacks.image} ×${atts.length}` : fallbacks.image;
    }
    const firstName = atts[0]?.name?.trim();
    if (firstName) {
      const suffix = atts.length > 1 ? ` +${atts.length - 1}` : "";
      return `${fallbacks.file} ${firstName}${suffix}`;
    }
    return fallbacks.file;
  }
  return fallbacks.empty;
}

export function buildChatTurnAnchors(
  timelineItems: readonly TurnTimelineItem[],
  fallbacks: TurnSummaryFallbacks = DEFAULT_FALLBACKS,
): ChatTurnAnchor[] {
  const turns: ChatTurnAnchor[] = [];
  let current: ChatTurnAnchor | null = null;
  let replyCount = 0;

  for (const item of timelineItems) {
    if (item.kind !== "message") continue;
    const msg = item.message;
    if (msg.channel === "dm") continue;

    if (msg.senderType === "user") {
      current = {
        index: turns.length + 1,
        messageId: msg.id,
        summary: summarizeUserTurn(msg, fallbacks),
        responderAgentIds: [],
        isHeavy: false,
      };
      turns.push(current);
      replyCount = 0;
      continue;
    }

    if (current && msg.senderType === "agent") {
      replyCount += 1;
      if (msg.agentId && !current.responderAgentIds.includes(msg.agentId)) {
        if (current.responderAgentIds.length < 3) {
          current.responderAgentIds.push(msg.agentId);
        }
      }
      if (
        replyCount >= 2 ||
        Boolean(item.workRefs?.length || msg.workRef || msg.workRefs?.length) ||
        msg.content.length > 520 ||
        msg.content.includes("```")
      ) {
        current.isHeavy = true;
      }
    }
  }

  return turns;
}

export type RailGutterMode = "normal" | "compact" | "hidden";

export function resolveRailGutterMode(leftGutterPx: number, viewportWidthPx: number): RailGutterMode {
  if (viewportWidthPx <= 680 || leftGutterPx < RAIL_GUTTER_COMPACT_PX) {
    return "hidden";
  }
  return leftGutterPx >= RAIL_GUTTER_NORMAL_PX ? "normal" : "compact";
}

export function findActiveTurnIndex(
  count: number,
  getTop: (index: number) => number | null,
  probeTop: number,
  atBottom: boolean,
): number {
  if (count <= 0) return -1;
  if (atBottom) return count - 1;

  // Collect loaded indices (turns still inside virtual/client history window may be absent from DOM).
  // Linear scan over indices where only mounted nodes are queried is avoided by checking from the end
  // or binary-searching mounted turns; since getTop(i) returns null for unmounted prefix turns,
  // find the first mounted turn then binary search [firstMounted, count - 1].
  let firstMounted = -1;
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (getTop(mid) !== null) {
      firstMounted = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (firstMounted === -1) return count - 1;

  let active = firstMounted;
  lo = firstMounted;
  hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const top = getTop(mid);
    if (top === null) {
      lo = mid + 1;
      continue;
    }
    if (top <= probeTop) {
      active = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return active;
}
