import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "vite";
import type { Topic } from "../src/lib/api.ts";
import { DEFAULT_NOTIFICATION_PREFS, type DetectedAlert } from "../src/lib/notifications.ts";
import { isTopicSnapshotStale, mergeTopicSnapshot, upsertActiveTopic } from "../src/lib/topicFilter.ts";

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: overrides.id ?? "t-dual",
    title: overrides.title ?? "Dual Stream Topic",
    agentIds: overrides.agentIds ?? ["codex"],
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    needsReplyNote: overrides.needsReplyNote ?? "",
    unreadCount: overrides.unreadCount ?? 0,
    lastReadSeq: overrides.lastReadSeq ?? 1,
    createdAt: overrides.createdAt ?? "2026-12-24T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-24T10:00:00.100Z",
    pinned: overrides.pinned ?? false,
    sortOrder: overrides.sortOrder ?? 0,
    archived: overrides.archived ?? false,
    ...overrides,
  };
}

async function loadDualStreamHandlers(t: TestContext) {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const globalMod = await vite.ssrLoadModule("/src/hooks/useGlobalEventStream.ts");
  const topicMod = await vite.ssrLoadModule("/src/hooks/useTopicStream.ts");
  return {
    handleTopicUpdatedEvent: globalMod.handleTopicUpdatedEvent as (
      updated: Topic,
      ctx: {
        workspace: {
          knownTopicsRef: { current: Map<string, Topic> };
          initialTopicsSeededRef: { current: boolean };
          suppressedStopUntilRef: { current: Map<string, number> };
          lastPingNoteByTopicRef: { current: Map<string, string> };
          updateKnownTopic: (updated: Topic) => void;
        };
        prefs: { notificationPrefsRef: { current: typeof DEFAULT_NOTIFICATION_PREFS } };
        worktrees: { worktreeTopicRef: { current: string | null }; scheduleWorktreeRefresh: (id: string | null) => void };
        dispatcherRef: { current: { dispatch: (alert: DetectedAlert) => void } | null };
        getCurrentFocusContext: () => { windowFocused: boolean; viewedTopicId: string | null };
      },
    ) => void,
    buildTopicMetaEventHandlers: topicMod.buildTopicMetaEventHandlers as (params: Record<string, unknown>) => {
      onTopicUpdated: (updated: Topic) => void;
    },
  };
}

function createHarness(
  handleTopicUpdatedEvent: Awaited<ReturnType<typeof loadDualStreamHandlers>>["handleTopicUpdatedEvent"],
  buildTopicMetaEventHandlers: Awaited<ReturnType<typeof loadDualStreamHandlers>>["buildTopicMetaEventHandlers"],
) {
  let topics: Topic[] = [];
  let externalTopic: Topic | null = null;
  const knownTopicsRef = { current: new Map<string, Topic>() };
  const initialTopicsSeededRef = { current: true };
  const suppressedStopUntilRef = { current: new Map<string, number>() };
  const lastPingNoteByTopicRef = { current: new Map<string, string>() };
  const dispatched: DetectedAlert[] = [];

  const updateKnownTopic = (updated: Topic) => {
    const prevTopic = knownTopicsRef.current.get(updated.id);
    if (isTopicSnapshotStale(prevTopic, updated)) return;
    knownTopicsRef.current.set(updated.id, updated);
    if (!(updated.needsReplyNote ?? "").trim()) lastPingNoteByTopicRef.current.delete(updated.id);
    if (updated.archived) {
      topics = topics.filter((t) => t.id !== updated.id);
      externalTopic = externalTopic?.id === updated.id ? mergeTopicSnapshot(externalTopic, updated) : externalTopic;
    } else {
      topics = upsertActiveTopic(topics, updated);
      externalTopic = externalTopic?.id === updated.id ? null : externalTopic;
    }
  };

  const sharedOnTopicUpdated = (updated: Topic) =>
    handleTopicUpdatedEvent(updated, {
      workspace: {
        knownTopicsRef,
        initialTopicsSeededRef,
        suppressedStopUntilRef,
        lastPingNoteByTopicRef,
        updateKnownTopic,
      },
      prefs: { notificationPrefsRef: { current: DEFAULT_NOTIFICATION_PREFS } },
      worktrees: { worktreeTopicRef: { current: null }, scheduleWorktreeRefresh: () => {} },
      dispatcherRef: { current: { dispatch: (alert) => dispatched.push(alert) } },
      getCurrentFocusContext: () => ({ windowFocused: false, viewedTopicId: null }),
    });

  const topicHandlers = buildTopicMetaEventHandlers({
    topicId: "t-dual",
    topicCacheKey: "test:t-dual",
    isCancelled: () => false,
    creatingNewTopicRef: { current: false },
    promptedAuthMsgIdsRef: { current: new Set<string>() },
    fsTreeListenerRef: { current: null },
    scheduleWorktreeRefresh: () => {},
    onTopicUpdated: sharedOnTopicUpdated,
    setTopics: (updater: Topic[] | ((prev: Topic[]) => Topic[])) => {
      topics = typeof updater === "function" ? updater(topics) : updater;
    },
    setExternalTopic: (updater: Topic | null | ((prev: Topic | null) => Topic | null)) => {
      externalTopic = typeof updater === "function" ? updater(externalTopic) : updater;
    },
    setActiveTopicId: () => {},
    setTopicActive: () => {},
    setTopicQueue: () => {},
    setLoginRequest: () => {},
  });

  return {
    globalOnTopicUpdated: sharedOnTopicUpdated,
    topicOnTopicUpdated: topicHandlers.onTopicUpdated,
    getTopics: () => topics,
    getExternalTopic: () => externalTopic,
    getKnown: (id: string) => knownTopicsRef.current.get(id),
    getDispatched: () => dispatched,
  };
}

