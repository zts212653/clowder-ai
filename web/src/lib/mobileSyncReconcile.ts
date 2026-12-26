import { touchActiveAgentEvent } from "./agentSilence.ts";
import { reconcilePagedSnapshot } from "./historyWindow.ts";
import { isTopicSnapshotStale } from "./topicFilter.ts";
import type {
  ActiveAgentState,
  Approval,
  Message,
  Topic,
  TopicQueueSnapshot,
} from "./api/topicsTypes.ts";

export type MobileBufferedAgentEvent =
  | {
      type: "agent_status";
      status: {
        agentId: string;
        status: "working" | "idle";
        messageId?: string;
        startedAt?: string;
        lastEventAt?: string;
      };
    }
  | {
      type: "touch";
      agentId: string;
      timestamp?: string;
      messageId?: string;
    };

/**
 * Merges a freshly reconciled latest-page snapshot with previously loaded older pages.
 * Overlap is checked strictly against `baselinePrev` (captured BEFORE the sync started)
 * so post-sync SSE events (e.g. `message_created@51`) cannot fabricate a false overlap
 * across a pagination gap (`31..35`). Keeps older pages ONLY when the baseline overlaps
 * the server snapshot window AND no retained older message is still in `streaming` state.
 */
export function mergeMobileReconciledSnapshot(
  baselinePrev: Message[],
  tid: string,
  reconciledLatest: Message[],
  preserveOlder: boolean,
  rawSnapshot?: Message[],
  latestHasMore = true,
): { merged: Message[]; keptOlder: boolean } {
  const sameTopicPrev = baselinePrev.filter((m) => m.topicId === tid);
  const res = reconcilePagedSnapshot(sameTopicPrev, true, reconciledLatest, latestHasMore, {
    rawSnapshot,
    preserveOlder,
  });
  return { merged: res.items, keptOlder: res.keptOlder };
}

function pickLaterTimestamp(cur?: string, next?: string): string | undefined {
  if (!next) return cur;
  if (!cur) return next;
  const curMs = Date.parse(cur);
  const nextMs = Date.parse(next);
  if (Number.isFinite(curMs) && Number.isFinite(nextMs)) {
    return nextMs >= curMs ? next : cur;
  }
  return next;
}

export function applyMobileAgentStatusChange(
  activeAgents: string[],
  activeStates: Record<string, ActiveAgentState>,
  st: Extract<MobileBufferedAgentEvent, { type: "agent_status" }>["status"],
): { activeAgents: string[]; activeStates: Record<string, ActiveAgentState> } {
  const { agentId, status } = st;
  const nextAgents =
    status === "working"
      ? activeAgents.includes(agentId)
        ? activeAgents
        : [...activeAgents, agentId]
      : activeAgents.filter((id) => id !== agentId);

  let nextStates = activeStates;
  if (status !== "working") {
    if (agentId in activeStates) {
      nextStates = { ...activeStates };
      delete nextStates[agentId];
    }
  } else {
    const cur = activeStates[agentId];
    const sameMessage = !st.messageId || !cur?.messageId || st.messageId === cur.messageId;
    nextStates = {
      ...activeStates,
      [agentId]: {
        agentId,
        messageId: st.messageId ?? cur?.messageId,
        activity: cur?.activity,
        startedAt: sameMessage ? (cur?.startedAt ?? st.startedAt) : (st.startedAt ?? cur?.startedAt),
        lastEventAt: sameMessage ? pickLaterTimestamp(cur?.lastEventAt, st.lastEventAt) : (st.lastEventAt ?? cur?.lastEventAt),
      },
    };
  }
  return { activeAgents: nextAgents, activeStates: nextStates };
}

export function reconcileTopicActiveAgentsSnapshot(
  snapAgents: string[],
  snapStates: Record<string, ActiveAgentState>,
  buffered: MobileBufferedAgentEvent[],
): { activeAgents: string[]; activeStates: Record<string, ActiveAgentState> } {
  let activeAgents = [...snapAgents];
  let activeStates: Record<string, ActiveAgentState> = { ...snapStates };
  for (const ev of buffered) {
    if (ev.type === "agent_status") {
      const next = applyMobileAgentStatusChange(activeAgents, activeStates, ev.status);
      activeAgents = next.activeAgents;
      activeStates = next.activeStates;
    } else {
      activeStates = touchActiveAgentEvent(activeStates, ev.agentId, ev.timestamp, ev.messageId);
    }
  }
  return { activeAgents, activeStates };
}

export function reconcileTopicQueueSnapshot(
  snapQueue: TopicQueueSnapshot | null,
  bufferedQueue: TopicQueueSnapshot | null,
): TopicQueueSnapshot | null {
  if (!bufferedQueue) return snapQueue;
  if (!snapQueue) return bufferedQueue;
  if (bufferedQueue.topicId !== snapQueue.topicId) return snapQueue;
  return bufferedQueue.revision >= snapQueue.revision ? bufferedQueue : snapQueue;
}

export function mergeMonotonicTopicQueue(
  prev: TopicQueueSnapshot | null,
  next: TopicQueueSnapshot | null,
): TopicQueueSnapshot | null {
  if (!next) return null;
  if (!prev || prev.topicId !== next.topicId) return next;
  if (prev.revision > next.revision) return prev;
  if (
    prev.revision === next.revision &&
    prev.paused === next.paused &&
    (prev.pauseReason ?? "") === (next.pauseReason ?? "") &&
    prev.items.length === next.items.length &&
    prev.activeAgentIds.length === next.activeAgentIds.length
  ) {
    return prev;
  }
  return next;
}

export function reconcileTopicApprovalsSnapshot(
  snapApprovals: Approval[],
  bufferedApprovals: Approval[],
): Record<string, Approval> {
  const map: Record<string, Approval> = {};
  for (const a of snapApprovals) {
    map[a.id] = a;
  }
  for (const a of bufferedApprovals) {
    const existing = map[a.id];
    if (!existing || (a.updatedAt || "") >= (existing.updatedAt || "")) {
      map[a.id] = a;
    }
  }
  return map;
}

export function reconcileHostTopicsSnapshot(
  snapTopics: Topic[],
  bufferedUpdates: Map<string, Topic>,
  bufferedDeletes: Set<string>,
): Topic[] {
  const out = snapTopics.filter((t) => !bufferedDeletes.has(t.id));
  const indexById = new Map(out.map((t, idx) => [t.id, idx]));
  const added: Topic[] = [];
  for (const updated of bufferedUpdates.values()) {
    if (bufferedDeletes.has(updated.id)) continue;
    const idx = indexById.get(updated.id);
    if (idx === undefined) {
      added.push(updated);
      continue;
    }
    if (!isTopicSnapshotStale(out[idx], updated)) {
      out[idx] = updated;
    }
  }
  return added.length > 0 ? [...added.reverse(), ...out] : out;
}
