import {
  isAgentReady,
  type Agent,
  type CatCafePreset,
  type Message,
  type RoutingDecision,
  type Topic,
} from "./api.ts";
import {
  buildMentionAliasTable,
  findInlineTokensInText,
} from "./composerHighlight.ts";
import { isGroupHumanAgent } from "./groupMentions.ts";
import { tr } from "./i18n.ts";
import { getCached, setCached, VIEW_CACHE_KEYS } from "./viewCache.ts";

export interface RoutingPreviewSummary {
  kind: "explicit" | "steer" | "fallback" | "empty";
  targets: Agent[];
  steered: boolean;
  allSelected: boolean;
  mode: "execute" | "ideate";
  shortTag: string;
  tooltip: string;
}

export interface TopicRoutingPreviewInput {
  text: string;
  agents: readonly Agent[];
  leadAgentId?: string;
  preferredAgentIds?: readonly string[];
  participantAgentIds?: readonly string[];
  messages?: readonly Pick<Message, "channel" | "senderType" | "agentId" | "content" | "status">[];
  activeAgents?: readonly string[];
  presets?: readonly CatCafePreset[];
}

const TOPIC_GROUP_TOKENS = new Set(["topic", "thread", "本帖", "本话题"]);

function parseExplicitMentions(
  text: string,
  table: ReturnType<typeof buildMentionAliasTable>,
  availSet: ReadonlySet<string>,
  availOrder: readonly string[],
  participants: readonly string[],
): {
  matched: string[];
  ideateTag: boolean;
  executeTag: boolean;
  critiqueTag: boolean;
} {
  const tokens = findInlineTokensInText(text, table, { maskCode: true });
  const matched: string[] = [];
  const added = new Set<string>();
  const add = (id: string) => {
    if (availSet.has(id) && !added.has(id)) {
      added.add(id);
      matched.push(id);
    }
  };

  let ideateTag = false;
  let executeTag = false;
  let critiqueTag = false;

  for (const tok of tokens) {
    if (tok.kind === "group") {
      const groupName = text.slice(tok.start + 1, tok.end).toLowerCase();
      const pool =
        TOPIC_GROUP_TOKENS.has(groupName) && participants.length > 0
          ? participants
          : availOrder;
      for (const id of pool) add(id);
    } else if (tok.kind === "mention" && tok.agent) {
      add(tok.agent.id);
    } else if (tok.kind === "mode") {
      const modeName = text.slice(tok.start + 1, tok.end).toLowerCase();
      if (modeName === "ideate") ideateTag = true;
      else if (modeName === "execute") executeTag = true;
      else if (modeName === "critique") critiqueTag = true;
    }
  }

  return { matched, ideateTag, executeTag, critiqueTag };
}

function resolveFallbackRoutingTarget(params: {
  ideateTag: boolean;
  leadAgentId: string;
  validPreferred: string[];
  participantAgentIds: readonly string[];
  messages: readonly Pick<Message, "channel" | "senderType" | "content" | "status" | "agentId">[];
  table: ReturnType<typeof buildMentionAliasTable>;
  availSet: Set<string>;
  availOrder: string[];
  participants: string[];
}): { targetAgentIds: string[]; reason: string } {
  const { ideateTag, leadAgentId, validPreferred, participantAgentIds, messages, table, availSet, availOrder, participants } = params;

  if (ideateTag && validPreferred.length > 1) {
    return { targetAgentIds: validPreferred, reason: "按 #ideate 并行交给偏好成员" };
  }
  const trimmedLead = leadAgentId.trim();
  if (trimmedLead && availSet.has(trimmedLead)) {
    return { targetAgentIds: [trimmedLead], reason: "默认交给话题统筹" };
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.channel === "dm" || m.senderType !== "user") continue;
    const prev = parseExplicitMentions(m.content, table, availSet, availOrder, participants).matched;
    const hit = prev.find((id) => availSet.has(id));
    if (hit) return { targetAgentIds: [hit], reason: "沿用上次 @ 的首位成员" };
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.channel === "dm") continue;
    if (m.senderType === "agent" && m.status === "complete" && m.agentId && availSet.has(m.agentId)) {
      return { targetAgentIds: [m.agentId], reason: "沿用最近回复的成员" };
    }
  }
  if (messages.length === 0) {
    for (let i = participantAgentIds.length - 1; i >= 0; i--) {
      const id = participantAgentIds[i]?.trim();
      if (id && availSet.has(id)) return { targetAgentIds: [id], reason: "沿用最近回复的成员" };
    }
  }
  if (validPreferred.length > 0) return { targetAgentIds: [validPreferred[0]], reason: "默认交给话题偏好成员" };
  if (availOrder.length > 0) return { targetAgentIds: [availOrder[0]], reason: "默认交给可用成员" };
  return { targetAgentIds: [], reason: "" };
}

