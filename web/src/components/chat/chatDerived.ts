import { isAgentReady, type Agent, type DetectedHarness, type Message, type Topic } from "../../lib/api";
import { resolveAgentRuntimeDisplay } from "../../lib/topicEffort";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import type { AgentRuntimeMeta } from "../ChatTimelineContext";

export function buildAgentRuntimeMetaMap(
  agents: Agent[],
  harnesses: DetectedHarness[],
  agentEfforts?: Record<string, string>,
): Map<string, AgentRuntimeMeta> {
  const map = new Map<string, AgentRuntimeMeta>();
  for (const a of agents) {
    const ov = agentEfforts?.[a.id];
    const display = resolveAgentRuntimeDisplay(a, harnesses, ov);
    const formatted = resolveFormattedAgentRuntime(a, harnesses, ov);
    map.set(a.id, {
      line: formatted.fullText,
      modelBadge: display.modelShortLabel,
      effortBadge: display.effortLabel,
      effortTier: display.effortTier,
      effortOverridden: display.effortSource === "topic",
      effortTitle: display.effortTitle,
    });
  }
  return map;
}

export function collectWorkingAgents(
  activeAgents: string[],
  orderedMessages: Message[],
  agentMap: Map<string, Agent>,
): Agent[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const id of activeAgents) add(id);
  for (const m of orderedMessages) {
    if (m.status === "streaming" && m.agentId) add(m.agentId);
  }
  return ids.map((id) => {
    const found = agentMap.get(id);
    if (found) return found;
    const streamMsg = orderedMessages.find((m) => m.status === "streaming" && m.agentId === id);
    return {
      id,
      displayName: streamMsg?.senderName ?? id,
      name: id,
      avatar: "",
      color: "#2383e2",
      adapter: "claude",
      model: "",
      reasoningEffort: "",
      aliases: [],
      available: true,
      createdAt: "",
      updatedAt: "",
    };
  });
}

export function buildRoutingRefreshKey(
  topic: Topic,
  activeAgents: string[],
  messages: Message[],
  agents: Agent[],
): string {
  let lastPublic = `0:${messages.length}`;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.channel !== "dm") {
      lastPublic = `${m.id}:${m.status}:${messages.length}`;
      break;
    }
  }
  return `${topic.leadAgentId}|${(topic.preferredAgentIds ?? []).join(",")}|${activeAgents.join(",")}|${lastPublic}|${agents
    .map((a) => `${a.id}:${isAgentReady(a) ? 1 : 0}:${a.quotaExhausted ? 1 : 0}:${a.name}`)
    .join(",")}`;
}

export function buildSpawnedByMessageMap(allTopics: Topic[], topicId: string): Map<string, Topic[]> {
  const map = new Map<string, Topic[]>();
  for (const t of allTopics) {
    if (t.archived) continue;
    if (t.sourceTopicId === topicId && t.sourceMessageId) {
      const arr = map.get(t.sourceMessageId);
      if (arr) arr.push(t);
      else map.set(t.sourceMessageId, [t]);
    }
  }
  return map;
}

export function findLastStreamingPublicMessage(orderedMessages: Message[]): Message | null {
  for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
    const m = orderedMessages[i];
    if (m.status === "streaming" && m.channel !== "dm") return m;
  }
  return null;
}

export function isEndlessRetrying(topic: Topic, lastStreamingPublicMsg: Message | null): boolean {
  return Boolean(
    topic.endlessMode &&
      lastStreamingPublicMsg?.toolEvents?.some(
        (ev) => ev.type === "tool_use" && ev.status === "pending" && ev.toolName === "自动重试",
      ),
  );
}
