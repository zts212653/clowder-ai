import { isAgentReady, type Agent, type Project, type Topic } from "./api.ts";

export const NEW_TOPIC_PROJECT_PREF_KEY = "clowder-new-topic-project-id";
export const NEW_TOPIC_LEAD_AGENT_PREF_KEY = "clowder-new-topic-lead-agent-id";
export const NEW_TOPIC_BUTTON_POSITION_KEY = "clowder-new-topic-button-position";
export const NEW_TOPIC_NONE_PROJECT = "__none__";

export type NewTopicButtonPosition = "top" | "bottom";
export const DEFAULT_NEW_TOPIC_BUTTON_POSITION: NewTopicButtonPosition = "top";

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

function getDefaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readNewTopicButtonPosition(
  storage: StorageLike | null = getDefaultStorage(),
): NewTopicButtonPosition {
  if (!storage) return DEFAULT_NEW_TOPIC_BUTTON_POSITION;
  try {
    const raw = storage.getItem(NEW_TOPIC_BUTTON_POSITION_KEY);
    if (raw === "top" || raw === "bottom") {
      return raw;
    }
    return DEFAULT_NEW_TOPIC_BUTTON_POSITION;
  } catch {
    return DEFAULT_NEW_TOPIC_BUTTON_POSITION;
  }
}

export function writeNewTopicButtonPosition(
  position: NewTopicButtonPosition,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(NEW_TOPIC_BUTTON_POSITION_KEY, position);
  } catch {
    // Ignore storage quota/privacy errors.
  }
}

export function readLastNewTopicProjectId(
  storage: StorageLike | null = getDefaultStorage(),
): { hasSaved: boolean; projectId: string | null } {
  if (!storage) return { hasSaved: false, projectId: null };
  try {
    const raw = storage.getItem(NEW_TOPIC_PROJECT_PREF_KEY);
    if (raw === null || raw === "") {
      return { hasSaved: false, projectId: null };
    }
    if (raw === NEW_TOPIC_NONE_PROJECT) {
      return { hasSaved: true, projectId: null };
    }
    return { hasSaved: true, projectId: raw };
  } catch {
    return { hasSaved: false, projectId: null };
  }
}

export function writeLastNewTopicProjectId(
  projectId: string | null,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(NEW_TOPIC_PROJECT_PREF_KEY, projectId ? projectId : NEW_TOPIC_NONE_PROJECT);
  } catch {
    // Ignore storage quota/privacy errors.
  }
}

export function readLastNewTopicLeadAgentId(
  storage: StorageLike | null = getDefaultStorage(),
): { hasSaved: boolean; leadAgentId: string } {
  if (!storage) return { hasSaved: false, leadAgentId: "" };
  try {
    const raw = storage.getItem(NEW_TOPIC_LEAD_AGENT_PREF_KEY);
    if (raw === null) {
      return { hasSaved: false, leadAgentId: "" };
    }
    return { hasSaved: true, leadAgentId: raw.trim() };
  } catch {
    return { hasSaved: false, leadAgentId: "" };
  }
}

export function writeLastNewTopicLeadAgentId(
  leadAgentId: string,
  storage: StorageLike | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(NEW_TOPIC_LEAD_AGENT_PREF_KEY, leadAgentId.trim());
  } catch {
    // Ignore storage quota/privacy errors.
  }
}

function topicRecencyScore(t: Topic): number {
  const created = Date.parse(t.createdAt);
  if (!Number.isNaN(created)) return created;
  const updated = Date.parse(t.updatedAt);
  return Number.isNaN(updated) ? 0 : updated;
}

export function findLatestTopic(topics: Topic[]): Topic | null {
  if (topics.length === 0) return null;
  let best = topics[0];
  let bestScore = topicRecencyScore(best);
  for (let i = 1; i < topics.length; i++) {
    const cur = topics[i];
    const score = topicRecencyScore(cur);
    if (score > bestScore) {
      best = cur;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Returns up to `limit` distinct existing project IDs ordered by most recent topic usage.
 */
export function resolveRecentProjectIds(
  projects: Project[],
  topics: Topic[],
  limit = 3,
): string[] {
  if (projects.length === 0 || topics.length === 0 || limit <= 0) return [];
  const validIds = new Set(projects.map((p) => p.id));
  const sorted = [...topics].sort((a, b) => topicRecencyScore(b) - topicRecencyScore(a));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of sorted) {
    for (const p of t.projects ?? []) {
      if (!validIds.has(p.id) || seen.has(p.id)) continue;
      seen.add(p.id);
      out.push(p.id);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export function resolveInitialNewTopicProjectId(opts: {
  projects: Project[];
  topics?: Topic[];
  storage?: StorageLike | null;
}): string | null {
  const { projects, topics = [], storage = getDefaultStorage() } = opts;
  const saved = readLastNewTopicProjectId(storage);
  if (saved.hasSaved) {
    if (saved.projectId === null) {
      return null;
    }
    if (projects.length === 0 || projects.some((p) => p.id === saved.projectId)) {
      return saved.projectId;
    }
    return projects[0]?.id ?? null;
  }

  const latestTopic = findLatestTopic(topics);
  if (latestTopic) {
    const latestProjId = latestTopic.projects?.[0]?.id ?? null;
    if (latestProjId === null) return null;
    if (projects.length === 0 || projects.some((p) => p.id === latestProjId)) {
      return latestProjId;
    }
  }

  return projects[0]?.id ?? null;
}

/**
 * Resolves the project ID that actually exists in the current workspace list.
 * Guards submit paths so stale cached/deleted project IDs (which render as "纯对话")
 * are never sent to POST /api/v1/topics.
 */
export function resolveEffectiveNewTopicProjectId(
  selectedProjectId: string | null | undefined,
  projects: Project[],
): string | null {
  if (!selectedProjectId) return null;
  return projects.some((p) => p.id === selectedProjectId) ? selectedProjectId : null;
}

export function resolveInitialNewTopicLeadAgentId(opts: {
  agents: Agent[];
  topics?: Topic[];
  storage?: StorageLike | null;
}): string {
  const { agents, topics = [], storage = getDefaultStorage() } = opts;
  const isAvailable = (id: string) =>
    agents.length === 0 || agents.some((a) => a.id === id && isAgentReady(a));

  const saved = readLastNewTopicLeadAgentId(storage);
  if (saved.hasSaved) {
    if (!saved.leadAgentId) return "";
    return isAvailable(saved.leadAgentId) ? saved.leadAgentId : "";
  }

  const latestTopic = findLatestTopic(topics);
  const latestLead = latestTopic?.leadAgentId?.trim() ?? "";
  if (latestLead && isAvailable(latestLead)) {
    return latestLead;
  }

  return "";
}