/**
 * Mirrors internal/engine/engine.go PreviewRouting + ResolveExplicitOrFallbackRouting synchronously
 * so switching topics renders the exact target on frame 1 with zero empty-pill flicker.
 */
export function computeTopicRoutingPreview(
  input: TopicRoutingPreviewInput,
): RoutingDecision {
  const {
    text,
    agents,
    leadAgentId = "",
    preferredAgentIds = [],
    participantAgentIds = [],
    messages = [],
    activeAgents = [],
    presets = [],
  } = input;

  const availAgents = agents.filter((a) => isAgentReady(a));
  const availOrder = availAgents.map((a) => a.id);
  const availSet = new Set(availOrder);
  const healthyOrder = availAgents.filter((a) => !a.quotaExhausted).map((a) => a.id);
  const healthySet = new Set(healthyOrder);
  const table = buildMentionAliasTable(availAgents, presets);

  const validPreferred: string[] = [];
  const preferredSeen = new Set<string>();
  for (const id of preferredAgentIds) {
    if (availSet.has(id) && !preferredSeen.has(id)) {
      preferredSeen.add(id);
      validPreferred.push(id);
    }
  }
  const healthyPreferred = validPreferred.filter((id) => healthySet.has(id));

  const participants: string[] = [];
  const partSet = new Set<string>();
  const addPart = (id: string | undefined) => {
    const clean = (id ?? "").trim();
    if (clean && availSet.has(clean) && !partSet.has(clean)) {
      partSet.add(clean);
      participants.push(clean);
    }
  };
  for (const id of validPreferred) addPart(id);
  for (const m of messages) {
    if (m.channel !== "dm" && m.senderType === "agent" && m.agentId) addPart(m.agentId);
  }
  if (messages.length === 0) {
    for (const id of participantAgentIds) addPart(id);
  }

  const { matched, ideateTag, executeTag, critiqueTag } = parseExplicitMentions(
    text, table, availSet, availOrder, participants,
  );

  const activeOrdered: string[] = [];
  const activeSet = new Set<string>();
  for (const rawId of activeAgents) {
    const id = rawId.trim();
    if (id && !activeSet.has(id)) {
      activeSet.add(id);
      activeOrdered.push(id);
    }
  }

  const explicit = matched.length > 0;
  let targetAgentIds = matched;
  let layer = "layer1_explicit";
  let reason = "";

  if (!explicit) {
    if (activeOrdered.length > 0) {
      targetAgentIds = activeOrdered;
      layer = "layer1_steer";
      reason = "将实时插话给正在干活的成员";
    } else {
      layer = "fallback";
      const useHealthy = healthySet.size > 0;
      const fb = resolveFallbackRoutingTarget({
        ideateTag,
        leadAgentId,
        validPreferred: useHealthy ? healthyPreferred : validPreferred,
        participantAgentIds,
        messages,
        table,
        availSet: useHealthy ? healthySet : availSet,
        availOrder: useHealthy ? healthyOrder : availOrder,
        participants,
      });
      targetAgentIds = fb.targetAgentIds;
      reason = fb.reason;
    }
  }

  let mode: "execute" | "ideate" = "execute";
  if (layer === "layer1_steer" || ideateTag || (!executeTag && targetAgentIds.length >= 2)) {
    mode = "ideate";
  }

  const steeredAgentIds = targetAgentIds.filter((id) => activeSet.has(id));
  return {
    targetAgentIds,
    steeredAgentIds: steeredAgentIds.length > 0 ? steeredAgentIds : undefined,
    mode,
    critique: critiqueTag,
    explicit,
    layer,
    reason,
  };
}

