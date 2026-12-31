import { compareActivityTimestampsAsc, isHiddenSubtopic } from "./topicFilter.ts";
import type { Approval, Message, Topic } from "./api";
import { isGroupTopic } from "./api/groups.ts";
import { isFriendTopic } from "./api/topicsTypes.ts";
import { tr } from "./i18n.ts";
import { getTopicDisplayTitle } from "./topicTitle.ts";

export interface InboxPendingEntry {
  key: string;
  kind: "action" | "decision" | "ping" | "error";
  topicId: string;
  topicTitle: string;
  topicMuted?: boolean;
  focusMessageId?: string;
  agentId?: string;
  title: string;
  badgeLabel: string;
  timestamp: string;
  approval?: Approval;
  topic?: Topic;
}

export function isApprovalSnapshotStale(
  existing: Approval | undefined,
  incoming: Approval,
): boolean {
  if (!existing) return false;
  const cmp = compareActivityTimestampsAsc(incoming.updatedAt || "", existing.updatedAt || "");
  return cmp < 0 || (cmp === 0 && existing.status !== "pending" && incoming.status === "pending");
}

export interface InboxApprovalsState {
  pending: Approval[];
  handled: Approval[];
}

export function applyApprovalUpdate(
  state: InboxApprovalsState,
  incoming: Approval,
): InboxApprovalsState {
  const existing =
    state.pending.find((item) => item.id === incoming.id) ??
    state.handled.find((item) => item.id === incoming.id);
  if (isApprovalSnapshotStale(existing, incoming)) return state;
  if (incoming.status === "pending") {
    return {
      pending: [incoming, ...state.pending.filter((item) => item.id !== incoming.id)],
      handled: state.handled.filter((item) => item.id !== incoming.id),
    };
  }
  return {
    pending: state.pending.filter((item) => item.id !== incoming.id),
    handled: [incoming, ...state.handled.filter((item) => item.id !== incoming.id)].slice(0, 100),
  };
}

export function reconcileInboxApprovals(
  snapPending: Approval[],
  snapHandled: Approval[],
  buffered: Iterable<Approval>,
): InboxApprovalsState {
  let state: InboxApprovalsState = { pending: snapPending, handled: snapHandled };
  for (const a of buffered) state = applyApprovalUpdate(state, a);
  return state;
}

/**
 * Merges pending structured approvals with non-archived, non-group `needs_reply` / `error` topics.
 * Cat-group attention (`@me` pings / errors) stays in the sidebar Cat Groups section rather than
 * cluttering Inbox, while structured `approve` / `ask` cards raised inside a group still surface
 * via `pendingApprovals`.
 * Topics that already have a pending approval are not duplicated as generic `ping` rows,
 * while explicit `error` topics always remain surfaced.
 */
export function buildInboxPendingEntries(
  pendingApprovals: Approval[],
  topics: Topic[],
): InboxPendingEntry[] {
  const entries: InboxPendingEntry[] = [];
  const topicsWithPendingApprovals = new Set<string>();
  const topicById = new Map(topics.map((tp) => [tp.id, tp]));

  for (const a of pendingApprovals) {
    if (a.status !== "pending") continue;
    topicsWithPendingApprovals.add(a.topicId);
    const topic = topicById.get(a.topicId);
    entries.push({
      key: `apr:${a.id}`,
      kind: a.kind === "decision" ? "decision" : "action",
      topicId: a.topicId,
      topicTitle: a.topicTitle || tr("未命名话题", "Untitled topic"),
      topicMuted: topic ? Boolean(topic.muted) : Boolean(a.topicMuted),
      focusMessageId: a.cardMessageId || a.sourceMessageId || undefined,
      agentId: a.agentId || undefined,
      title: a.title,
      badgeLabel:
        a.actionLabel ||
        (a.kind === "decision" ? tr("方案拍板", "Decision") : tr("系统审批", "Approval")),
      timestamp: a.createdAt,
      approval: a,
    });
  }

  for (const tp of topics) {
    if (isHiddenSubtopic(tp) || tp.archived || tp.muted || isGroupTopic(tp) || isFriendTopic(tp)) continue;
    if (tp.status === "error") {
      entries.push({
        key: `err:${tp.id}`,
        kind: "error",
        topicId: tp.id,
        topicTitle: getTopicDisplayTitle(tp.title),
        focusMessageId: tp.attentionMessageId || undefined,
        agentId: tp.attentionAgentId || undefined,
        title:
          tp.statusNote || tp.needsReplyNote || tr("话题运行异常，需要处理", "Topic error needs attention"),
        badgeLabel: tr("出错", "Error"),
        timestamp: tp.attentionAt || tp.updatedAt,
        topic: tp,
      });
    } else if (tp.status === "needs_reply" && !topicsWithPendingApprovals.has(tp.id)) {
      entries.push({
        key: `ping:${tp.id}`,
        kind: "ping",
        topicId: tp.id,
        topicTitle: getTopicDisplayTitle(tp.title),
        focusMessageId: tp.attentionMessageId || undefined,
        agentId: tp.attentionAgentId || tp.leadAgentId || undefined,
        title: tp.needsReplyNote || tp.statusNote || tr("需要你回复", "Needs your reply"),
        badgeLabel: tr("@ 我", "@ Me"),
        timestamp: tp.updatedAt,
        topic: tp,
      });
    }
  }

  entries.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));
  return entries;
}

