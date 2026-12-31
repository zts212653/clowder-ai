import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import { makeTopic as makeBaseTopic, withViteSSR } from "./_helpers.ts";
import { DEFAULT_NOTIFICATION_PREFS, type DetectedAlert } from "../src/lib/notifications.ts";
import {
  applyArchivedTopicDeleted,
  applyArchivedTopicUpdated,
  applyFetchedExternalTopic,
  applyKnownTopicUpdate,
  mergeTopicsSnapshotList,
  reconcileTopicList,
  removeKnownTopicFromCache,
  syncKnownTopicRead,
  syncPingNotesAfterRefresh,
  type ArchivedTopicsCacheState,
} from "../src/lib/topicFilter.ts";

const makeTopic = (overrides: Partial<Topic>): Topic =>
  makeBaseTopic({
    id: "t-dual",
    title: "Dual Stream Topic",
    agentIds: ["codex"],
    needsReplyNote: "",
    lastReadSeq: 1,
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:00:00.100Z",
    ...overrides,
  });

async function loadDualStreamHandlers() {
  return await withViteSSR(async (vite) => {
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
  });
}

function createHarness(
  handleTopicUpdatedEvent: Awaited<ReturnType<typeof loadDualStreamHandlers>>["handleTopicUpdatedEvent"],
  buildTopicMetaEventHandlers: Awaited<ReturnType<typeof loadDualStreamHandlers>>["buildTopicMetaEventHandlers"],
  opts?: {
    archivedLoaded?: boolean;
    initialArchivedCount?: number;
    externalTopic?: Topic | null;
    worktreeTopicId?: string | null;
  },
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
  const archivedTopicsLoadedRef = { get current() { return archivedState.archivedLoaded; } };
  const initialTopicsSeededRef = { current: true };
  const suppressedStopUntilRef = { current: new Map<string, number>() };
  const lastPingNoteByTopicRef = { current: new Map<string, string>() };
  const dispatched: DetectedAlert[] = [];
  const worktreeRefreshes: (string | null)[] = [];

  const cacheState = {
    knownTopicsRef,
    lastPingNoteByTopicRef,
    suppressedStopUntilRef,
    externalTopicRef,
    archivedTopicsLoadedRef,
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
  const applyFetchedTopic = (fetched: Topic) => applyFetchedExternalTopic(cacheState, fetched);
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
      worktrees: {
        worktreeTopicRef: { current: opts?.worktreeTopicId ?? null },
        scheduleWorktreeRefresh: (id) => worktreeRefreshes.push(id),
      },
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
    syncPingNotesAfterRefresh(nextKnown, lastPingNoteByTopicRef.current, activeMerged);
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
    syncPingNotesAfterRefresh(nextKnown, lastPingNoteByTopicRef.current);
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
    topicOnAgentStatus: (topicHandlers as unknown as { onAgentStatus: (st: Record<string, unknown>) => void }).onAgentStatus,
    getWorktreeRefreshes: () => worktreeRefreshes,
    updateKnownTopic,
    applyFetchedTopic,
    removeKnownTopic,
    simulateActiveRefresh,
    simulateArchivedRefresh,
    snapshotKnown: () => new Map(knownTopicsRef.current),
    getKnownMap: () => knownTopicsRef.current,
    getPingNotesMap: () => lastPingNoteByTopicRef.current,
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

test("topic cache lifecycle: archive/restore/refresh/delete/external/read/dual-SSE contracts", async () => {
  const { handleTopicUpdatedEvent, buildTopicMetaEventHandlers } = await loadDualStreamHandlers();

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

  // 3. Archived refresh in-flight receives new archive, restore, and hard delete; pruned ID also clears ping note.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, { archivedLoaded: true });
    const activeKeep = makeTopic({
      id: "t-active-keep",
      archived: false,
      needsReplyNote: "keep active ping",
      updatedAt: "2026-12-24T10:00:00.100Z",
    });
    const oldStable = makeTopic({
      id: "t-stable-gone",
      archived: true,
      needsReplyNote: "stale archived ping",
      updatedAt: "2026-12-24T10:00:00.100Z",
    });
    const oldRestored = makeTopic({ id: "t-to-restore", archived: true, updatedAt: "2026-12-24T10:00:00.100Z" });
    const oldDeleted = makeTopic({ id: "t-to-delete", archived: true, updatedAt: "2026-12-24T10:00:00.100Z" });
    h.updateKnownTopic(activeKeep);
    h.updateKnownTopic(oldStable);
    h.updateKnownTopic(oldRestored);
    h.updateKnownTopic(oldDeleted);
    h.getPingNotesMap().set("t-active-keep", "keep active ping");
    h.getPingNotesMap().set("t-stable-gone", "stale archived ping");

    const before = h.snapshotKnown();
    const newArch = makeTopic({ id: "t-new-arch", archived: true, updatedAt: "2026-12-24T10:00:00.500Z" });
    const restored = makeTopic({ id: "t-to-restore", archived: false, updatedAt: "2026-12-24T10:00:00.600Z" });
    h.globalOnTopicUpdated(newArch);
    h.globalOnTopicUpdated(restored);
    h.removeKnownTopic("t-to-delete");

    h.simulateArchivedRefresh(before, [oldRestored, oldDeleted]);
    assert.equal(h.getKnown("t-stable-gone"), undefined);
    assert.equal(h.getLastPingNote("t-stable-gone"), undefined); // pruned archive clears ping note
    assert.equal(h.getLastPingNote("t-active-keep"), "keep active ping"); // active ping preserved
    assert.equal(h.getKnown("t-new-arch")?.archived, true);
    assert.equal(h.getKnown("t-to-restore")?.archived, false);
    assert.equal(h.getKnown("t-to-delete"), undefined);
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

  // 6. Direct archived open from externalTopic = null, A->B switch, stale fetch vs newer known, delayed restore,
  //    and unrelated background archive SSE never hijacking current externalTopic.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, {
      archivedLoaded: false,
      initialArchivedCount: 2,
    });
    const activeOther = makeTopic({ id: "t-active", archived: false, updatedAt: "2026-12-24T10:00:00.100Z" });
    h.updateKnownTopic(activeOther);
    const prevTopicsRef = h.getTopics();

    // 6a. First open from null initializes externalTopic, preserves topics ref, and does NOT bump archivedCount.
    const extA400 = makeTopic({ id: "t-ext-a", archived: true, updatedAt: "2026-12-24T10:00:00.400Z" });
    h.applyFetchedTopic(extA400);
    assert.equal(h.getExternalTopic()?.id, "t-ext-a");
    assert.equal(h.getExternalTopic()?.updatedAt, "2026-12-24T10:00:00.400Z");
    assert.equal(h.getTopics(), prevTopicsRef); // no new array identity -> no repeated GET effect loop
    assert.equal(h.getArchivedState().archivedCount, 2);

    // 6b. Delayed older active restore (.300) must NOT clear externalTopic (.400 archived).
    h.globalOnTopicUpdated(makeTopic({ id: "t-ext-a", archived: false, status: "working", updatedAt: "2026-12-24T10:00:00.300Z" }));
    assert.equal(h.getExternalTopic()?.id, "t-ext-a");
    assert.equal(h.getExternalTopic()?.archived, true);
    assert.equal(h.getDispatched().length, 0);

    // 6c. Background unrelated archive SSE (C) must NOT hijack current externalTopic (A).
    h.globalOnTopicUpdated(makeTopic({ id: "t-ext-c", archived: true, updatedAt: "2026-12-24T10:00:00.420Z" }));
    assert.equal(h.getExternalTopic()?.id, "t-ext-a");

    // 6d. Switching directly to archived topic B updates externalTopic from A -> B.
    const extB410 = makeTopic({ id: "t-ext-b", archived: true, updatedAt: "2026-12-24T10:00:00.410Z" });
    h.applyFetchedTopic(extB410);
    assert.equal(h.getExternalTopic()?.id, "t-ext-b");

    // 6e. Opening archived topic D whose known cache already holds newer .450 while fetch returns .400
    //     still initializes externalTopic with the fresher .450 snapshot (never stuck at null).
    const h2 = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, {
      archivedLoaded: false,
      initialArchivedCount: 1,
    });
    const d450 = makeTopic({ id: "t-ext-d", archived: true, title: "Newer D", updatedAt: "2026-12-24T10:00:00.450Z" });
    const d400 = makeTopic({ id: "t-ext-d", archived: true, title: "Older D", updatedAt: "2026-12-24T10:00:00.400Z" });
    h2.globalOnTopicUpdated(d450); // known has .450, externalTopic is still null
    assert.equal(h2.getExternalTopic(), null);
    h2.applyFetchedTopic(d400);
    assert.equal(h2.getExternalTopic()?.id, "t-ext-d");
    assert.equal(h2.getExternalTopic()?.updatedAt, "2026-12-24T10:00:00.450Z");
    assert.equal(h2.getExternalTopic()?.title, "Newer D");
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

  // 7d. Equal-timestamp quiet attention clear via HTTP read syncs into knownTopicsRef and clears lastPingNote.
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
    h.getPingNotesMap().set("t-group", "群提醒");
    syncKnownTopicRead(
      h.getKnownMap(),
      {
        ...groupPing,
        status: "idle",
        needsReplyNote: "",
        attentionMessageId: "",
        attentionAgentId: "",
        lastReadSeq: 5,
        unreadCount: 0,
      },
      h.getPingNotesMap(),
    );
    assert.equal(h.getKnown("t-group")?.status, "idle");
    assert.equal(h.getKnown("t-group")?.needsReplyNote, "");
    assert.equal(h.getKnown("t-group")?.lastReadSeq, 5);
    assert.equal(h.getLastPingNote("t-group"), undefined);
    assert.equal(h.getDispatched().length, 0);
  }

  // 7e. Monotonic topic rev prevents stale GET /topics or delayed Global SSE from resurrecting unread/attention.
  {
    const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers);
    const ts = "2026-12-24T10:00:00.500000000Z";
    const preRead = makeTopic({
      id: "t-read-race",
      status: "needs_reply",
      needsReplyNote: "有人@我",
      lastReadSeq: 14,
      unreadCount: 1,
      rev: 200,
      updatedAt: ts,
    });
    h.updateKnownTopic(preRead);
    const beforeRefresh = h.snapshotKnown();
    syncKnownTopicRead(
      h.getKnownMap(),
      { ...preRead, status: "idle", needsReplyNote: "", lastReadSeq: 15, unreadCount: 0, rev: 202 },
      h.getPingNotesMap(),
    );
    h.simulateActiveRefresh(beforeRefresh, [preRead], 0);
    h.globalOnTopicUpdated(preRead);
    assert.equal(h.getKnown("t-read-race")?.lastReadSeq, 15);
    assert.equal(h.getKnown("t-read-race")?.unreadCount, 0);
    assert.equal(h.getKnown("t-read-race")?.status, "idle");
    assert.equal(h.getTopics().find((tp) => tp.id === "t-read-race")?.unreadCount, 0);
    assert.equal(h.getDispatched().length, 0);
  }
});