/**
 * Mirrors internal/engine/mention.go ResolveExplicitOrFallbackRouting for a new-topic draft
 * (before a topicId exists on the backend), sharing the exact same single-source-of-truth
 * mention parser (`buildMentionAliasTable` + `findInlineTokensInText`) used by composer highlighting.
 */
export function computeDraftRoutingPreview(
  text: string,
  agents: Agent[],
  leadAgentId = "",
  presets: readonly CatCafePreset[] = [],
): RoutingDecision {
  return computeTopicRoutingPreview({
    text,
    agents,
    leadAgentId,
    presets,
  });
}

function sameStringList(a?: readonly string[], b?: readonly string[]): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

export function sameRoutingDecision(
  a: RoutingDecision | null | undefined,
  b: RoutingDecision | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.explicit === b.explicit &&
    a.mode === b.mode &&
    Boolean(a.critique) === Boolean(b.critique) &&
    (a.layer ?? "") === (b.layer ?? "") &&
    (a.reason ?? "") === (b.reason ?? "") &&
    sameStringList(a.targetAgentIds, b.targetAgentIds) &&
    sameStringList(a.steeredAgentIds, b.steeredAgentIds)
  );
}

export type TopicRoutingMeta = Pick<
  Topic,
  "leadAgentId" | "preferredAgentIds" | "participantAgentIds"
>;

function fallbackShortTag(reason: string | undefined, targetCount: number): string {
  const r = (reason ?? "").trim();
  if (r.includes("统筹") || /\blead\b/i.test(r)) return tr("统筹", "Lead");
  // Keep the history-based selection reason in the tooltip only.
  if (r.includes("上次") || r.includes("最近") || /\b(last|recent)\b/i.test(r)) return "";
  if (r.includes("#ideate") || targetCount >= 2) return tr("并行", "Parallel");
  return tr("默认", "Default");
}

function localizeRoutingReason(reason: string): string {
  switch (reason) {
    case "将实时插话给正在干活的成员":
      return tr("将实时插话给正在干活的成员", "Will steer active member(s) live");
    case "按 #ideate 并行交给偏好成员":
      return tr("按 #ideate 并行交给偏好成员", "Parallel to preferred members (#ideate)");
    case "默认交给话题统筹":
      return tr("默认交给话题统筹", "Default to topic lead");
    case "沿用上次 @ 的首位成员":
      return tr("沿用上次 @ 的首位成员", "Last @-mentioned member");
    case "沿用最近回复的成员":
      return tr("沿用最近回复的成员", "Most recent responder");
    case "默认交给话题偏好成员":
      return tr("默认交给话题偏好成员", "Preferred topic member");
    case "默认交给可用成员":
      return tr("默认交给可用成员", "First available member");
    default:
      return reason;
  }
}

export function summarizeRoutingPreview(
  preview: RoutingDecision | null | undefined,
  agents: Agent[],
): RoutingPreviewSummary {
  if (!preview) {
    return {
      kind: "empty",
      targets: [],
      steered: false,
      allSelected: false,
      mode: "execute",
      shortTag: "",
      tooltip: tr("选择要呼叫的成员", "Choose members to call"),
    };
  }

  const availAgents = agents.filter((a) => isAgentReady(a));
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const targets = (preview.targetAgentIds ?? [])
    .map((id) => agentMap.get(id))
    .filter((a): a is Agent => Boolean(a));
  const steered = (preview.steeredAgentIds?.length ?? 0) > 0;
  const mode: "execute" | "ideate" = preview.mode === "ideate" ? "ideate" : "execute";
  const allSelected =
    preview.explicit && availAgents.length > 1 && targets.length === availAgents.length;
  const names = targets.map((a) => a.displayName).join(tr("、", ", "));
  const steerTooltip = tr(`实时插话给 ${names}`, `Steer ${names} live`);

  if (preview.explicit && targets.length > 0) {
    let shortTag = "";
    if (steered) {
      shortTag = tr("插话", "Steer");
    } else if (targets.length >= 2) {
      shortTag = mode === "execute" ? tr("串行", "Serial") : tr("并行", "Parallel");
    }
    const modeLabel = mode === "execute" ? tr("串行", "serial") : tr("并行", "parallel");
    return {
      kind: "explicit",
      targets,
      steered,
      allSelected,
      mode,
      shortTag,
      tooltip: steered
        ? steerTooltip
        : targets.length >= 2
          ? tr(`${names}（${modeLabel}）`, `${names} (${modeLabel})`)
          : "",
    };
  }

  if (preview.layer === "layer1_steer" && targets.length > 0) {
    return {
      kind: "steer",
      targets,
      steered: true,
      allSelected: false,
      mode,
      shortTag: "",
      tooltip: steerTooltip,
    };
  }

  if (targets.length > 0) {
    const shortTag = fallbackShortTag(preview.reason, targets.length);
    return {
      kind: "fallback",
      targets,
      steered: false,
      allSelected: false,
      mode,
      shortTag,
      // The trigger already shows a single name and its tag; an empty tag means history-based.
      tooltip: targets.length >= 2 ? names : shortTag ? "" : localizeRoutingReason(preview.reason?.trim() ?? ""),
    };
  }

  return {
    kind: "empty",
    targets: [],
    steered: false,
    allSelected: false,
    mode,
    shortTag: "",
    tooltip: preview.reason ? localizeRoutingReason(preview.reason) : tr("选择要呼叫的成员", "Choose members to call"),
  };
}