/**
 * Resolves ordered, deduplicated message IDs that explain why a topic currently
 * needs user attention (pending approval/decision cards, @me ping, error, or
 * notify event). Shared across desktop topbar, mobile header, and notifications.
 */
export function resolveTopicAttentionTargets(
  topic: Topic | null | undefined,
  pendingApprovals: readonly Approval[],
  messages?: readonly Message[],
): string[] {
  if (!topic || topic.archived) return [];
  const targets: string[] = [];
  const seen = new Set<string>();
  const push = (id?: string | null) => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    targets.push(trimmed);
  };

  if (topic.status === "error") {
    if (topic.attentionAt && !topic.attentionMessageId?.trim()) return targets;
    push(topic.attentionMessageId);
    if (messages) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m.channel !== "dm" && (m.status === "error" || m.status === "interrupted")) {
          push(m.id);
        }
      }
    }
    return targets;
  }

  const topicPending = pendingApprovals
    .filter((a) => a.status === "pending" && a.topicId === topic.id)
    .slice()
    .sort((a, b) => Date.parse(b.createdAt || "") - Date.parse(a.createdAt || ""));
  for (const a of topicPending) {
    push(a.cardMessageId || a.sourceMessageId);
  }
  push(topic.attentionMessageId);

  if (targets.length === 0 && messages && (topic.status === "needs_reply" || Boolean(topic.needsReplyNote))) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.channel === "dm") continue;
      if (m.pingReason || m.status === "interrupted" || (m.senderType === "event" && m.routingNote)) {
        push(m.id);
        break;
      }
    }
    if (targets.length === 0) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m.channel !== "dm" && m.senderType !== "user") {
          push(m.id);
          break;
        }
      }
    }
  }
  return targets;
}

export function resolveTopicPrimaryAttentionMessageId(
  topic: Topic | null | undefined,
  pendingApprovals: readonly Approval[],
  messages?: readonly Message[],
): string | undefined {
  return resolveTopicAttentionTargets(topic, pendingApprovals, messages)[0];
}

export interface DisplayUnreadProjectionOptions {
  /**
   * Currently visible & focused chat topic ID; plain unread messages and social
   * `@me` attention on this topic are suppressed while actively viewed (unless
   * explicitly marked unread by the user).
   */
  activeViewedTopicId?: string | null;
  /** Topic explicitly marked unread by the user; always retains unread >= 1. */
  manuallyUnreadTopicId?: string | null;
}

export interface UnreadBadgeOptions extends DisplayUnreadProjectionOptions {
  /**
   * Optional set of topic IDs already surfaced via a separate indicator (such as
   * the desktop tray friend/group avatar alert) that should be omitted from the
   * numeric badge count.
   */
  excludeTopicIds?: ReadonlySet<string> | null;
}

/**
 * Single upstream projection of effective display unread/attention state shared
 * across sidebar rows, social chat lists, numeric badges, and desktop tray alerts.
 */
export function resolveEffectiveTopicForDisplay(
  tp: Topic,
  opts?: DisplayUnreadProjectionOptions,
): Topic {
  const isManual = Boolean(opts?.manuallyUnreadTopicId && tp.id === opts.manuallyUnreadTopicId);
  if (isManual) {
    return (tp.unreadCount ?? 0) >= 1 ? tp : { ...tp, unreadCount: 1 };
  }
  const isViewed = Boolean(opts?.activeViewedTopicId && tp.id === opts.activeViewedTopicId);
  if (!isViewed) return tp;
  const clearUnread = (tp.unreadCount ?? 0) > 0;
  const clearSocialAttn = (isGroupTopic(tp) || isFriendTopic(tp)) && tp.status === "needs_reply";
  if (!clearUnread && !clearSocialAttn) return tp;
  return {
    ...tp,
    unreadCount: 0,
    ...(clearSocialAttn ? { status: "idle" as const, needsReplyNote: "" } : {}),
  };
}

export function projectTopicsForDisplay(
  topics: readonly Topic[],
  opts?: DisplayUnreadProjectionOptions,
): Topic[] {
  let changed = false;
  const out = topics.map((tp) => {
    const next = resolveEffectiveTopicForDisplay(tp, opts);
    if (next !== tp) changed = true;
    return next;
  });
  return changed ? out : (topics as Topic[]);
}

