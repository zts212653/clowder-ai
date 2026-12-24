import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, Project, Topic } from "../src/lib/api.ts";
import {
  DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  NEW_TOPIC_BUTTON_POSITION_KEY,
  NEW_TOPIC_LEAD_AGENT_PREF_KEY,
  NEW_TOPIC_PROJECT_PREF_KEY,
  readLastNewTopicLeadAgentId,
  readLastNewTopicProjectId,
  readNewTopicButtonPosition,
  resolveEffectiveNewTopicProjectId,
  resolveInitialNewTopicLeadAgentId,
  resolveInitialNewTopicProjectId,
  resolveRecentProjectIds,
  writeLastNewTopicLeadAgentId,
  writeLastNewTopicProjectId,
  writeNewTopicButtonPosition,
  type StorageLike,
} from "../src/lib/newTopicPrefs.ts";
import { computeDraftRoutingPreview } from "../src/lib/routingPreview.ts";

class MemoryStorage implements StorageLike {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

const PROJECTS: Project[] = [
  { id: "p-obsidian", name: "Obsidian笔记-库外", path: "/Users/me/Obsidian", createdAt: "2026-12-15T10:00:00Z" },
  { id: "p-clowder", name: "clowder-ai", path: "/Users/me/clowder-ai", createdAt: "2026-12-10T10:00:00Z" },
];

const AGENTS: Agent[] = [
  {
    id: "claude",
    name: "claude",
    displayName: "宪宪",
    avatar: "",
    color: "#2383e2",
    adapter: "claude",
    model: "claude-opus-4-6",
    reasoningEffort: "",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "antigravity",
    name: "antigravity",
    displayName: "Antigravity",
    avatar: "",
    color: "#7c3aed",
    adapter: "antigravity",
    model: "gemini-4-hydrogen",
    reasoningEffort: "",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  },
  {
    id: "offline",
    name: "offline",
    displayName: "Offline",
    avatar: "",
    color: "#888",
    adapter: "mock",
    model: "mock",
    reasoningEffort: "",
    aliases: [],
    available: false,
    createdAt: "",
    updatedAt: "",
  },
];

function makeTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: "t-1",
    title: "话题",
    status: "idle",
    statusNote: "",
    lastReadSeq: 0,
    unreadCount: 0,
    leadAgentId: "",
    projects: [],
    preferredAgentIds: [],
    pinned: false,
    archived: false,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

test("project preference persists last chosen project and explicit none", () => {
  const storage = new MemoryStorage();

  // Saved clowder-ai beats alphabetical first Obsidian
  writeLastNewTopicProjectId("p-clowder", storage);
  assert.deepEqual(readLastNewTopicProjectId(storage), { hasSaved: true, projectId: "p-clowder" });
  assert.equal(resolveInitialNewTopicProjectId({ projects: PROJECTS, storage }), "p-clowder");

  // During initial boot before projects arrive, keep saved id
  assert.equal(resolveInitialNewTopicProjectId({ projects: [], storage }), "p-clowder");

  // Explicit "不关联目录" persists as null even when projects are loaded
  writeLastNewTopicProjectId(null, storage);
  assert.deepEqual(readLastNewTopicProjectId(storage), { hasSaved: true, projectId: null });
  assert.equal(resolveInitialNewTopicProjectId({ projects: PROJECTS, storage }), null);

  // Deleted saved project falls back to projects[0]
  storage.setItem(NEW_TOPIC_PROJECT_PREF_KEY, "p-deleted");
  assert.equal(resolveInitialNewTopicProjectId({ projects: PROJECTS, storage }), "p-obsidian");

  // Effective submit ID never leaks a stale/deleted project ID when projects is empty or no longer contains it
  assert.equal(resolveEffectiveNewTopicProjectId("p-deleted", []), null);
  assert.equal(resolveEffectiveNewTopicProjectId("p-deleted", PROJECTS), null);
  assert.equal(resolveEffectiveNewTopicProjectId("p-clowder", PROJECTS), "p-clowder");
  assert.equal(resolveEffectiveNewTopicProjectId(null, PROJECTS), null);
  assert.equal(resolveEffectiveNewTopicProjectId("", PROJECTS), null);
});

test("project preference seeds from most recently created topic when never saved", () => {
  const storage = new MemoryStorage();
  const pinnedOld = makeTopic({
    id: "t-old-pinned",
    pinned: true,
    createdAt: "2026-12-14T00:00:00Z",
    projects: [PROJECTS[0]],
  });
  const latest = makeTopic({
    id: "t-latest",
    pinned: false,
    createdAt: "2026-12-15T08:00:00Z",
    projects: [PROJECTS[1]],
  });

  // Pinned topic is listed first in sidebar, but recency picks t-latest
  assert.equal(
    resolveInitialNewTopicProjectId({ projects: PROJECTS, topics: [pinnedOld, latest], storage }),
    "p-clowder",
  );

  // Latest topic without directory resolves to null
  const latestNoDir = makeTopic({
    id: "t-latest-nodir",
    createdAt: "2026-12-15T09:00:00Z",
    projects: [],
  });
  assert.equal(
    resolveInitialNewTopicProjectId({ projects: PROJECTS, topics: [latest, latestNoDir], storage }),
    null,
  );

  // Brand-new workspace with no topics falls back to projects[0]
  assert.equal(resolveInitialNewTopicProjectId({ projects: PROJECTS, topics: [], storage }), "p-obsidian");
});

test("lead agent preference remembers Antigravity and drives draft default routing", () => {
  const storage = new MemoryStorage();

  writeLastNewTopicLeadAgentId("antigravity", storage);
  assert.deepEqual(readLastNewTopicLeadAgentId(storage), {
    hasSaved: true,
    leadAgentId: "antigravity",
  });

  const resolvedLead = resolveInitialNewTopicLeadAgentId({ agents: AGENTS, storage });
  assert.equal(resolvedLead, "antigravity");

  const preview = computeDraftRoutingPreview("", AGENTS, resolvedLead);
  assert.deepEqual(preview.targetAgentIds, ["antigravity"]);
  assert.match(preview.reason ?? "", /统筹/);

  // Keep saved id while agents list is still loading
  assert.equal(resolveInitialNewTopicLeadAgentId({ agents: [], storage }), "antigravity");

  // Explicitly clearing 统筹 writes "" and overrides any older topic's lead
  writeLastNewTopicLeadAgentId("", storage);
  const olderTopic = makeTopic({ leadAgentId: "antigravity" });
  assert.equal(
    resolveInitialNewTopicLeadAgentId({ agents: AGENTS, topics: [olderTopic], storage }),
    "",
  );

  // Unavailable saved agent falls back to ""
  storage.setItem(NEW_TOPIC_LEAD_AGENT_PREF_KEY, "offline");
  assert.equal(resolveInitialNewTopicLeadAgentId({ agents: AGENTS, storage }), "");
});

test("lead agent preference seeds from most recent topic when never saved", () => {
  const storage = new MemoryStorage();
  const older = makeTopic({
    id: "t-1",
    createdAt: "2026-12-14T10:00:00Z",
    leadAgentId: "claude",
  });
  const latest = makeTopic({
    id: "t-2",
    createdAt: "2026-12-15T10:00:00Z",
    leadAgentId: "antigravity",
  });

  assert.equal(
    resolveInitialNewTopicLeadAgentId({ agents: AGENTS, topics: [older, latest], storage }),
    "antigravity",
  );
});

test("resolveRecentProjectIds returns unique existing project IDs ordered by topic recency", () => {
  const extraProjects: Project[] = [
    ...PROJECTS,
    { id: "p-three", name: "three", path: "/Users/me/three", createdAt: "2026-12-09T10:00:00Z" },
    { id: "p-four", name: "four", path: "/Users/me/four", createdAt: "2026-12-08T10:00:00Z" },
  ];
  const deletedProject: Project = {
    id: "p-deleted",
    name: "deleted",
    path: "/Users/me/deleted",
    createdAt: "2026-12-01T10:00:00Z",
  };
  const topics: Topic[] = [
    makeTopic({ id: "t-old", createdAt: "2026-12-10T10:00:00Z", projects: [extraProjects[3]] }),
    makeTopic({ id: "t-mid", createdAt: "2026-12-12T10:00:00Z", projects: [extraProjects[0], deletedProject] }),
    makeTopic({ id: "t-new", createdAt: "2026-12-15T10:00:00Z", projects: [extraProjects[1]] }),
    makeTopic({ id: "t-dup", createdAt: "2026-12-14T10:00:00Z", projects: [extraProjects[1], extraProjects[2]] }),
  ];

  assert.deepEqual(resolveRecentProjectIds(extraProjects, topics, 3), [
    "p-clowder",
    "p-three",
    "p-obsidian",
  ]);
  assert.deepEqual(resolveRecentProjectIds([], topics, 3), []);
  assert.deepEqual(resolveRecentProjectIds(extraProjects, [], 3), []);
});

test("new topic button position defaults to top and persists valid selections", () => {
  const storage = new MemoryStorage();

  assert.equal(DEFAULT_NEW_TOPIC_BUTTON_POSITION, "top");
  assert.equal(readNewTopicButtonPosition(storage), "top");
  assert.equal(readNewTopicButtonPosition(null), "top");

  writeNewTopicButtonPosition("bottom", storage);
  assert.equal(storage.getItem(NEW_TOPIC_BUTTON_POSITION_KEY), "bottom");
  assert.equal(readNewTopicButtonPosition(storage), "bottom");

  writeNewTopicButtonPosition("top", storage);
  assert.equal(readNewTopicButtonPosition(storage), "top");

  // Unknown or corrupted persisted values fall back to default ("top")
  storage.setItem(NEW_TOPIC_BUTTON_POSITION_KEY, "middle");
  assert.equal(readNewTopicButtonPosition(storage), "top");
  storage.setItem(NEW_TOPIC_BUTTON_POSITION_KEY, "");
  assert.equal(readNewTopicButtonPosition(storage), "top");

  // Throwing storage does not crash reads or writes
  const brokenStorage: StorageLike = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.equal(readNewTopicButtonPosition(brokenStorage), "top");
  assert.doesNotThrow(() => writeNewTopicButtonPosition("bottom", brokenStorage));
});
