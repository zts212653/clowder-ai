import type { Agent, Message, TopicSpeaker } from "./api/topicsTypes";

export type FinderSenderFilter =
  | { kind: "all" }
  | { kind: "user" }
  | { kind: "agent"; agentId: string };

export interface FinderSenderChip {
  key: string;
  filter: FinderSenderFilter;
  label: string;
  agent?: Agent;
  fallbackName?: string;
  isLead?: boolean;
  isRemoved?: boolean;
}

export function buildFinderSenderChips(input: {
  leadAgentId?: string;
  preferredAgentIds?: readonly string[];
  participantAgentIds?: readonly string[];
  agents: readonly Agent[];
  speakers?: readonly TopicSpeaker[];
  labelAll: string;
  labelMe: string;
}): FinderSenderChip[] {
  const { leadAgentId = "", preferredAgentIds = [], participantAgentIds = [], agents, speakers = [], labelAll, labelMe } = input;
  const chips: FinderSenderChip[] = [
    { key: "all", filter: { kind: "all" }, label: labelAll },
    { key: "user", filter: { kind: "user" }, label: labelMe },
  ];
  const agentById = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const speakerById = new Map(speakers.filter((s) => s.agentId).map((s) => [s.agentId, s]));
  const seen = new Set<string>();
  const push = (rawId: string, isLead: boolean) => {
    const agentId = rawId.trim();
    if (!agentId || seen.has(agentId)) return;
    seen.add(agentId);
    const live = agentById.get(agentId);
    const sp = speakerById.get(agentId);
    chips.push({
      key: `agent:${agentId}`,
      filter: { kind: "agent", agentId },
      label: live?.displayName || live?.name || sp?.senderName || agentId,
      agent: live,
      fallbackName: sp?.senderName || agentId,
      isLead: isLead || undefined,
      isRemoved: !live || undefined,
    });
  };
  if (leadAgentId.trim()) push(leadAgentId, true);
  for (const sp of speakers) push(sp.agentId, false);
  for (const id of preferredAgentIds) push(id, false);
  for (const id of participantAgentIds) push(id, false);
  return chips;
}

export const isSameSenderFilter = (a: FinderSenderFilter, b: FinderSenderFilter) =>
  a.kind === b.kind && (a.kind !== "agent" || (b.kind === "agent" && a.agentId === b.agentId));

export const isMessageLoadedInTimeline = (messages: readonly Message[], messageId: string) =>
  Boolean(messageId) && messages.some((m) => m.id === messageId);

export function formatFinderDayGroup(iso: string, now: Date, localeTag: string, labels: { today: string; yesterday: string }): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (dt: Date) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return labels.today;
  if (diff === 1) return labels.yesterday;
  return d.toLocaleDateString(localeTag, d.getFullYear() === now.getFullYear() ? { month: "numeric", day: "numeric" } : { year: "numeric", month: "numeric", day: "numeric" });
}

export function formatFinderClock(iso: string, localeTag: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(localeTag, { hour: "2-digit", minute: "2-digit" });
}