/**
 * Tooltip for the recipient trigger. Routing only covers cats, so a group draft that also names
 * people lists the draft's own selection instead.
 */
export function resolveRecipientTooltip({
  summary,
  isCatGroup,
  mentionedAll,
  selectedAgents,
  nameClipped,
}: {
  summary: RoutingPreviewSummary;
  isCatGroup: boolean;
  mentionedAll: boolean;
  selectedAgents: Agent[];
  nameClipped: boolean;
}): string {
  const namesPeople = isCatGroup && (mentionedAll || selectedAgents.some((a) => isGroupHumanAgent(a)));
  if (summary.kind !== "empty" && !namesPeople) {
    const name = summary.targets[0]?.displayName ?? "";
    if (!nameClipped || summary.tooltip.includes(name)) return summary.tooltip;
    return summary.tooltip ? `${name}\n${summary.tooltip}` : name;
  }
  const cats = selectedAgents.filter((a) => !isGroupHumanAgent(a));
  if (mentionedAll && (!isCatGroup || cats.length === 0)) return tr("已选全体成员", "All members selected");
  const names = (mentionedAll ? cats : selectedAgents).map((a) => a.displayName);
  if (mentionedAll) names.unshift(tr("所有人", "Everyone"));
  if (names.length === 0) return tr("选择要呼叫的成员", "Mention members");
  return tr(`已选：${names.join("、")}`, `Selected: ${names.join(", ")}`);
}

export type RemoteRoutingPreviewPlan =
  | { skip: true; delayMs: 0 }
  | { skip: false; delayMs: number; topicId: string };

/**
 * Decides whether a remote routing preview should fire and how long to debounce it.
 * Cat-group topics resolve routing locally from mentioned members, so they never call the API.
 * Topic switches and refresh-key changes fire immediately (0ms); typing is debounced 150ms.
 */
export function planRemoteRoutingPreview(args: {
  variant: "chat" | "draft";
  topicId?: string;
  isCatGroup: boolean;
  draftText: string;
  topicChanged: boolean;
  keyChanged: boolean;
}): RemoteRoutingPreviewPlan {
  if (args.variant !== "chat" || !args.topicId || args.isCatGroup) {
    return { skip: true, delayMs: 0 };
  }
  const immediate = args.topicChanged || args.keyChanged || args.draftText.trim() === "";
  return {
    skip: false,
    delayMs: immediate ? 0 : 150,
    topicId: args.topicId,
  };
}

export interface RoutingPreviewRequestSnapshot {
  topicId: string;
  draftText: string;
  refreshKey: string;
}

interface ConfirmedFallback {
  refreshKey: string;
  leadAgentId: string;
  fromEmptyDraft: boolean;
  targetAgentIds: string[];
  reason?: string;
}

function isSingleFallback(decision: RoutingDecision | null): decision is RoutingDecision {
  return decision?.layer === "fallback" && !decision.explicit && decision.targetAgentIds.length === 1;
}

