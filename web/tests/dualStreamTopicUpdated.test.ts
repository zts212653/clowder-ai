import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "vite";
import type { Topic } from "../src/lib/api.ts";
import { DEFAULT_NOTIFICATION_PREFS, type DetectedAlert } from "../src/lib/notifications.ts";
import {
  applyArchivedTopicDeleted,
  applyArchivedTopicUpdated,
  applyKnownTopicUpdate,
  mergeTopicsSnapshotList,
  reconcileTopicList,
  removeKnownTopicFromCache,
  syncKnownTopicRead,
  type ArchivedTopicsCacheState,
} from "../src/lib/topicFilter.ts";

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
          externalTopicRef: { current: Topic | null };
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
      onTopicDeleted: (payload: { topicId: string }) => void;
    },
  };
}

function createHarness(
  handleTopicUpdatedEvent: Awaited<ReturnType<typeof loadDualStreamHandlers>>["handleTopicUpdatedEvent"],
  buildTopicMetaEventHandlers: Awaited<ReturnType<typeof loadDualStreamHandlers>>["buildTopicMetaEventHandlers"],
  opts?: { archivedLoaded?: boolean; initialArchivedCount?: number; externalTopic?: Topic | null },
) {
  let topics: Topic[] = [];
  let externalTopic: Topic | null = opts?.externalTopic ?? null;
  let archivedState: ArchivedTopicsCacheState = {
    archivedTopics: [],
    archivedCount: opts?.initialArchivedCount ?? 0,
    archivedLoaded: opts?.archivedLoaded ?? false,
  };
  const knownTopicsRef = { current: new Map<string, Topic>() };
  const externalTopicRef = { current: externalTopic };
  const initialTopicsSeededRef = { current: true };
  const suppressedStopUntilRef = { current: new Map<string, number>() };
  const lastPingNoteByTopicRef = { current: new Map<string, string>() };
  const dispatched: DetectedAlert[] = [];

  const cacheState = {
    knownTopicsRef,
    lastPingNoteByTopicRef,
    suppressedStopUntilRef,
    externalTopicRef,
    setTopics: (updater: (prev: Topic[]) => Topic[]) => {
      topics = updater(topics);
    },
    setExternalTopic: (updater: (prev: Topic | null) => Topic | null) => {
      externalTopic = updater(externalTopic);
      externalTopicRef.current = externalTopic;
    },
    syncArchivedTopicUpdated: (prevTopic: Topic | undefined, updated: Topic) => {
      archivedState = applyArchivedTopicUpdated(archivedState, prevTopic, updated);
    },
    syncArchivedTopicDeleted: (prevTopic: Topic | undefined, topicId: string) => {
      archivedState = applyArchivedTopicDeleted(archivedState, prevTopic, topicId);
    },
  };

  // Directly delegate to production pure cache helpers (no hand-written duplicates).
  const updateKnownTopic = (updated: Topic) => applyKnownTopicUpdate(cacheState, updated);
  const removeKnownTopic = (topicId: string) => removeKnownTopicFromCache(cacheState, topicId);

  const sharedOnTopicUpdated = (updated: Topic) =>
    handleTopicUpdatedEvent(updated, {
      workspace: {
        knownTopicsRef,
        externalTopicRef,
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
    removeKnownTopic,
    topicsRef: { get current() { return topics; } },
    setActiveTopicId: () => {},
    setTopicActive: () => {},
    setTopicQueue: () => {},
    setLoginRequest: () => {},
  });

  const simulateActiveRefresh = (
    before: ReadonlyMap<string, Topic>,
    incoming: readonly Topic[],
    archivedCount: number,
  ) => {
    const { known: nextKnown, items: activeMerged } = reconcileTopicList(
      before, knownTopicsRef.current, incoming, "active",
    );
    for (const id of lastPingNoteByTopicRef.current.keys()) {
      if (!nextKnown.has(id)) lastPingNoteByTopicRef.current.delete(id);
    }
    knownTopicsRef.current = nextKnown;
    topics = mergeTopicsSnapshotList(topics, activeMerged).filter((t) => !t.archived);
    archivedState = { ...archivedState, archivedCount: Math.max(0, archivedCount) };
  };

  const simulateArchivedRefresh = (
    before: ReadonlyMap<string, Topic>,
    incoming: readonly Topic[],
  ) => {
    const { known: nextKnown, items: mergedArchived } = reconcileTopicList(
      before, knownTopicsRef.current, incoming, "archived",
    );
    knownTopicsRef.current = nextKnown;
    archivedState = {
      archivedTopics: mergedArchived,
      archivedCount: mergedArchived.length,
      archivedLoaded: true,
    };
  };

  return {
    globalOnTopicUpdated: sharedOnTopicUpdated,
    topicOnTopicUpdated: topicHandlers.onTopicUpdated,
    topicOnTopicDeleted: topicHandlers.onTopicDeleted,
    updateKnownTopic,
    removeKnownTopic,
    simulateActiveRefresh,
    simulateArchivedRefresh,
    snapshotKnown: () => new Map(knownTopicsRef.current),
    getKnownMap: () => knownTopicsRef.current,
    getTopics: () => topics,
    getExternalTopic: () => externalTopic,
    getArchivedState: () => archivedState,
    getKnown: (id: string) => knownTopicsRef.current.get(id),
    getSuppressedStop: (id: string) => suppressedStopUntilRef.current.get(id),
    getLastPingNote: (id: string) => lastPingNoteByTopicRef.current.get(id),
    setSuppressedStop: (id: string, ts: number) => suppressedStopUntilRef.current.set(id, ts),
    getDispatched: () => dispatched,
  };
}

test("topic cache lifecycle: archive/restore/refresh/delete/external/read/dual-SSE contracts", async (t) => {
  const { handleTopicUpdatedEvent, buildTopicMetaEventHandlers } = await loadDualStreamHandlers(t);

  // 1. .400 archived -> .250 working -> active refresh (archived not loaded) -> .250 working: never resurrects.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, { archivedLoaded: false });
    const archived400 = makeTopic({ id: "t-arch", archived: true, status: "idle", updatedAt: "2026-12-24T10:00:00.400Z" });
    const staleWorking250 = makeTopic({ id: "t-arch", archived: false, status: "working", updatedAt: "2026-12-24T10:00:00.250Z" });
    h.globalOnTopicUpdated(archived400);
    h.topicOnTopicUpdated(staleWorking250);
    assert.deepEqual(h.getTopics(), []);
    assert.equal(h.getKnown("t-arch")?.archived, true);

    const before = h.snapshotKnown();
    h.simulateActiveRefresh(before, [], 1);
    assert.equal(h.getKnown("t-arch")?.archived, true);
    assert.equal(h.getKnown("t-arch")?.updatedAt, "2026-12-24T10:00:00.400Z");

    h.topicOnTopicUpdated(staleWorking250);
    assert.deepEqual(h.getTopics(), []);
    assert.equal(h.getKnown("t-arch")?.archived, true);
    assert.equal(h.getDispatched().length, 0);
  }

  // 2. .500 restored active -> active refresh -> .400 archived: stays active.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const restored500 = makeTopic({ id: "t-res", archived: false, status: "idle", updatedAt: "2026-12-24T10:00:00.500Z" });
    const staleArchived400 = makeTopic({ id: "t-res", archived: true, status: "idle", updatedAt: "2026-12-24T10:00:00.400Z" });
    h.topicOnTopicUpdated(restored500);
    h.simulateActiveRefresh(h.snapshotKnown(), [restored500], 0);
    h.globalOnTopicUpdated(staleArchived400);
    assert.equal(h.getKnown("t-res")?.archived, false);
    assert.equal(h.getTopics()[0]?.id, "t-res");
    assert.equal(h.getTopics()[0]?.archived, false);
  }

  // 3. Archived refresh in-flight receives new archive, restore, and hard delete: stale list does not clobber or re-insert.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, { archivedLoaded: true });
    const oldStable = makeTopic({ id: "t-stable-gone", archived: true, updatedAt: "2026-12-24T10:00:00.100Z" });
    const oldRestored = makeTopic({ id: "t-to-restore", archived: true, updatedAt: "2026-12-24T10:00:00.100Z" });
    const oldDeleted = makeTopic({ id: "t-to-delete", archived: true, updatedAt: "2026-12-24T10:00:00.100Z" });
    h.updateKnownTopic(oldStable);
    h.updateKnownTopic(oldRestored);
    h.updateKnownTopic(oldDeleted);

    const before = h.snapshotKnown();
    // In-flight mutations:
    const newArch = makeTopic({ id: "t-new-arch", archived: true, updatedAt: "2026-12-24T10:00:00.500Z" });
    const restored = makeTopic({ id: "t-to-restore", archived: false, updatedAt: "2026-12-24T10:00:00.600Z" });
    h.globalOnTopicUpdated(newArch);
    h.globalOnTopicUpdated(restored);
    h.removeKnownTopic("t-to-delete");

    // Stale archived list arrives containing oldRestored + oldDeleted, omitting oldStable and newArch:
    h.simulateArchivedRefresh(before, [oldRestored, oldDeleted]);
    assert.equal(h.getKnown("t-stable-gone"), undefined); // unchanged missing entry pruned
    assert.equal(h.getKnown("t-new-arch")?.archived, true); // in-flight archive preserved
    assert.equal(h.getKnown("t-to-restore")?.archived, false); // in-flight restore preserved
    assert.equal(h.getKnown("t-to-delete"), undefined); // in-flight delete never re-inserted
    assert.deepEqual(h.getArchivedState().archivedTopics.map((t) => t.id), ["t-new-arch"]);
  }

  // 4. Repeated hard delete (HTTP + global SSE + topic SSE) clears everything and decrements archivedCount exactly once.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, {
      archivedLoaded: false,
      initialArchivedCount: 2,
    });
    const archTopic = makeTopic({
      id: "t-del",
      archived: true,
      needsReplyNote: "ping",
      updatedAt: "2026-12-24T10:00:00.300Z",
    });
    h.updateKnownTopic(archTopic); // count -> 3
    h.setSuppressedStop("t-del", Date.now() + 60_000);
    assert.equal(h.getArchivedState().archivedCount, 3);

    h.removeKnownTopic("t-del"); // HTTP delete -> count 2
    h.removeKnownTopic("t-del"); // global SSE delete -> count stays 2
    h.topicOnTopicDeleted({ topicId: "t-del" }); // topic SSE delete -> count stays 2
    assert.equal(h.getKnown("t-del"), undefined);
    assert.equal(h.getLastPingNote("t-del"), undefined);
    assert.equal(h.getSuppressedStop("t-del"), undefined);
    assert.equal(h.getExternalTopic(), null);
    assert.equal(h.getArchivedState().archivedCount, 2);
  }

  // 5. Stale active refresh returning archivedCount=0 does not wipe archived records created during flight.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, { archivedLoaded: false });
    const before = h.snapshotKnown();
    const justArchived = makeTopic({ id: "t-just-arch", archived: true, updatedAt: "2026-12-24T10:00:00.400Z" });
    h.globalOnTopicUpdated(justArchived);
    h.simulateActiveRefresh(before, [], 0);
    assert.equal(h.getKnown("t-just-arch")?.archived, true);
    assert.equal(h.getKnown("t-just-arch")?.updatedAt, "2026-12-24T10:00:00.400Z");
  }

  // 6. Opening an archived topic directly (external .400 archived) ignores delayed .300 active restore.
  {
    const extArchived400 = makeTopic({ id: "t-ext", archived: true, updatedAt: "2026-12-24T10:00:00.400Z" });
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, {
      externalTopic: extArchived400,
    });
    const staleRestore300 = makeTopic({ id: "t-ext", archived: false, status: "working", updatedAt: "2026-12-24T10:00:00.300Z" });
    h.globalOnTopicUpdated(staleRestore300);
    assert.equal(h.getExternalTopic()?.archived, true);
    assert.equal(h.getExternalTopic()?.updatedAt, "2026-12-24T10:00:00.400Z");
    assert.deepEqual(h.getTopics(), []);
    assert.equal(h.getDispatched().length, 0);
  }

  // 7a. Dual SSE: topic .300 idle -> global late .200 needs_reply does not alert or regress knownTopicsRef.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    h.topicOnTopicUpdated(makeTopic({ id: "t-dual", status: "idle", updatedAt: "2026-12-24T10:00:00.300Z" }));
    h.globalOnTopicUpdated(makeTopic({
      id: "t-dual",
      status: "needs_reply",
      needsReplyNote: "请确认",
      updatedAt: "2026-12-24T10:00:00.200Z",
    }));
    assert.equal(h.getDispatched().length, 0);
    assert.equal(h.getKnown("t-dual")?.status, "idle");
    assert.equal(h.getKnown("t-dual")?.updatedAt, "2026-12-24T10:00:00.300Z");
  }

  // 7b. Dual SSE: normal order (topic leads) fires exactly once.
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

  // 7c. Dual SSE: normal order (global leads) fires exactly once.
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

  // 7d. Equal-timestamp quiet attention clear via HTTP read syncs into knownTopicsRef without firing alerts.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const ts = "2026-12-24T10:00:00.123456789Z";
    const groupPing = makeTopic({
      id: "t-group",
      status: "needs_reply",
      needsReplyNote: "群提醒",
      attentionMessageId: "m1",
      attentionAgentId: "codex",
      updatedAt: ts,
    });
    h.updateKnownTopic(groupPing);
    syncKnownTopicRead(h.getKnownMap(), {
      ...groupPing,
      status: "idle",
      needsReplyNote: "",
      attentionMessageId: "",
      attentionAgentId: "",
      lastReadSeq: 5,
      unreadCount: 0,
    });
    assert.equal(h.getKnown("t-group")?.status, "idle");
    assert.equal(h.getKnown("t-group")?.needsReplyNote, "");
    assert.equal(h.getKnown("t-group")?.lastReadSeq, 5);
    assert.equal(h.getDispatched().length, 0);
  }
});
