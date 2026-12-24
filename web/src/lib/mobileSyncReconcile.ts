import { touchActiveAgentEvent } from "./agentSilence.ts";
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
): { merged: Message[]; keptOlder: boolean } {
  if (!preserveOlder || reconciledLatest.length === 0) {
    return { merged: reconciledLatest, keptOlder: false };
  }
  const windowMsgs = rawSnapshot && rawSnapshot.length > 0 ? rawSnapshot : reconciledLatest;
  const oldestSnapshotSeq = windowMsgs[0]?.seq ?? 0;
  if (oldestSnapshotSeq <= 1) {
    return { merged: reconciledLatest, keptOlder: false };
  }
  const sameTopicPrev = baselinePrev.filter((m) => m.topicId === tid);
  if (sameTopicPrev.length === 0) {
    return { merged: reconciledLatest, keptOlder: false };
  }
  const prevMaxSeq = sameTopicPrev[sameTopicPrev.length - 1]?.seq ?? 0;
  if (prevMaxSeq < oldestSnapshotSeq) {
    return { merged: reconciledLatest, keptOlder: false };
  }
  const seen = new Set(reconciledLatest.map((m) => m.id));
  const retainedOlder = sameTopicPrev.filter(
    (m) => m.seq < oldestSnapshotSeq && !seen.has(m.id),
  );
  if (retainedOlder.length === 0) {
    return { merged: reconciledLatest, keptOlder: false };
  }
  if (retainedOlder.some((m) => m.status === "streaming")) {
    return { merged: reconciledLatest, keptOlder: false };
  }
  return { merged: [...retainedOlder, ...reconciledLatest], keptOlder: true };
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
    nextStates = {
      ...activeStates,
      [agentId]: {
        agentId,
        messageId: st.messageId ?? cur?.messageId,
        activity: cur?.activity,
        startedAt: st.startedAt ?? cur?.startedAt,
        lastEventAt: st.lastEventAt ?? cur?.lastEventAt,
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
  return bufferedQueue.revision >= snapQueue.revision ? bufferedQueue : snapQueue;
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
