import type { ActiveAgentState, Message } from "./api.ts";
import { tr } from "./i18n.ts";

export const AGENT_SILENT_THRESHOLD_MS = 2 * 60 * 1000;

function parseIsoMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Resolves the authoritative last genuine CLI event timestamp (in epoch ms) for an active agent.
 * Priority: engine pure-memory lastEventAt -> engine startedAt -> message toolEvents / createdAt.
 * Never falls back to Date.now() so reconnects, page refreshes, and renders cannot mask silence.
 */
export function resolveAgentLastEventMs(
  state?: ActiveAgentState | null,
  message?: Pick<Message, "createdAt" | "toolEvents"> | null,
): number | null {
  const fromEvent = parseIsoMs(state?.lastEventAt);
  if (fromEvent !== null) return fromEvent;
  const fromStart = parseIsoMs(state?.startedAt);
  if (fromStart !== null) return fromStart;

  let latest: number | null = parseIsoMs(message?.createdAt);
  for (const ev of message?.toolEvents ?? []) {
    const ts = parseIsoMs(ev.timestamp);
    if (ts !== null && (latest === null || ts > latest)) {
      latest = ts;
    }
  }
  return latest;
}

/**
 * Formats an objective no-output duration hint (e.g. "已 2m 无新输出") when an active agent
 * has emitted no real CLI protocol event for at least thresholdMs.
 */
export function formatAgentSilentHint(
  lastEventMs: number | null,
  nowMs: number,
  thresholdMs: number = AGENT_SILENT_THRESHOLD_MS,
): string {
  if (lastEventMs === null || !Number.isFinite(lastEventMs) || !Number.isFinite(nowMs)) {
    return "";
  }
  const elapsed = nowMs - lastEventMs;
  if (elapsed < thresholdMs) return "";
  const totalMins = Math.floor(elapsed / 60000);
  if (totalMins < 60) {
    return tr(`已 ${totalMins}m 无新输出`, `No output for ${totalMins}m`);
  }
  const hrs = Math.floor(totalMins / 60);
  const rem = totalMins % 60;
  return rem > 0
    ? tr(`已 ${hrs}h${rem}m 无新输出`, `No output for ${hrs}h ${rem}m`)
    : tr(`已 ${hrs}h 无新输出`, `No output for ${hrs}h`);
}

/**
 * Clips a live tool output string to a compact trailing preview (last few lines & chars)
 * for inline display below a collapsed running step without bloating DOM height.
 */
export function clipLivePreviewLines(raw: string, maxLines = 4, maxChars = 420): string {
  if (!raw) return "";
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!normalized.trim()) return "";
  const lines = normalized.split("\n");
  const tailLines = lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines;
  let joined = tailLines.join("\n");
  if (joined.length > maxChars) {
    joined = `…${joined.slice(joined.length - maxChars)}`;
  }
  return joined;
}

/**
 * Updates an in-memory activeAgentStates map only when the server supplies an explicit
 * protocol event timestamp, ensuring reconnects or snapshot refreshes never advance lastEventAt.
 */
export function touchActiveAgentEvent(
  prev: Record<string, ActiveAgentState>,
  agentId: string | undefined,
  timestamp: string | undefined,
  messageId?: string,
): Record<string, ActiveAgentState> {
  if (!agentId || !timestamp) return prev;
  const tsMs = parseIsoMs(timestamp);
  if (tsMs === null) return prev;
  const cur = prev[agentId];
  const curMs = parseIsoMs(cur?.lastEventAt);
  if (curMs !== null && tsMs <= curMs) {
    return prev;
  }
  return {
    ...prev,
    [agentId]: {
      agentId,
      messageId: messageId ?? cur?.messageId,
      activity: cur?.activity,
      startedAt: cur?.startedAt,
      lastEventAt: timestamp,
    },
  };
}