test("topic.updated only refreshes worktrees for current/same-project status, agent, or project changes", async () => {
  const { handleTopicUpdatedEvent, buildTopicMetaEventHandlers } = await loadDualStreamHandlers();
  const h = createHarness(handleTopicUpdatedEvent, buildTopicMetaEventHandlers, { worktreeTopicId: "t-cur" });
  const p1 = { id: "p1", name: "repo", path: "/repo", createdAt: "" };
  const p2 = { id: "p2", name: "other", path: "/other", createdAt: "" };
  const cur = makeTopic({ id: "t-cur", status: "idle", projects: [p1], activeAgentIds: [], unreadCount: 0, lastReadSeq: 1 });
  h.updateKnownTopic(cur);

  // Unrelated project topic or read-only update on current topic must not refresh.
  h.globalOnTopicUpdated(makeTopic({ id: "t-other", status: "working", projects: [p2], updatedAt: "2026-12-24T10:00:01.000Z" }));
  h.globalOnTopicUpdated({ ...cur, unreadCount: 2, lastReadSeq: 3, updatedAt: "2026-12-24T10:00:02.000Z" });
  assert.equal(h.getWorktreeRefreshes().length, 0);

  // Same-project peer status change and current topic status change must refresh; onAgentStatus must not.
  h.globalOnTopicUpdated(makeTopic({ id: "t-peer", status: "working", projects: [p1], updatedAt: "2026-12-24T10:00:03.000Z" }));
  h.globalOnTopicUpdated({ ...cur, status: "working", activeAgentIds: ["codex"], updatedAt: "2026-12-24T10:00:04.000Z" });
  h.topicOnAgentStatus({ agentId: "codex", status: "working" });
  assert.deepEqual(h.getWorktreeRefreshes(), ["t-cur", "t-cur"]);
});