test("dual SSE interleaving blocks archived resurrection and stale alerts while firing normal alerts exactly once", async (t) => {
  const { handleTopicUpdatedEvent, buildTopicMetaEventHandlers } = await loadDualStreamHandlers(t);

  // 1. Global .400 archived -> Topic late .250 non-archived working: must NOT resurrect or overwrite archive state.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const archived400 = makeTopic({ id: "t-dual", archived: true, status: "idle", updatedAt: "2026-12-24T10:00:00.400Z" });
    const staleWorking250 = makeTopic({ id: "t-dual", archived: false, status: "working", updatedAt: "2026-12-24T10:00:00.250Z" });
    h.globalOnTopicUpdated(archived400);
    h.topicOnTopicUpdated(staleWorking250);
    assert.deepEqual(h.getTopics(), []);
    assert.equal(h.getKnown("t-dual")?.archived, true);
    assert.equal(h.getKnown("t-dual")?.updatedAt, "2026-12-24T10:00:00.400Z");
    assert.equal(h.getDispatched().length, 0);
  }

  // 2. Topic .300 idle -> Global late .200 needs_reply: must NOT alert or regress knownTopicsRef.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const idle300 = makeTopic({ id: "t-dual", status: "idle", updatedAt: "2026-12-24T10:00:00.300Z" });
    const stalePing200 = makeTopic({
      id: "t-dual",
      status: "needs_reply",
      needsReplyNote: "请确认",
      updatedAt: "2026-12-24T10:00:00.200Z",
    });
    h.topicOnTopicUpdated(idle300);
    h.globalOnTopicUpdated(stalePing200);
    assert.equal(h.getDispatched().length, 0);
    assert.equal(h.getKnown("t-dual")?.status, "idle");
    assert.equal(h.getKnown("t-dual")?.updatedAt, "2026-12-24T10:00:00.300Z");
    assert.equal(h.getTopics()[0]?.status, "idle");
  }

  // 3. Normal order (topic stream leads): Topic .200 needs_reply -> Global .200 needs_reply fires exactly once.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const ping200 = makeTopic({
      id: "t-dual",
      status: "needs_reply",
      needsReplyNote: "需要拍板",
      updatedAt: "2026-12-24T10:00:00.200Z",
    });
    h.topicOnTopicUpdated(ping200);
    h.globalOnTopicUpdated(ping200);
    assert.equal(h.getDispatched().length, 1);
    assert.equal(h.getDispatched()[0]?.kind, "ping");
  }

  // 4. Normal order (global stream leads): Global .200 needs_reply -> Topic .200 needs_reply fires exactly once.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const ping200 = makeTopic({
      id: "t-dual",
      status: "needs_reply",
      needsReplyNote: "需要拍板",
      updatedAt: "2026-12-24T10:00:00.200Z",
    });
    h.globalOnTopicUpdated(ping200);
    h.topicOnTopicUpdated(ping200);
    assert.equal(h.getDispatched().length, 1);
    assert.equal(h.getDispatched()[0]?.kind, "ping");
  }
});