/** True when a settled message is an incoming public message that advances the read watermark. */
export function isAutoReadableIncomingMessage(
  m: Pick<Message, "seq" | "status" | "channel" | "senderType">,
): boolean {
  return m.seq > 0 && m.status !== "streaming" && m.channel !== "dm" && m.senderType !== "user";
}

/** Shared desktop/mobile read-watermark calculation over a topic's messages. */
export function resolveTopicReadWatermarks(
  messages: readonly Pick<Message, "seq" | "status" | "channel" | "senderType">[],
): { maxNonStreaming: number; maxIncoming: number } {
  let maxNonStreaming = 0;
  let maxIncoming = 0;
  for (const m of messages) {
    if (m.status === "streaming" || m.seq <= 0) continue;
    if (m.seq > maxNonStreaming) maxNonStreaming = m.seq;
    if (isAutoReadableIncomingMessage(m) && m.seq > maxIncoming) maxIncoming = m.seq;
  }
  return { maxNonStreaming, maxIncoming };
}

export function topicNeedsReadSync(tp: Topic | null | undefined): boolean {
  if (!tp || tp.archived) return false;
  if ((tp.unreadCount ?? 0) > 0) return true;
  return (
    (isGroupTopic(tp) || isFriendTopic(tp)) &&
    (tp.status === "needs_reply" || tp.status === "error" || Boolean((tp.needsReplyNote ?? "").trim()))
  );
}

/**
 * Counts distinct attention-worthy topics for Dock / taskbar / menu-bar / tab
 * unread badges:
 * - all pending inbox items (approvals, decisions, @me pings, errors)
 * - all non-archived topics with unread messages (`unreadCount > 0`)
 * Deduplicated by topic ID so a topic with both unread messages and an inbox
 * item counts once.
 */
export function countUnreadBadgeTopics(
  pendingApprovals: Approval[],
  topics: Topic[],
  opts?: UnreadBadgeOptions,
): number {
  const mutedTopicIds = new Set<string>();
  for (const tp of topics) {
    if (tp.muted) mutedTopicIds.add(tp.id);
  }
  const excluded = opts?.excludeTopicIds ?? null;
  const keys = new Set<string>();
  for (const entry of buildInboxPendingEntries(pendingApprovals, topics)) {
    if (entry.topicMuted || (entry.topicId && mutedTopicIds.has(entry.topicId))) continue;
    keys.add(entry.topicId || entry.key);
  }
  const activeViewed = opts?.activeViewedTopicId ?? null;
  for (const tp of topics) {
    if (tp.archived || tp.muted || isHiddenSubtopic(tp)) continue;
    if (excluded && excluded.has(tp.id)) continue;
    const eff = resolveEffectiveTopicForDisplay(tp, opts);
    const hasUnread = (eff.unreadCount ?? 0) > 0;
    const hasGroupAttention =
      (isGroupTopic(eff) || isFriendTopic(eff)) &&
      (eff.status === "needs_reply" || (eff.status === "error" && eff.id !== activeViewed));
    if (!hasUnread && !hasGroupAttention) continue;
    keys.add(eff.id);
  }
  return keys.size;
}

export function formatDocumentTitleWithBadge(count: number, baseTitle = "Clowder AI"): string {
  const title = baseTitle.trim() || "Clowder AI";
  if (!Number.isFinite(count) || count <= 0) return title;
  const normalized = Math.floor(count);
  const badge = normalized > 99 ? "99+" : String(normalized);
  return `(${badge}) ${title}`;
}

export interface InboxPopoverRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface InboxPopoverPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * Computes fixed-position coordinates for the floating inbox popover anchored
 * to the right of the sidebar "收件箱" button while keeping it inside viewport
 * bounds on narrow or short windows.
 */
export function computeInboxPopoverPosition(
  anchor: InboxPopoverRect | null,
  viewport: { width: number; height: number },
): InboxPopoverPosition {
  const margin = 12;
  const gap = 10;
  const vw = Math.max(320, Math.floor(viewport.width));
  const vh = Math.max(320, Math.floor(viewport.height));
  const width = Math.min(352, Math.max(268, vw - margin * 2));

  const rawLeft = anchor ? anchor.right + gap : 296;
  const left = Math.max(margin, Math.min(rawLeft, vw - width - margin));

  const rawTop = anchor ? anchor.top - 6 : 56;
  const minHeight = Math.min(260, vh - margin * 2);
  const top = Math.max(margin, Math.min(rawTop, vh - minHeight - margin));
  const maxHeight = Math.max(minHeight, Math.min(560, vh - top - 16));

  return {
    top: Math.round(top),
    left: Math.round(left),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}