// Only the server sees mentions outside the loaded page. Keep its default
// across edits, including an explicit mention that is subsequently removed.
export function rememberRoutingFallback(
  { topicId, draftText, refreshKey }: RoutingPreviewRequestSnapshot,
  leadAgentId: string,
  decision: RoutingDecision,
): void {
  if (!isSingleFallback(decision)) return;
  const { targetAgentIds, reason } = decision;
  const prefix = VIEW_CACHE_KEYS.topicRoutingPreviewPrefix;
  setCached<ConfirmedFallback>(
    prefix + topicId,
    { refreshKey, leadAgentId, fromEmptyDraft: draftText === "", targetAgentIds, reason },
    { bucketPrefix: prefix, maxBucketEntries: 24 },
  );
}

export function resolvePendingRoutingPreview(
  local: RoutingDecision | null,
  request: RoutingPreviewRequestSnapshot,
  leadAgentId: string,
  messagesCount: number,
): RoutingDecision | null {
  if (!isSingleFallback(local)) return local;
  const cached = getCached<ConfirmedFallback>(VIEW_CACHE_KEYS.topicRoutingPreviewPrefix + request.topicId);
  if (!cached || cached.leadAgentId !== leadAgentId) return local;
  // Preserve the first paint on topic switch while history is still loading.
  const initial = messagesCount === 0 && request.draftText === "" && cached.fromEmptyDraft;
  if (!initial && cached.refreshKey !== request.refreshKey) return local;
  // Mode and critique come from the current draft, even during the debounce.
  return { ...local, targetAgentIds: cached.targetAgentIds, reason: cached.reason };
}

export interface RoutingPreviewRunOptions {
  variant: "chat" | "draft";
  topicId?: string;
  isCatGroup: boolean;
  draftText: string;
  refreshKey: string;
  fetchPreview: (
    topicId: string,
    content: string,
    signal?: AbortSignal,
  ) => Promise<RoutingDecision>;
  onDecision: (request: RoutingPreviewRequestSnapshot, decision: RoutingDecision) => void;
  onSkip?: () => void;
  schedule?: (callback: () => void, delayMs: number) => number;
  cancelSchedule?: (id: number) => void;
}

export interface RoutingPreviewScheduler {
  /**
   * Plans and starts the preview request for one draft state (one effect run).
   * Returns a cleanup that clears the pending timer and aborts the in-flight request, so
   * stale previews from a previous draft/topic/unmount never occupy a browser connection.
   */
  run(options: RoutingPreviewRunOptions): () => void;
}

function defaultSchedulePreview(callback: () => void, delayMs: number): number {
  return globalThis.setTimeout(callback, delayMs) as unknown as number;
}

function defaultCancelPreviewSchedule(id: number): void {
  globalThis.clearTimeout(id);
}

/**
 * Stateful scheduler used by the composer routing preview effect: tracks the last topic and
 * refresh key to choose debounce vs immediate, and owns the AbortController for each request.
 */
export function createRoutingPreviewScheduler(): RoutingPreviewScheduler {
  let lastTopicId: string | undefined;
  let lastRefreshKey = "";

  return {
    run(options) {
      const topicChanged = lastTopicId !== options.topicId;
      const keyChanged = lastRefreshKey !== options.refreshKey;
      const plan = planRemoteRoutingPreview({
        variant: options.variant,
        topicId: options.topicId,
        isCatGroup: options.isCatGroup,
        draftText: options.draftText,
        topicChanged,
        keyChanged,
      });
      if (plan.skip) {
        lastTopicId = undefined;
        options.onSkip?.();
        return () => {};
      }
      const { topicId } = plan;
      const { draftText, refreshKey } = options;
      lastTopicId = topicId;
      lastRefreshKey = refreshKey;
      const schedule = options.schedule ?? defaultSchedulePreview;
      const cancelSchedule = options.cancelSchedule ?? defaultCancelPreviewSchedule;
      let cancelled = false;
      let controller: AbortController | null = null;
      const timer = schedule(() => {
        if (cancelled) return;
        controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        void options
          .fetchPreview(topicId, draftText, controller?.signal)
          .then((decision) => {
            if (cancelled) return;
            options.onDecision({ topicId, draftText, refreshKey }, decision);
          })
          .catch(() => {});
      }, plan.delayMs);
      return () => {
        cancelled = true;
        cancelSchedule(timer);
        controller?.abort();
      };
    },
  };
}
