import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Work } from "../src/lib/api.ts";
import type { TopicQueueSnapshot } from "../src/lib/api/topicsTypes.ts";
import { loadMobileHostAppearance } from "../src/lib/mobileHostAppearance.ts";
import {
  buildSafeDownloadHref,
  isRelayTunneledMediaPath,
  isStalePostSendEcho,
  resolveImageDownloadName,
} from "../src/lib/mobileSheet.ts";
import { MobileStartupStream } from "../src/lib/mobileStartupStream.ts";
import {
  mergeMobileReconciledSnapshot,
  mergeMonotonicTopicQueue,
  reconcileHostTopicsSnapshot,
  reconcileTopicActiveAgentsSnapshot,
  reconcileTopicApprovalsSnapshot,
  reconcileTopicQueueSnapshot,
} from "../src/lib/mobileSyncReconcile.ts";
import { FakeEventSource, createMinimalReactDom, makeApproval, makeMessage, makeTopic, withViteSSR } from "./_helpers.ts";

const seqMsg = (seq: number, overrides: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({ id: `m-${seq}`, topicId: "tp-1", seq, content: `msg-${seq}`, ...overrides });

test("MobileStartupStream requires uninterrupted subscription and invalidates on disconnect, reorder, or profile edit", async () => {
  const stream = new MobileStartupStream("a");
  const pending = stream.beforeRead();
  stream.setReady(true);
  const rev = await pending;
  assert.equal(stream.coversRead(rev, stream, 1), true);
  assert.equal(stream.coversRead(rev, stream, 2), false);
  assert.equal(stream.coversRead(rev, new MobileStartupStream("a"), 1), false);

  // Disconnect mid-read invalidates snapshot even after reconnect.
  stream.setReady(false);
  stream.setReady(true);
  assert.equal(stream.coversRead(rev, stream, 1), false);

  // Reorder, profile edit, and resync invalidate active startup read.
  let resyncs = 0;
  const events = stream.handlers(() => {
    resyncs += 1;
  });
  events.onReady();
  for (const update of [events.onTopicsReordered, events.onUserProfileUpdated, events.onResync]) {
    const r = await stream.beforeRead();
    update();
    assert.equal(stream.coversRead(r, stream, 1), false);
  }
  events.onDisconnect();
  events.onReconnect();
  assert.equal(resyncs, 2);

  // Missing/timed-out ready event never suppresses recovery.
  const cold = new MobileStartupStream("b");
  assert.equal(await cold.beforeRead(1), null);
  cold.setReady(true);
  assert.equal(cold.coversRead(null, cold, 1), false);
});

test("mergeMobileReconciledSnapshot prevents gaps across page boundaries, mid-fetch arrivals, and stale streaming", () => {
  // 1. Disconnected past page boundary (cached 1..30, reconnect 36..50): drop older prefix to prevent 31..35 gap.
  const cached = Array.from({ length: 30 }, (_, i) => seqMsg(i + 1, i === 29 ? { status: "streaming", content: "half" } : {}));
  const gapLatest = Array.from({ length: 15 }, (_, i) => seqMsg(36 + i));
  const outGap = mergeMobileReconciledSnapshot(cached, "tp-1", gapLatest, true);
  assert.equal(outGap.keptOlder, false);
  assert.deepEqual([outGap.merged[0].seq, outGap.merged.at(-1)?.seq], [36, 50]);

  // 2. New message@51 arrives during reconnect fetch: overlap must check against raw 36..50, not 36..51.
  const baseline = Array.from({ length: 30 }, (_, i) => seqMsg(i + 1));
  const reconciledLatest = [...gapLatest, seqMsg(51, { status: "streaming", content: "new" })];
  const outMidFetch = mergeMobileReconciledSnapshot(baseline, "tp-1", reconciledLatest, true, gapLatest);
  assert.equal(outMidFetch.keptOlder, false);
  assert.deepEqual([outMidFetch.merged[0].seq, outMidFetch.merged.at(-1)?.seq], [36, 51]);

  // 3. Overlapping window without stale streaming retains older pages and updates seq 30.
  const overlap = Array.from({ length: 15 }, (_, i) => seqMsg(21 + i, 21 + i === 30 ? { status: "complete", content: "done" } : {}));
  const outOverlap = mergeMobileReconciledSnapshot(cached, "tp-1", overlap, true);
  assert.equal(outOverlap.keptOlder, true);
  assert.equal(outOverlap.merged.length, 35);
  assert.equal(outOverlap.merged[29].status, "complete");

  // 4. Retained older message still marked streaming forces drop of older prefix.
  const stuckOld = Array.from({ length: 30 }, (_, i) => seqMsg(i + 1, i === 9 ? { status: "streaming" } : {}));
  const outStuck = mergeMobileReconciledSnapshot(stuckOld, "tp-1", overlap, true);
  assert.equal(outStuck.keptOlder, false);
  assert.equal(outStuck.merged[0].seq, 21);

  // 5. Full window (latestHasMore=false) never resurrects server-deleted leading messages.
  const afterDelete = cached.slice(1);
  const outFull = mergeMobileReconciledSnapshot(cached, "tp-1", afterDelete, true, afterDelete, false);
  assert.equal(outFull.keptOlder, false);
  assert.equal(outFull.merged[0].seq, 2);
});

test("SSE-over-slow-HTTP reconciliation preserves newer agents, queue, approvals, and topic status", () => {
  const agentsRes = reconcileTopicActiveAgentsSnapshot(
    ["claude"],
    { claude: { agentId: "claude", messageId: "m1", lastEventAt: "2026-12-21T00:00:01Z" } },
    [{ type: "agent_status", status: { agentId: "claude", status: "idle" } }],
  );
  assert.deepEqual(agentsRes.activeAgents, []);
  assert.deepEqual(agentsRes.activeStates, {});

  // Buffered earlier working timestamp for same message must not regress newer snapshot lastEventAt.
  const monoAgents = reconcileTopicActiveAgentsSnapshot(
    ["claude"],
    { claude: { agentId: "claude", messageId: "m1", startedAt: "2026-12-21T03:15:00Z", lastEventAt: "2026-12-21T03:15:30Z" } },
    [{ type: "agent_status", status: { agentId: "claude", status: "working", messageId: "m1", lastEventAt: "2026-12-21T03:15:10Z" } }],
  );
  assert.equal(monoAgents.activeStates.claude?.lastEventAt, "2026-12-21T03:15:30Z");

  const staleQ: TopicQueueSnapshot = { topicId: "tp-1", revision: 1, paused: false, items: [], activeAgentIds: ["claude"] };
  const newerQ: TopicQueueSnapshot = { topicId: "tp-1", revision: 2, paused: true, items: [], activeAgentIds: [] };
  const qOut = reconcileTopicQueueSnapshot(staleQ, newerQ);
  assert.equal(qOut?.revision, 2);
  assert.equal(qOut?.paused, true);
  assert.equal(mergeMonotonicTopicQueue(newerQ, staleQ), newerQ);
  assert.equal(mergeMonotonicTopicQueue(newerQ, null), null);
  const otherTopicQ: TopicQueueSnapshot = { topicId: "tp-2", revision: 1, paused: false, items: [], activeAgentIds: [] };
  assert.equal(mergeMonotonicTopicQueue(newerQ, otherTopicQ), otherTopicQ);

  const staleApr = makeApproval({ id: "apr-1", topicId: "tp-1", kind: "decision", updatedAt: "2026-12-21T00:00:01.000000000Z" });
  const newerApr = makeApproval({ id: "apr-1", topicId: "tp-1", kind: "decision", status: "approved", chosenOption: "A", updatedAt: "2026-12-21T00:00:02.000000000Z" });
  const aprMap = reconcileTopicApprovalsSnapshot([staleApr], [newerApr]);
  assert.equal(aprMap["apr-1"].status, "approved");

  const staleTopic = makeTopic({ id: "tp-1", status: "working", updatedAt: "2026-12-21T00:00:01.000000000Z" });
  const newerTopic = makeTopic({ id: "tp-1", status: "idle", updatedAt: "2026-12-21T00:00:02.000000000Z" });
  const topicsOut = reconcileHostTopicsSnapshot([staleTopic], new Map([["tp-1", newerTopic]]), new Set());
  assert.equal(topicsOut[0].status, "idle");
});

test("mobile relay media URL safety, group file previews, and IME post-send echo guard", () => {
  assert.equal(isRelayTunneledMediaPath("/api/v1/attachments/abc"), true);
  assert.equal(isRelayTunneledMediaPath("blob:https://clowder.example/123"), false);
  assert.equal(isRelayTunneledMediaPath("data:image/png;base64,abc"), false);

  assert.equal(buildSafeDownloadHref("/api/v1/attachments/abc"), "/api/v1/attachments/abc?download=1");
  assert.equal(buildSafeDownloadHref("/api/v1/topics/t1/file?path=a.png&raw=1"), "/api/v1/topics/t1/file?path=a.png&raw=1&download=1");
  assert.equal(buildSafeDownloadHref("blob:https://clowder.example/uuid-1"), "blob:https://clowder.example/uuid-1");
  assert.equal(buildSafeDownloadHref("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");

  const url = "/api/v1/groups/g/files/p";
  assert.equal(isRelayTunneledMediaPath(url), true);
  assert.equal(resolveImageDownloadName("original.png", "image/jpeg", true), "original-preview.jpg");
  assert.equal(resolveImageDownloadName("photo.jpg", "image/jpeg", true), "photo-preview.jpg");
  assert.equal(resolveImageDownloadName("original.png", "image/png", false), "original.png");
  assert.equal(resolveImageDownloadName("clip", "image/webp", false), "clip.webp");

  // Voice dictation trailing punctuation rebound vs genuine follow-up edits.
  assert.equal(isStalePostSendEcho("手机端发送还是有一个问题。", "手机端发送还是有一个问题", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("真的吗？！", "真的吗", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("再补一句", "你好世界", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("你好世界2", "你好世界", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("。", "！", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("你好世界", "你好世界", 1901, 1900), false);
});

test("loadMobileHostAppearance skips fallback listAgents after host switch", async () => {
  let stale = false;
  let listCalls = 0;
  const styleDeferred = Promise.withResolvers<null>();
  const pending = loadMobileHostAppearance(
    {
      getUIStyle: () => styleDeferred.promise as never,
      listAgents: async () => {
        listCalls += 1;
        return [];
      },
    },
    () => stale,
  );
  stale = true;
  styleDeferred.resolve(null);
  const res = await pending;
  assert.equal(listCalls, 0);
  assert.equal(res.agents, null);
});

test("mobile search deep jump uses bounded range pages and survives cache, resync, and weak-network races", async (t) => {
  FakeEventSource.reset();
  let scrolledId = "";
  const classes = new Set<string>();
  const makeTarget = (id: string) => ({
    closest: () => null,
    scrollIntoView: () => { scrolledId = id; },
    offsetWidth: 100,
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
  });
  const dom = createMinimalReactDom({
    getElementById: (id) => (id.startsWith("msg-") ? makeTarget(id.slice(4)) : null),
  });
  const restore = dom.install();

  const pageUrls: string[] = [];
  const readUpToSeqs: number[] = [];
  let customMsgHandler: ((url: URL) => Promise<Response> | Response | null) | null = null;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/messages")) {
      const override = customMsgHandler ? await customMsgHandler(url) : null;
      if (override) return override;
      const tid = url.pathname.split("/")[4];
      const before = Number(url.searchParams.get("beforeSeq") || "0");
      const after = Number(url.searchParams.get("afterSeq") || "0");
      const limit = Number(url.searchParams.get("limit") || "15");
      if (before > 0) pageUrls.push(url.search);
      const hi = before > 0 ? before - 1 : 420;
      const lo = Math.max(after + 1, hi - limit + 1);
      const msgs = Array.from({ length: Math.max(0, hi - lo + 1) }, (_, i) => seqMsg(lo + i, { topicId: tid }));
      return Response.json({ messages: msgs, hasMore: lo > after + 1, oldestSeq: msgs[0]?.seq ?? 0, activeAgents: [] });
    }
    if (url.pathname.endsWith("/read")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { upToSeq?: number };
      if (typeof body.upToSeq === "number") readUpToSeqs.push(body.upToSeq);
    }
    if (url.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
    if (url.pathname.endsWith("/works")) return Response.json({ works: [] });
    return Response.json({});
  });

  try {
    await withViteSSR(async (vite) => {
      const { useMobileTopicSession } = (await vite.ssrLoadModule("/src/components/mobile/useMobileTopicSession.ts")) as typeof import("../src/components/mobile/useMobileTopicSession.ts");
      const { useMobileTimelineScroll } = (await vite.ssrLoadModule("/src/components/mobile/useMobileTimelineScroll.ts")) as typeof import("../src/components/mobile/useMobileTimelineScroll.ts");
      const toastMod = (await vite.ssrLoadModule("/src/lib/toast.ts")) as typeof import("../src/lib/toast.ts");
      toastMod.resetToastsForTest();
      toastMod.toast.error("old jump err", { id: "chat-jump-seq" });

      const topics = [makeTopic({ id: "tp-1" }), makeTopic({ id: "tp-2" })];
      const handled: number[] = [];
      let latestSession!: ReturnType<typeof useMobileTopicSession>;
      const noop = () => {};
      const noopAsync = async () => {};
      const pickZh = (zh: string) => zh;
      const onHandled = (s?: number) => { if (s !== undefined) handled.push(s); };

      function MobileHarness({ focusId, focusTargetSeq, focusSeq }: { focusId?: string; focusTargetSeq?: number; focusSeq?: number }) {
        const session = useMobileTopicSession({
          activeHostId: "host-1", activeHostSessionReady: true, topics,
          setTopics: noop, refreshAllHostsInbox: noopAsync, showToast: noop,
          L: pickZh, onCapturePrependAnchor: noop, onClearPrependAnchor: noop,
          onPinToBottomNext: noop, onResetScrollForTopic: noop, onCloseSheet: noop,
        });
        latestSession = session;
        useMobileTimelineScroll({
          activeTopicId: session.activeTopic?.id ?? "",
          messagesTopicId: session.messagesTopicId,
          initialSyncPending: session.initialSyncPending,
          messages: session.messages,
          hasMoreMessages: session.hasMoreMessages,
          loadingOlder: session.loadingOlder,
          onLoadOlder: session.handleLoadOlderMessages,
          onLoadMessagesToSeq: session.handleLoadMessagesToSeq,
          focusMessageId: focusId ?? null,
          focusTargetSeq,
          focusMessageSeq: focusSeq ?? 0,
          onFocusMessageHandled: onHandled,
        });
        return null;
      }

      const root = createRoot(dom.container as unknown as Element);
      const drain = async (pred?: () => boolean) => {
        for (let i = 0; i < 30; i += 1) {
          await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
          if (pred?.()) return;
        }
      };
      try {
        // 1. 420 -> #10 uses 2 range requests (compact=1&limit=200), highlights target, clears lingering jump toast.
        await act(async () => { root.render(React.createElement(MobileHarness, { focusId: "m-10", focusTargetSeq: 10, focusSeq: 1 })); });
        await drain(() => handled.includes(1));
        assert.deepEqual(pageUrls, ["?compact=1&limit=200&beforeSeq=406", "?compact=1&limit=200&beforeSeq=206"]);
        assert.equal(latestSession.messages.length, 415);
        assert.equal(scrolledId, "m-10");
        assert.equal(classes.has("is-jump-highlight"), true);
        assert.equal(toastMod.getToasts().some((x) => x.key === "chat-jump-seq"), false);

        // 2. Cached topic A (415 msgs) -> switch to B -> search A #10: must wait for initial snapshot before finishing.
        await act(async () => { latestSession.selectTopic("tp-2"); });
        await drain(() => latestSession.messagesTopicId === "tp-2" && !latestSession.initialSyncPending);
        const initialSnapA = Promise.withResolvers<Response>();
        let snapAIntercepted = false;
        customMsgHandler = (url) => {
          if (url.pathname.includes("/tp-1/") && !url.searchParams.get("beforeSeq") && !snapAIntercepted) {
            snapAIntercepted = true;
            return initialSnapA.promise;
          }
          return null;
        };
        pageUrls.length = 0;
        await act(async () => {
          latestSession.selectTopic("tp-1");
          root.render(React.createElement(MobileHarness, { focusId: "m-10", focusTargetSeq: 10, focusSeq: 2 }));
        });
        await drain();
        assert.equal(handled.includes(2), false, "cached hit must wait for initial snapshot before marking handled");
        await act(async () => {
          initialSnapA.resolve(Response.json({
            messages: Array.from({ length: 15 }, (_, i) => seqMsg(406 + i, { topicId: "tp-1" })),
            hasMore: true, oldestSeq: 406, activeAgents: [],
          }));
        });
        await drain(() => handled.includes(2));
        assert.equal(pageUrls.length, 2);
        assert.equal(latestSession.messages.some((m) => m.id === "m-10"), true);

        // 3. Initial refresh 500 on cached topic unlocks subsequent search; resync during backfill neither sticks loadingOlder nor drops jump.
        await act(async () => { latestSession.selectTopic("tp-2"); });
        await drain(() => latestSession.messagesTopicId === "tp-2" && !latestSession.initialSyncPending);
        let failFirstSnap = true;
        customMsgHandler = (url) => {
          if (url.pathname.includes("/tp-1/") && !url.searchParams.get("beforeSeq") && failFirstSnap) {
            failFirstSnap = false;
            return Response.json({ error: "net" }, { status: 500 });
          }
          return null;
        };
        await act(async () => { latestSession.selectTopic("tp-1"); });
        await drain(() => !latestSession.initialSyncPending);
        const lateOldPage = Promise.withResolvers<Response>();
        let holdOnce = true;
        let resyncFails = true;
        customMsgHandler = (url) => {
          if (url.searchParams.get("beforeSeq") && holdOnce) {
            holdOnce = false;
            return lateOldPage.promise;
          }
          if (!url.searchParams.get("beforeSeq") && resyncFails) {
            resyncFails = false;
            return Response.json({ error: "resync-500" }, { status: 500 });
          }
          return null;
        };
        await act(async () => { root.render(React.createElement(MobileHarness, { focusId: "m-1", focusTargetSeq: 1, focusSeq: 3 })); });
        await drain(() => latestSession.loadingOlder);
        // Trigger resync 500 -> loadingOlder must release; then resync succeeds while old page resolves late -> jump retries & succeeds.
        const es1 = FakeEventSource.instances.at(-1)!;
        await act(async () => { es1.emit("resync", {}); });
        await drain(() => !latestSession.loadingOlder);
        assert.equal(latestSession.loadingOlder, false, "failed resync must release loadingOlder");
        await act(async () => { es1.emit("resync", {}); });
        await drain();
        await act(async () => { lateOldPage.resolve(Response.json({ messages: [], hasMore: true })); });
        await drain(() => handled.includes(3));
        assert.equal(latestSession.messages.some((m) => m.id === "m-1"), true);

        // 4. Superseded delayed 500 never re-pops toast; legacy non-search jump stops after 1 failed 500.
        const slow500 = Promise.withResolvers<Response>();
        let legacyCalls = 0;
        customMsgHandler = (url) => {
          if (!url.searchParams.get("beforeSeq")) return null;
          if (Number(url.searchParams.get("limit")) === 200) return slow500.promise;
          legacyCalls += 1;
          return Response.json({ error: "500" }, { status: 500 });
        };
        await act(async () => { latestSession.selectTopic("tp-2"); });
        await drain(() => latestSession.messagesTopicId === "tp-2" && !latestSession.initialSyncPending);
        await act(async () => { root.render(React.createElement(MobileHarness, { focusId: "m-10", focusTargetSeq: 10, focusSeq: 4 })); });
        await act(async () => { root.render(React.createElement(MobileHarness, { focusId: "m-415", focusTargetSeq: 415, focusSeq: 5 })); });
        await act(async () => { slow500.resolve(Response.json({ error: "500" }, { status: 500 })); });
        await drain(() => handled.includes(5));
        assert.equal(handled.includes(4), false);
        assert.equal(toastMod.getToasts().some((x) => x.key === "chat-jump-seq"), false);

        await act(async () => { root.render(React.createElement(MobileHarness, { focusId: "m-legacy-missing", focusSeq: 6 })); });
        await drain();
        assert.equal(legacyCalls, 1, "legacy non-search focus must stop after 1 failed page instead of looping");

        // 5. Snapshot with earlier streaming placeholder + higher completed sibling marks read at max completed seq (not streaming seq).
        readUpToSeqs.length = 0;
        customMsgHandler = (url) => {
          if (!url.pathname.includes("/tp-1/") || url.searchParams.get("beforeSeq")) return null;
          return Response.json({
            messages: [
              seqMsg(1, { topicId: "tp-1", senderType: "user" }),
              seqMsg(2, { topicId: "tp-1", status: "streaming", content: "" }),
              seqMsg(3, { topicId: "tp-1", status: "complete", content: "sibling done" }),
              seqMsg(4, { topicId: "tp-1", senderType: "system", status: "complete", content: "return" }),
            ],
            hasMore: false, oldestSeq: 1, activeAgents: ["claude"],
          });
        };
        await act(async () => { latestSession.selectTopic("tp-1"); });
        await drain(() => readUpToSeqs.length > 0);
        assert.equal(readUpToSeqs.at(-1), 4);

        // 6. Incoming complete social/event message_created marks read immediately; streaming/user/dm stay excluded.
        readUpToSeqs.length = 0;
        const esActive = FakeEventSource.instances.at(-1)!;
        await act(async () => {
          esActive.emit("message_created", seqMsg(5, { topicId: "tp-1", senderType: "user", status: "complete" }));
          esActive.emit("message_created", seqMsg(6, { topicId: "tp-1", senderType: "agent", status: "streaming" }));
          esActive.emit("message_created", seqMsg(7, { topicId: "tp-1", senderType: "event", channel: "dm", status: "complete" }));
          esActive.emit("message_created", seqMsg(8, { topicId: "tp-1", senderType: "event", channel: "public", status: "complete" }));
        });
        await drain(() => readUpToSeqs.length > 0);
        assert.deepEqual(readUpToSeqs, [8]);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    restore();
  }
});

test("mobile composer supports newline, separate camera modes, unrestricted file selection and upload limits", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  try {
    await withViteSSR(async (vite) => {
      const { MobileAttachmentPicker } = (await vite.ssrLoadModule("/src/components/mobile/MobileAttachmentPicker.tsx")) as typeof import("../src/components/mobile/MobileAttachmentPicker.tsx");
      const { MobileComposer } = (await vite.ssrLoadModule("/src/components/mobile/MobileComposer.tsx")) as typeof import("../src/components/mobile/MobileComposer.tsx");
      const { useMobileComposerAttachments } = (await vite.ssrLoadModule("/src/components/mobile/useMobileComposerAttachments.ts")) as typeof import("../src/components/mobile/useMobileComposerAttachments.ts");
      const { relayClient } = (await vite.ssrLoadModule("/src/lib/relayClient.ts")) as typeof import("../src/lib/relayClient.ts");
      const { api } = (await vite.ssrLoadModule("/src/lib/api.ts")) as typeof import("../src/lib/api.ts");

      const toasts: string[] = [];
      const uploaded: string[] = [];
      const origUpload = api.uploadAttachment;
      const origDelete = api.deleteAttachment;
      const origHost = relayClient.getActiveHostId;
      const origIsRemote = relayClient.isRemoteMode;
      const origIsRelayOnly = relayClient.isRelayOnlyMode;
      let relayOnlyMode = false;
      relayClient.isRemoteMode = () => relayOnlyMode;
      relayClient.isRelayOnlyMode = () => relayOnlyMode;
      api.uploadAttachment = async (file: File) => {
        uploaded.push(file.name);
        return { id: "att-1", name: file.name, mimeType: file.type || "video/mp4", size: file.size, isImage: false, isText: false, url: "/api/v1/attachments/att-1" };
      };

      let handler!: ReturnType<typeof useMobileComposerAttachments>;
      const draftRef = { current: { text: "", attachments: [] as never[] } };
      function Harness() {
        handler = useMobileComposerAttachments({
          topicId: "tp-1",
          draftRef,
          onDraftChange: (next) => { draftRef.current = typeof next === "function" ? next(draftRef.current) : next; },
          onToast: (m) => toasts.push(m),
        });
        return null;
      }

      const root = createRoot(dom.container as unknown as Element);
      const makeSizedFile = (name: string, type: string, size: number) =>
        Object.defineProperty(new File(["x"], name, { type }), "size", { value: size });
      try {
        const { updateTopicDraft, getTopicDraft } = await vite.ssrLoadModule("/src/lib/draftStore.ts");
        const composer = (connectionReady: boolean) => renderToStaticMarkup(React.createElement(MobileComposer, {
          connectionReady,
          draftKey: "mobile-video-test", topicId: "tp-1", agents: [], harnesses: [], agentEfforts: {},
          onChangeAgentEfforts: async () => {}, activeAgents: [], isWorking: false, queue: null,
          onQueueChange: () => {}, onSend: async () => ({}), onCancel: async () => {},
          onFocusChange: () => {}, onToast: () => {}, onOpenLightbox: () => {},
        }));
        updateTopicDraft("mobile-video-test", { text: "keep me", attachments: [] });
        assert.match(composer(false), /class="m-send-btn"[^>]*disabled/);
        const html = composer(true);
        assert.match(html, /class="m-send-btn"/);
        assert.doesNotMatch(html, /class="m-send-btn"[^>]*disabled/);
        assert.equal(getTopicDraft("mobile-video-test").text, "keep me");
        updateTopicDraft("mobile-video-test", { text: "", attachments: [] });
        assert.match(html, /<textarea[^>]*enterkeyhint="enter"/i, "mobile keyboards should offer a newline");
        const inputs = html.match(/<input[^>]*type="file"[^>]*>/gi) ?? [];
        const imageMulti = inputs.find((tag) => tag.includes('accept="image/*"') && /\bmultiple\b/i.test(tag));
        assert.ok(imageMulti, "dedicated multi-image picker must exist");
        assert.doesNotMatch(imageMulti, /\bcapture=/i, "image picker must not force camera capture");
        const fileMulti = inputs.find((tag) => /\bmultiple\b/i.test(tag) && !/\baccept=/i.test(tag));
        assert.ok(fileMulti, "keep unrestricted multi-file uploads");
        assert.doesNotMatch(fileMulti, /\b(?:capture|accept)=/i, "the general picker must stay unrestricted");
        for (const media of ["image", "video"]) {
          const capture = inputs.find((tag) => tag.includes(`accept="${media}/*"`) && /\bcapture="environment"/.test(tag));
          assert.ok(capture, `missing ${media} capture input`);
          assert.doesNotMatch(capture, /\bmultiple\b/);
        }
        const directPickerHtml = renderToStaticMarkup(
          React.createElement(MobileAttachmentPicker, { open: true, onClose: () => {}, onChange: () => {}, onToggleExpand: () => {} }),
        );
        assert.doesNotMatch(directPickerHtml, /Infinity/i, "direct mode picker must not render Infinity MB");
        assert.match(directPickerHtml, /不限制单个文件大小/);
        assert.match(directPickerHtml, /class="m-plus-tray"/);
        assert.match(directPickerHtml, />图片</);
        assert.match(directPickerHtml, />文件</);
        assert.doesNotMatch(directPickerHtml, /相册\/文件/);
        assert.match(directPickerHtml, /全屏稿纸/);
        assert.match(html, /class="m-composer-grab"[^>]*aria-expanded="false"/);
        assert.match(html, /class="m-composer-combo"/);
        relayOnlyMode = true;
        const relayPickerHtml = renderToStaticMarkup(
          React.createElement(MobileAttachmentPicker, { open: true, onClose: () => {}, onChange: () => {} }),
        );
        assert.match(relayPickerHtml, /8 MB/);
        relayOnlyMode = false;

        await act(async () => { root.render(React.createElement(Harness)); });

        const input = { files: [] as File[], value: "" };
        const pick = () => handler.handleFileInputChange({ target: input } as never);
        await act(async () => { pick(); });
        assert.deepEqual(uploaded, [], "cancelling capture leaves the draft unchanged");
        assert.equal(draftRef.current.attachments.length, 0);
        input.files = [makeSizedFile("camera.jpg", "image/jpeg", 4096)];
        for (let i = 0; i < 2; i++) {
          input.value = "camera.jpg";
          await act(async () => { pick(); });
          assert.equal(input.value, "", "allow repeat captures with the same name");
        }
        assert.deepEqual(uploaded.splice(0), ["camera.jpg", "camera.jpg"]);

        // Public relay mode: 9 MB video rejected with 8 MB hint; 4 MB video accepted.
        relayOnlyMode = true;
        await act(async () => {
          handler.handleFileInputChange({ target: { files: [makeSizedFile("big.mov", "video/quicktime", 9 * 1024 * 1024)], value: "" } } as never);
          handler.handleFileInputChange({ target: { files: [makeSizedFile("short.mp4", "video/mp4", 4 * 1024 * 1024)], value: "" } } as never);
        });
        assert.deepEqual(uploaded, ["short.mp4"]);
        assert.match(toasts[0] ?? "", /8 MB.*无限制/);

        // Direct LAN / localhost mode: no artificial 8 MB or 32 MB upload ceiling.
        relayOnlyMode = false;
        await act(async () => {
          handler.handleFileInputChange({ target: { files: [makeSizedFile("lan.mov", "video/quicktime", 9 * 1024 * 1024)], value: "" } } as never);
          handler.handleFileInputChange({ target: { files: [makeSizedFile("huge.mp4", "video/mp4", 512 * 1024 * 1024)], value: "" } } as never);
        });
        assert.deepEqual(uploaded, ["short.mp4", "lan.mov", "huge.mp4"]);

        const late = Promise.withResolvers<Awaited<ReturnType<typeof api.uploadAttachment>>>();
        const removed: unknown[] = [];
        api.uploadAttachment = (_file, topicId, hostId) => {
          assert.equal(topicId, "tp-1");
          assert.equal(hostId, "original-host");
          return late.promise;
        };
        api.deleteAttachment = async (...args) => { removed.push(args); };
        relayOnlyMode = true;
        relayClient.getActiveHostId = () => "original-host";
        pick();
        handler.removeDraftAttachment(draftRef.current.attachments.at(-1)!);
        const remaining = draftRef.current.attachments.length;
        relayClient.getActiveHostId = () => "other-host";
        await act(async () => {
          late.resolve({ id: "late", name: "camera.jpg", size: 4096, mimeType: "image/jpeg", isImage: true, isText: false, url: "/late" });
        });
        assert.equal(draftRef.current.attachments.length, remaining);
        assert.deepEqual(removed, [["late", "tp-1", "original-host"]]);
      } finally {
        api.uploadAttachment = origUpload;
        api.deleteAttachment = origDelete;
        relayClient.getActiveHostId = origHost;
        relayClient.isRemoteMode = origIsRemote;
        relayClient.isRelayOnlyMode = origIsRelayOnly;
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    restore();
  }
});

test("mobile group attachments render image previews and open pathless group documents via preview route", async () => {
  const restore = createMinimalReactDom().install();
  try {
    await withViteSSR(async (vite) => {
      const { MobileMessageAttachments } = await vite.ssrLoadModule("/src/components/mobile/MobileMessageParts.tsx");
      const { useMobileFilePreview } = await vite.ssrLoadModule("/src/components/mobile/MobileFilePreviewSheet.tsx");
      const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
      const { collectTopicImages, resolveLightboxGallery } = await vite.ssrLoadModule("/src/lib/topicImages.ts");
      const attachments = [
        { id: "a.png", name: "a.png", size: 24, isImage: true, mimeType: "image/png", url: "/api/v1/groups/g/files/0" },
        { id: "b.png", name: "b.png", size: 24, isImage: true, mimeType: "image/png", url: "/api/v1/groups/g/files/1" },
        { id: "c.pdf", name: "c.pdf", size: 24, isImage: false, mimeType: "application/pdf", url: "/api/v1/groups/g/files/2" },
        { id: "d.html", name: "auto.html", size: 42, isImage: false, mimeType: "text/html", path: "/host/att/auto.html", url: "/api/v1/groups/g/files/3" },
      ];
      const html = renderToStaticMarkup(React.createElement(MobileMessageAttachments, {
        attachments, onOpenLightbox() {}, onOpenFile() {}, onCopyText() {},
      }));
      assert.equal(html.match(/m-user-att-img-btn/g)?.length, 2);
      assert.match(html, /class="m-user-att-chip"/);
      assert.doesNotMatch(html, /<button(?=[^>]*m-user-att-chip)[^>]*disabled/);
      assert.match(html, /c\.pdf/);
      assert.match(html, /24 B/);

      // Clicking a pathless OR auto-downloaded (path+url) group attachment routes through previewGroupFile, never local getTopicFile.
      const calls: string[] = [];
      const origPreview = api.previewGroupFile;
      api.previewGroupFile = async (gid: string, fid: string) => {
        calls.push(`${gid}/${fid}`);
        return { path: "", relPath: "c.pdf", name: "c.pdf", size: 24, isBinary: true, previewKind: "binary" };
      };
      const chipClicks: Array<() => void> = [];
      const collectChipClicks = (node: unknown): void => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { node.forEach(collectChipClicks); return; }
        const el = node as { props?: { className?: string; onClick?: () => void; children?: unknown } };
        if (el.props?.className === "m-user-att-chip" && typeof el.props.onClick === "function") {
          chipClicks.push(el.props.onClick);
        }
        collectChipClicks(el.props?.children);
      };
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      function Harness() {
        const { handleOpenFilePreview } = useMobileFilePreview("tp-1", (zh: string) => zh, () => {});
        chipClicks.length = 0;
        collectChipClicks(MobileMessageAttachments({
          attachments,
          onOpenLightbox() {},
          onOpenFile: handleOpenFilePreview,
          onCopyText() {},
        }));
        return null;
      }
      try {
        await act(async () => { root.render(React.createElement(Harness)); });
        assert.equal(chipClicks.length, 2);
        await act(async () => { chipClicks[0](); chipClicks[1](); });
        assert.deepEqual(calls, ["g/2", "g/3"]);
      } finally {
        api.previewGroupFile = origPreview;
        await act(async () => { root.unmount(); });
      }

      const pool = collectTopicImages([makeMessage({ attachments })]);
      const gallery = resolveLightboxGallery({ src: attachments[1].url }, pool);
      assert.equal(gallery.items.length, 2);
      assert.equal(gallery.initialIndex, 1);
    });
  } finally {
    restore();
  }
});

test("mobile branches preserve filtered matches and cap large families in chats and settings", async () => {
  await withViteSSR(async (vite) => {
    const { MobileChatsTab } = await vite.ssrLoadModule("/src/components/mobile/MobileChatsTab.tsx");
    const { MobileTopicSettingsSheet } = await vite.ssrLoadModule("/src/components/mobile/MobileTopicSettingsSheet.tsx");
    const projects = [{ id: "p", name: "项目甲", path: "/repo", createdAt: "" }];
    const root = makeTopic({ id: "root", title: "父话题", pinned: true, projects });
    const child = { projects, sourceTopicId: root.id, isSubtopic: true };
    const topics = [root, ...Array.from({ length: 40 }, (_, i) =>
      makeTopic({ ...child, id: String(i), title: `历史分支${i}`, unreadCount: 5 })),
      makeTopic({ ...child, id: "live", title: "活跃分支", status: "working", lastMessagePreview: "进度" }),
    ];
    const L = (zh: string) => zh;
    const render = (view: object, list = topics) => renderToStaticMarkup(React.createElement(MobileChatsTab, {
      view, topics: list, projects, L, activeHost: { deviceId: "test", online: true },
      agentById: new Map(), topicPendingCounts: new Map(), onChangeView() {},
    }));
    for (const view of [{ rail: "p" }, { quick: "pinned" }]) {
      const folded = render(view);
      assert.match(folded, /1 个子会话干活中.*1\/41/s);
      assert.doesNotMatch(folded, /活跃分支|<button[^>]*>(?:(?!<\/button>).)*<button/s);
      const open = render({ ...view, expanded: { root: true } });
      assert.match(open, /活跃分支.*历史分支.*还有 26 条/s);
      assert.equal(open.match(/历史分支/g)?.length, 14);
    }
    const railView = render({ rail: "p" });
    assert.match(railView, /aria-label="项目切换轨".*项目甲.*m-rail-dot/s);
    assert.doesNotMatch(railView, /99\+/);
    const active = { quick: "active", searchOpen: true, rail: "other" };
    assert.match(render(active), /活跃分支.*↳ 父话题.*进度/s);
    const working = render(active, [{ ...root, status: "working" }, ...topics.slice(1)]);
    assert.match(working, /aria-expanded="true".*活跃分支/s);
    assert.doesNotMatch(working, /历史分支/);
    const sheet = renderToStaticMarkup(React.createElement(MobileTopicSettingsSheet, {
      open: true, activeTopic: root, topics, readyAgents: [], harnesses: [], L,
    }));
    assert.match(sheet, /活跃分支.*历史分支.*还有 26 条/s);
    assert.equal(sheet.match(/历史分支/g)?.length, 14);
  });
});

test("mobile chats expose nested topics without losing pinned, pending, filtered or orphaned rows", async () => {
  await withViteSSR(async (vite) => {
    const { MobileChatsTab } = await vite.ssrLoadModule("/src/components/mobile/MobileChatsTab.tsx");
    const child = { isSubtopic: true, sourceTopicId: "root" };
    const topics = [
      makeTopic({ id: "root", title: "移动端", pinned: true }),
      makeTopic({ ...child, id: "pc", title: "桌面端", status: "working" }),
      makeTopic({ ...child, id: "test", sourceTopicId: "pc", title: "离线复验", unreadCount: 2 }),
      makeTopic({ ...child, id: "pin", title: "置顶分支", pinned: true }),
      makeTopic({ ...child, id: "pending", title: "待批准分支" }),
      makeTopic({ ...child, id: "missing", sourceTopicId: "gone", title: "上级缺失" }),
      makeTopic({ ...child, id: "old", title: "已归档分支", archived: true }),
    ];
    const render = (view = {}) => renderToStaticMarkup(React.createElement(MobileChatsTab, {
      activeHost: { deviceId: "test", online: true }, topics, agentById: new Map(), projects: [],
      topicPendingCounts: new Map([["pending", 1]]), L: (zh: string) => zh,
      view, onChangeView() {},
    }));
    const folded = render();
    assert.match(folded, /展开「移动端」的子话题/);
    assert.match(folded, /上级缺失/);
    assert.doesNotMatch(folded, /桌面端|离线复验|已归档分支/);
    const open = render({ expanded: { root: true, pc: true } });
    assert.match(open, /移动端.*桌面端.*离线复验/s);
    for (const title of ["置顶分支", "待批准分支", "离线复验"]) assert.equal(open.split(title).length, 2);
    assert.doesNotMatch(open, /已归档分支/);
    assert.match(render({ quick: "active" }), /桌面端/);
    assert.match(render({ quick: "unread" }), /离线复验/);
    assert.match(render({ quick: "subtopics" }), /离线复验/);
    const result = render({ query: "离线" });
    assert.match(result, /离线复验/);
    assert.doesNotMatch(result, /置顶分支|已归档分支/);
    const { MobileHeader } = await vite.ssrLoadModule("/src/components/mobile/MobileHeader.tsx");
    const header = renderToStaticMarkup(React.createElement(MobileHeader, {
      activeHost: { deviceId: "test", online: true, statusKnown: true }, activeTopic: topics[1],
      agentById: new Map(), L: (zh: string) => zh, childCount: 1, hasParent: true, backToParent: true,
    }));
    assert.match(header, /aria-label="[^"]*桌面端[^"]*子话题 1/);
    assert.match(header, /返回上级话题/);
  });
});

test("mobile attention count, filter and project dot exclude hidden subtopics and muted topics", async () => {
  await withViteSSR(async (vite) => {
    const { MobileChatsTab } = await vite.ssrLoadModule("/src/components/mobile/MobileChatsTab.tsx");
    const base = { isSubtopic: true, sourceTopicId: "root", status: "error" as const };
    const topics = [
      makeTopic({ id: "root", title: "父话题" }),
      makeTopic({ ...base, id: "hidden-err", title: "隐藏报错分支" }),
      makeTopic({ id: "muted-err", title: "静音报错主话题", muted: true, status: "error" }),
      makeTopic({ ...base, id: "pin-err", title: "置顶报错分支", pinned: true }),
      makeTopic({ ...base, id: "pending-err", title: "待审批报错分支" }),
      makeTopic({ id: "main-err", title: "普通报错主话题", status: "error" }),
    ];
    const render = (list: typeof topics, view = {}, pending = new Map<string, number>()) =>
      renderToStaticMarkup(React.createElement(MobileChatsTab, {
        activeHost: { deviceId: "test", online: true }, topics: list, agentById: new Map(),
        projects: [{ id: "p1", name: "测试项目" }],
        topicPendingCounts: pending, L: (zh: string) => zh, view, onChangeView() {},
      }));
    const noiseOnly = topics.slice(0, 3);
    assert.doesNotMatch(render(noiseOnly), /m-rail-count/);
    assert.doesNotMatch(render(noiseOnly, { searchOpen: true, quick: "needs_reply" }), /隐藏报错分支|静音报错主话题/);
    const pending = new Map([["pending-err", 1]]);
    const railHtml = render(topics, {}, pending);
    assert.match(railHtml, /m-rail-count">3</);
    const listHtml = render(topics, { searchOpen: true, quick: "needs_reply" }, pending);
    for (const title of ["置顶报错分支", "待审批报错分支", "普通报错主话题"]) assert.match(listHtml, new RegExp(title));
    assert.doesNotMatch(listHtml, /隐藏报错分支|静音报错主话题/);
    assert.match(render([topics[0], topics[4]], {}, pending), /m-rail-count">1</);
  });
});

test("mobile primary tabs render loading copy instead of false empty states while hostDataLoading is true", async () => {
  const host = {
    deviceId: "dev-1",
    deviceName: "Mac Mini",
    relayUrl: "wss://relay.example",
    online: true,
    statusKnown: true,
    sessionReady: true,
    fingerprint: "AA:BB",
    pairedAt: "2026-01-01T00:00:00Z",
  };
  const L = (zh: string) => zh;
  await withViteSSR(async (vite) => {
    const [{ MobileChatsTab }, { MobileInboxTab }] = await Promise.all([
      vite.ssrLoadModule("/src/components/mobile/MobileChatsTab.tsx"),
      vite.ssrLoadModule("/src/components/mobile/MobileInboxSheet.tsx"),
    ]);
    const search = { view: {}, onChangeView() {} };
    const chatsLoading = renderToStaticMarkup(React.createElement(MobileChatsTab, {
      ...search,
      activeHost: host, activeTopic: undefined, topics: [], projects: [], agentById: new Map(),
      hostConnecting: false, hostDataLoading: true, hostConfirmedOffline: false, hostLoadError: "",
      L, onSelectTopic() {}, onOpenNewTopic() {}, onOpenDevices() {}, onRetryConnection() {},
    }));
    assert.match(chatsLoading, /正在加载话题…/);
    assert.doesNotMatch(chatsLoading, /当前筛选下暂无话题/);

    const chatsOffline = renderToStaticMarkup(React.createElement(MobileChatsTab, {
      ...search, activeHost: { ...host, online: false }, topics: [], projects: [], agentById: new Map(),
      hostConnecting: false, hostDataLoading: false, hostConfirmedOffline: true, hostLoadError: "",
      L, onSelectTopic() {}, onOpenNewTopic() {}, onOpenDevices() {}, onRetryConnection() {},
    }));
    assert.match(chatsOffline, /暂时无法获取话题/);
    assert.doesNotMatch(chatsOffline, /当前筛选下暂无话题/);

    const chatsEmpty = renderToStaticMarkup(React.createElement(MobileChatsTab, {
      ...search,
      activeHost: host, activeTopic: undefined, topics: [], projects: [], agentById: new Map(),
      hostConnecting: false, hostDataLoading: false, hostConfirmedOffline: false, hostLoadError: "",
      L, onSelectTopic() {}, onOpenNewTopic() {}, onOpenDevices() {}, onRetryConnection() {},
    }));
    assert.match(chatsEmpty, /当前筛选下暂无话题/);

    const chatsFiltered = renderToStaticMarkup(React.createElement(MobileChatsTab, {
      ...search,
      activeHost: host,
      activeTopic: undefined,
      topicPendingCounts: new Map(),
      topics: [
        makeTopic({ id: "t-work", title: "常规项目话题" }),
        makeTopic({ id: "t-fallback", title: "无统筹干活话题", status: "working", participantAgentIds: ["cat-a"] }),
        makeTopic({ id: "t-reply", title: "待回复话题", status: "needs_reply" }),
        makeTopic({ id: "t-group", title: "猫咖核心群", externalKey: "clowder:group:g1" }),
        makeTopic({ id: "t-direct", title: "好友 · Felix", externalKey: "clowder:friend:dev-felix" }),
        makeTopic({ id: "t-matter", title: "好友来信协作事项", externalKey: "clowder:friend-thread:dev-felix:ft1" }),
      ],
      projects: [],
      agentById: new Map([["cat-a", { id: "cat-a", name: "cat-a", displayName: "斑斑", adapter: "antigravity" }]]),
      hostConnecting: false,
      hostDataLoading: false,
      hostConfirmedOffline: false,
      hostLoadError: "",
      L,
      onSelectTopic() {},
      onOpenNewTopic() {},
      onOpenDevices() {},
      onRetryConnection() {},
    }));
    assert.match(chatsFiltered, /常规项目话题/);
    assert.match(chatsFiltered, /好友来信协作事项/);
    assert.match(chatsFiltered, /class="m-topic-friend"[^>]*title="好友来信"><span class="human-avatar-wrap"[^>]*width:18px/);
    assert.doesNotMatch(chatsFiltered, /m-dot is-idle/);
    assert.match(chatsFiltered, /class="agent-avatar-wrap"[^>]*width:18px/);
    assert.doesNotMatch(chatsFiltered, /class="agent-avatar-wrap"[^>]*width:46px/);
    assert.equal((chatsFiltered.match(/working-ring/g) ?? []).length, 1);
    assert.match(chatsFiltered, /m-dot is-needs-reply/);
    assert.doesNotMatch(chatsFiltered, /role="tab"[^>]*><span>全部<\/span>/);
    assert.doesNotMatch(chatsFiltered, /好友事项/);
    assert.doesNotMatch(chatsFiltered, /好友与群聊/);
    assert.doesNotMatch(chatsFiltered, /猫咖核心群/);
    assert.doesNotMatch(chatsFiltered, /Felix/);

    // Scheme B persistent left project rail isolates per-project threads, hides redundant project pills, and skips the picker sheet when a rail already determines the target directory.
    const { buildProjectRailMeta } = await vite.ssrLoadModule("/src/components/mobile/MobileChatsTab.tsx");
    const { MobileNewTopicSheet, shouldOpenNewTopicPicker } = await vite.ssrLoadModule("/src/components/mobile/MobileTopicSettingsSheet.tsx");
    assert.equal(shouldOpenNewTopicPicker("p-1", 3), false);
    assert.equal(shouldOpenNewTopicPicker("", 3), false);
    assert.equal(shouldOpenNewTopicPicker(undefined, 0), false);
    assert.equal(shouldOpenNewTopicPicker(undefined, 3), true);
    const projects = [
      { id: "p-1", name: "clowder-ai", path: "/repo/clowder-ai", createdAt: "" },
      { id: "p-2", name: "clowder-ai-air", path: "/repo/clowder-ai-air", createdAt: "" },
      { id: "p-3", name: "heinote", path: "/repo/heinote", createdAt: "" },
    ];
    const meta = buildProjectRailMeta(projects);
    assert.notEqual(meta.get("p-1")?.abbr, meta.get("p-2")?.abbr);
    const railTopics = [
      makeTopic({ id: "recent", title: "最新闲聊", updatedAt: "2026-12-21T00:00:00Z", projects: [projects[0]] }),
      makeTopic({ id: "reply", title: "旧待回复", status: "needs_reply", updatedAt: "2026-12-18T00:00:00Z", projects: [projects[0]] }),
      makeTopic({ id: "t-p1", title: "左轨实装", status: "working", unreadCount: 2, projects: [projects[0]] }),
      makeTopic({ id: "t-p1-pin", title: "置顶巡检", pinned: true, projects: [projects[0]] }),
      makeTopic({ id: "t-p3", title: "表格底栏", projects: [projects[2]] }),
    ];
    const chatsRail = renderToStaticMarkup(React.createElement(MobileChatsTab, {
      view: { rail: "p-1" },
      onChangeView() {},
      activeHost: host,
      activeTopic: undefined,
      topicPendingCounts: new Map(),
      topics: railTopics,
      projects,
      agentById: new Map(),
      hostConnecting: false,
      hostDataLoading: false,
      hostConfirmedOffline: false,
      hostLoadError: "",
      L,
      onSelectTopic() {},
      onOpenNewTopic() {},
      onOpenDevices() {},
      onRetryConnection() {},
    }));
    assert.match(chatsRail, /aria-label="项目切换轨"/);
    assert.match(chatsRail, /aria-label="在 clowder-ai 新建话题"/);
    assert.match(chatsRail, /旧待回复.*左轨实装.*最新闲聊.*置顶常驻.*置顶巡检/s);
    assert.doesNotMatch(chatsRail, /表格底栏/);
    assert.doesNotMatch(chatsRail, /m-rail-proj-pill/);

    const pickerSheet = renderToStaticMarkup(React.createElement(MobileNewTopicSheet, {
      open: true,
      projects,
      creatingProjectId: "p-3",
      L,
      onClose() {},
      onPickProject() {},
    }));
    assert.match(pickerSheet, /选择目录新建话题/);
    assert.match(pickerSheet, /纯讨论（不挂目录）/);
    assert.match(pickerSheet, /heinote.*创建中…/s);
    assert.doesNotMatch(pickerSheet, /话题标题/);
    assert.doesNotMatch(pickerSheet, /创建并进入话题/);

    // Swipe-to-collapse rail: collapsed view expands pane full-width, keeps accessible toggle + alert dot, and gesture thresholds work cleanly.
    const {
      computeRailOpenPx,
      resolveRailSwipeAxis,
      resolveRailSwipeRelease,
    } = await vite.ssrLoadModule("/src/components/mobile/MobileChatsSubViews.tsx");
    assert.equal(resolveRailSwipeAxis(4, 3), null);
    assert.equal(resolveRailSwipeAxis(-22, 6), "horizontal");
    assert.equal(resolveRailSwipeAxis(8, 24), "vertical");
    assert.equal(computeRailOpenPx(false, -30), 34);
    assert.equal(computeRailOpenPx(false, -90), 0);
    assert.equal(computeRailOpenPx(true, 40), 40);
    assert.equal(resolveRailSwipeRelease(false, 52, -0.4), true);
    assert.equal(resolveRailSwipeRelease(true, 10, 0.35), false);
    assert.equal(resolveRailSwipeRelease(false, 20, 0), true);
    assert.equal(resolveRailSwipeRelease(true, 30, 0), false);

    const collapsedRail = renderToStaticMarkup(React.createElement(MobileChatsTab, {
      view: { rail: "p-1", railCollapsed: true },
      onChangeView() {},
      activeHost: host,
      activeTopic: undefined,
      topicPendingCounts: new Map(),
      topics: railTopics,
      projects,
      agentById: new Map(),
      hostConnecting: false,
      hostDataLoading: false,
      hostConfirmedOffline: false,
      hostLoadError: "",
      L,
      onSelectTopic() {},
      onOpenNewTopic() {},
      onOpenDevices() {},
      onRetryConnection() {},
    }));
    assert.match(collapsedRail, /m-rail-nav is-collapsed/);
    assert.match(collapsedRail, /m-rail-pane is-full/);
    assert.match(collapsedRail, /aria-label="展开项目栏".*m-rail-toggle-dot/s);

    // MobileFriendsSheet Scheme B renders dual-tab header (消息 | 通讯录), 2x2 group collage, and clean stream without per-row online dots.
    const { default: MobileFriendsSheet } = await vite.ssrLoadModule("/src/components/mobile/MobileFriendsSheet.tsx");
    const friendsHtml = renderToStaticMarkup(React.createElement(MobileFriendsSheet, {
      activeHost: host,
      hostConnecting: false,
      hostDataLoading: false,
      hostConfirmedOffline: false,
      hostLoadError: "",
      agents: [],
      topics: [
        makeTopic({
          id: "tp-g1",
          externalKey: "clowder:group:g1",
          title: "猫猫观察局",
          lastMessageSender: "Felix",
          lastMessagePreview: "测试末句摘要",
        }),
      ],
      friendsSnapshot: {
        deviceId: "dev-me",
        lanListening: true,
        relayConnected: true,
        profile: { displayName: "我", exposedCatIds: ["cat-a"], defaultCatId: "cat-a" },
        friends: [],
        incomingRequests: [{ deviceId: "dev-req", name: "阿哲", fingerprint: "aa:bb", requestedAt: "2026-12-31T12:00:00Z" }],
        outgoingRequests: [],
      },
      groupsSnapshot: {
        myDeviceId: "dev-me",
        hubAvailable: true,
        groups: [
          {
            id: "g1",
            topicId: "tp-g1",
            hubUrl: "https://relay.example",
            name: "猫猫观察局",
            epoch: 1,
            lastSyncedSeq: 1,
            myCatIds: ["cat-a"],
            wakePolicy: "confirm",
            members: [
              {
                groupId: "g1",
                deviceId: "dev-me",
                displayName: "我",
                cats: [
                  { id: "c1", name: "斑斑", adapter: "antigravity" },
                  { id: "c2", name: "砚砚", adapter: "codex" },
                ],
                online: true,
                joinedAt: "",
              },
            ],
            createdAt: "",
            updatedAt: "",
          },
        ],
      },
      topicPendingCounts: new Map(),
      onFriendsSnapshotChange() {},
      onGroupsSnapshotChange() {},
      onTopicsChange() {},
      onOpenTopic() {},
      onOpenFriendChat: async () => false,
      onOpenDevices() {},
      onRetryConnection() {},
      showToast() {},
    }));
    assert.match(friendsHtml, /role="tab"[^>]*><span>消息<\/span>/);
    assert.match(friendsHtml, /role="tab"[^>]*><span>通讯录<\/span>/);
    assert.match(friendsHtml, /m-wx-tab-dot is-attn/);
    assert.match(friendsHtml, /m-wx-grp-collage/);
    assert.match(friendsHtml, /Felix：测试末句摘要/);
    assert.doesNotMatch(friendsHtml, /m-fr-pills|m-fr-tag/);

    const inboxLoading = renderToStaticMarkup(React.createElement(MobileInboxTab, {
      hosts: [host], activeHost: host, agents: [], pendingByHost: {}, handledApprovals: [],
      hostDataLoading: true, L, onSelectTopic() {}, setTopicApprovals() {},
      refreshAllHostsInbox: async () => {}, showToast() {}, onOpenEvolution() {},
    }));
    assert.match(inboxLoading, /正在加载待办…/);
    assert.doesNotMatch(inboxLoading, /全部待办已清空/);

    const inboxEmpty = renderToStaticMarkup(React.createElement(MobileInboxTab, {
      hosts: [host], activeHost: host, agents: [], pendingByHost: {}, handledApprovals: [],
      hostDataLoading: false, L, onSelectTopic() {}, setTopicApprovals() {},
      refreshAllHostsInbox: async () => {}, showToast() {}, onOpenEvolution() {},
    }));
    assert.match(inboxEmpty, /全部待办已清空/);

    // Friend-thread 1v1 jump contracts across desktop breadcrumb, context menu, mobile header & settings sheet.
    const { FriendThreadBreadcrumb } = await vite.ssrLoadModule("/src/components/chat/ChatTopbarRepoMenu.tsx");
    const { TopicContextPrimaryActions } = await vite.ssrLoadModule("/src/ui/TopicContextMenu.tsx");
    const { MobileHeader } = await vite.ssrLoadModule("/src/components/mobile/MobileHeader.tsx");
    const { MobileTopicSettingsSheet } = await vite.ssrLoadModule("/src/components/mobile/MobileTopicSettingsSheet.tsx");
    const { resolveFriendThreadPeer } = await vite.ssrLoadModule("/src/lib/friendPrivacy.ts");
    const felixFriend = {
      deviceId: "dev-felix", friendId: "FELIX-1", fingerprint: "fp", name: "Felix",
      lanAddrs: [], manualLanAddrs: [], cats: [], addedAt: "", status: "relay" as const,
    };
    const ftTopic = makeTopic({ id: "t-ft", title: "内源优选PPT v5审阅", externalKey: "clowder:friend-thread:dev-felix:ft_1" });
    const normalTopic = makeTopic({ id: "t-normal", title: "普通工作话题" });

    assert.equal(renderToStaticMarkup(React.createElement(FriendThreadBreadcrumb, { topic: normalTopic, friends: [felixFriend], onOpenFriendChat() {} })), "");
    const crumbActive = renderToStaticMarkup(React.createElement(FriendThreadBreadcrumb, { topic: ftTopic, friends: [felixFriend], onOpenFriendChat() {} }));
    assert.match(crumbActive, /<button[^>]*class="crumb-friend-btn"[^>]*aria-label="打开与 Felix 的 1v1 对话"/);
    assert.match(crumbActive, /crumb-friend-dot/);
    assert.match(crumbActive, /crumb-friend-arrow/);
    const crumbBusy = renderToStaticMarkup(React.createElement(FriendThreadBreadcrumb, { topic: ftTopic, friends: [felixFriend], openingFriendDeviceId: "dev-felix", onOpenFriendChat() {} }));
    assert.match(crumbBusy, /disabled=""/);
    assert.match(crumbBusy, /aria-busy="true"/);
    const crumbRemoved = renderToStaticMarkup(React.createElement(FriendThreadBreadcrumb, { topic: ftTopic, friends: [], onOpenFriendChat() {} }));
    assert.match(crumbRemoved, /<span[^>]*class="crumb-friend-btn is-removed"/);
    assert.match(crumbRemoved, /已移除好友/);
    assert.doesNotMatch(crumbRemoved, /<button/);

    const ctxWithFriend = renderToStaticMarkup(React.createElement(TopicContextPrimaryActions, {
      topic: ftTopic, friendPeerName: "Felix", onOpenFriendChat() {}, onClose() {}, onChooseProject() {}, onGroup() {},
      onTogglePin() {}, onStartRename() {}, onNotify() {}, scheduleCloseSub() {},
    }));
    assert.match(ctxWithFriend, /打开与 Felix 的对话/);
    const ctxWithoutFriend = renderToStaticMarkup(React.createElement(TopicContextPrimaryActions, {
      topic: normalTopic, onClose() {}, onChooseProject() {}, onGroup() {},
      onTogglePin() {}, onStartRename() {}, onNotify() {}, scheduleCloseSub() {},
    }));
    assert.doesNotMatch(ctxWithoutFriend, /打开与 .* 的对话/);

    const activePeer = resolveFriendThreadPeer(ftTopic, [felixFriend]);
    const removedPeer = resolveFriendThreadPeer(ftTopic, []);
    const hdrFriend = renderToStaticMarkup(React.createElement(MobileHeader, {
      backToParent: false, childCount: 0, hasParent: false, activeHost: host, activeTopic: ftTopic,
      leadAgent: undefined, agentById: new Map(), hostLoadError: "", hostConnecting: false,
      hostConfirmedOffline: false, hasLoadedContent: true, statusDismissible: false, headerDotClass: "is-on",
      resolvedLocale: "zh-CN", L, onBack() {}, onOpenTopicSettings() {}, onRetryConnection() {},
      onDismissStatus() {}, onSelectSearchMessage() {}, friendPeer: activePeer, onOpenFriendChat() {},
    }));
    assert.match(hdrFriend, /class="m-hdr-friend-btn"/);
    assert.match(hdrFriend, /打开与 Felix 的 1v1 对话/);
    const hdrRemoved = renderToStaticMarkup(React.createElement(MobileHeader, {
      backToParent: false, childCount: 0, hasParent: false, activeHost: host, activeTopic: ftTopic,
      leadAgent: undefined, agentById: new Map(), hostLoadError: "", hostConnecting: false,
      hostConfirmedOffline: false, hasLoadedContent: true, statusDismissible: false, headerDotClass: "is-on",
      resolvedLocale: "zh-CN", L, onBack() {}, onOpenTopicSettings() {}, onRetryConnection() {},
      onDismissStatus() {}, onSelectSearchMessage() {}, friendPeer: removedPeer, onOpenFriendChat() {},
    }));
    assert.doesNotMatch(hdrRemoved, /m-hdr-friend-btn/);

    const settingsFriend = renderToStaticMarkup(React.createElement(MobileTopicSettingsSheet, {
      open: true, activeTopic: ftTopic, topics: [ftTopic], leadAgent: undefined, readyAgents: [],
      harnesses: [], L, onClose() {}, setTopics() {}, onSelectTopic() {}, onArchivedFallback() {},
      showToast() {}, friendPeer: activePeer, hostOnline: true, onOpenFriendChat() {},
    }));
    assert.match(settingsFriend, /打开与 Felix 的 1v1 对话/);
    const settingsRemoved = renderToStaticMarkup(React.createElement(MobileTopicSettingsSheet, {
      open: true, activeTopic: ftTopic, topics: [ftTopic], leadAgent: undefined, readyAgents: [],
      harnesses: [], L, onClose() {}, setTopics() {}, onSelectTopic() {}, onArchivedFallback() {},
      showToast() {}, friendPeer: removedPeer, hostOnline: true, onOpenFriendChat() {},
    }));
    assert.match(settingsRemoved, /已移除好友/);
    assert.doesNotMatch(settingsRemoved, /打开与 .* 的 1v1 对话/);
  });
});

test("mobile topic session echoes sent messages and preserves live view & cache across relay disconnect", async (t) => {
  FakeEventSource.reset();
  const dom = createMinimalReactDom();
  const restore = dom.install();
  let listHandler: ((url: URL) => Promise<Response> | Response) = (url) => {
    const tid = url.pathname.split("/")[4];
    if (tid === "tp-2") {
      return Response.json({ messages: [seqMsg(1, { topicId: "tp-2", content: "other" })], hasMore: false, oldestSeq: 1, activeAgents: [] });
    }
    return Response.json({
      messages: [seqMsg(2, { content: "m2" }), seqMsg(3, { content: "m3" })],
      hasMore: true, oldestSeq: 2, activeAgents: [],
    });
  };
  let postSeq = 4;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/messages") && init?.method === "POST") {
      const tid = url.pathname.split("/")[4];
      const body = JSON.parse(String(init.body ?? "{}")) as { content?: string };
      const msg = seqMsg(postSeq++, { topicId: tid, senderType: "user", content: body.content ?? "" });
      return Response.json({ message: msg, routing: { mode: "auto", targets: [] } }, { status: 201 });
    }
    if (url.pathname.endsWith("/messages")) return listHandler(url);
    if (url.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
    if (url.pathname.endsWith("/works")) return Response.json({ works: [] });
    return Response.json({});
  });

  try {
    await withViteSSR(async (vite) => {
      const { useMobileTopicSession } = (await vite.ssrLoadModule("/src/components/mobile/useMobileTopicSession.ts")) as typeof import("../src/components/mobile/useMobileTopicSession.ts");
      const topics = [makeTopic({ id: "tp-1" }), makeTopic({ id: "tp-2" })];
      let session!: ReturnType<typeof useMobileTopicSession>;
      const noop = () => {};
      const noopAsync = async () => {};

      function Harness({ ready }: { ready: boolean }) {
        session = useMobileTopicSession({
          activeHostId: "host-1", activeHostSessionReady: ready, topics,
          setTopics: noop, refreshAllHostsInbox: noopAsync, showToast: noop,
          L: (zh) => zh, onCapturePrependAnchor: noop, onClearPrependAnchor: noop,
          onPinToBottomNext: noop, onResetScrollForTopic: noop, onCloseSheet: noop,
        });
        return null;
      }

      const root = createRoot(dom.container as unknown as Element);
      const drain = async (pred?: () => boolean) => {
        for (let i = 0; i < 30; i += 1) {
          await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
          if (pred?.()) return;
        }
      };

      try {
        // 1. Initial load + prepend older page #1, then send #4 (without SSE echo) and stream reply #5.
        await act(async () => { root.render(React.createElement(Harness, { ready: true })); });
        await drain(() => session.messages.length === 2);
        listHandler = (url) => {
          if (url.searchParams.get("beforeSeq") === "2") {
            return Response.json({ messages: [seqMsg(1, { content: "older-1" })], hasMore: false, oldestSeq: 1, activeAgents: [] });
          }
          return Response.json({
            messages: [seqMsg(2, { content: "m2" }), seqMsg(3, { content: "m3" }), seqMsg(4, { senderType: "user", content: "刚发的话" }), seqMsg(5, { content: "最终回复", status: "complete" })],
            hasMore: true, oldestSeq: 2, activeAgents: [],
          });
        };
        await act(async () => { await session.handleLoadOlderMessages(); });
        assert.deepEqual(session.messages.map((m) => m.seq), [1, 2, 3]);

        await act(async () => { await session.handleSendMessage("刚发的话", []); });
        assert.deepEqual(session.messages.map((m) => m.seq), [1, 2, 3, 4], "POST echo renders sent message immediately");
        const es = FakeEventSource.instances.at(-1)!;
        await act(async () => {
          es.emit("message_created", seqMsg(4, { senderType: "user", content: "刚发的话" }));
          es.emit("message_created", seqMsg(5, { content: "", status: "streaming", agentId: "claude" }));
          es.emit("delta", { messageId: "m-5", agentId: "claude", kind: "text", text: "半截回复", rev: 1 });
        });
        assert.deepEqual(session.messages.map((m) => m.seq), [1, 2, 3, 4, 5], "SSE echo deduplicates sent message");

        // 2. Relay disconnects (activeHostSessionReady -> false): sent message & streamed reply must NOT disappear.
        await act(async () => { root.render(React.createElement(Harness, { ready: false })); });
        await drain();
        assert.deepEqual(session.messages.map((m) => m.seq), [1, 2, 3, 4, 5]);
        assert.equal(session.messages.find((m) => m.seq === 4)?.content, "刚发的话");
        assert.equal(session.messages.find((m) => m.seq === 5)?.content, "半截回复");
        assert.equal(session.messagesLoading, false);

        // 3. Reconnect (activeHostSessionReady -> true): preserves older page #1 and completes #5 without losing #4.
        await act(async () => { root.render(React.createElement(Harness, { ready: true })); });
        await drain(() => session.messages.find((m) => m.seq === 5)?.status === "complete");
        assert.deepEqual(session.messages.map((m) => m.seq), [1, 2, 3, 4, 5]);
        assert.equal(session.messages.find((m) => m.seq === 5)?.content, "最终回复");

        // 4. Send #6, disconnect, switch away to tp-2 and back to tp-1 while STILL offline -> cache retains #6.
        postSeq = 6;
        await act(async () => { await session.handleSendMessage("离线前发的话", []); });
        await act(async () => { root.render(React.createElement(Harness, { ready: false })); });
        await act(async () => { session.selectTopic("tp-2"); });
        await act(async () => { session.selectTopic("tp-1"); });
        assert.equal(session.messages.some((m) => m.seq === 6 && m.content === "离线前发的话"), true);
        assert.equal(session.messagesLoading, false);

        // 5. Slow-GET snapshot resolving with stale history must not wipe a POST message sent mid-sync.
        const slowSnap = Promise.withResolvers<Response>();
        listHandler = () => slowSnap.promise;
        await act(async () => { root.render(React.createElement(Harness, { ready: true })); });
        await act(async () => { await session.handleSendMessage("同步中发的话", []); });
        assert.equal(session.messages.some((m) => m.seq === 7 && m.content === "同步中发的话"), true);
        await act(async () => {
          slowSnap.resolve(Response.json({
            messages: [seqMsg(5, { content: "最终回复" }), seqMsg(6, { senderType: "user", content: "离线前发的话" })],
            hasMore: true, oldestSeq: 5, activeAgents: [],
          }));
        });
        await drain(() => !session.initialSyncPending);
        assert.equal(session.messages.some((m) => m.seq === 7 && m.content === "同步中发的话"), true);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    restore();
  }
});

test("withViteSSR isolates consecutive runs and evaluates a module once within a same-millisecond run", async (t) => {
  const load = () => withViteSSR(async (vite) => {
    const first = await vite.ssrLoadModule("/src/lib/harmonyBridge.ts");
    await vite.ssrLoadModule("/src/lib/relayClientHelpers.ts");
    const second = await vite.ssrLoadModule("/src/lib/harmonyBridge.ts");
    return [first, second] as const;
  });
  const [warm] = await load();
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const [first, second] = await load();
  assert.notEqual(first, warm);
  assert.equal(first, second);
});

const makeHtmlWork = (id: string, sizeBytes: number, fileName = "demo.html"): Work => ({
  id, slug: id, kind: "html", title: "Example", latestVersion: 1, createdAt: "", updatedAt: "",
  latest: { id: "v1", workId: id, version: 1, fileName, mimeType: "text/html", sizeBytes, createdAt: "" },
});

test("Harmony isolates the first HTML read, retries failures and renews the frame on reconnect or refresh", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const originalFetch = globalThis.fetch;
  const work = makeHtmlWork("example", 100);
  try {
    await withViteSSR(async (vite) => {
      dom.doc.compatMode = "CSS1Compat";
      dom.win.top = dom.win;
      dom.win.location = { origin: "https://clowder.localhost", pathname: "/" };
      let connect!: (event: Partial<MessageEvent>) => void;
      dom.win.addEventListener = (type: string, fn: typeof connect) => { if (type === "message") connect = fn; };
      await vite.ssrLoadModule("/src/lib/harmonyBridge.ts");
      dom.win.addEventListener = () => {}; // Other message listeners must not replace the bridge.
      const port = { postMessage() {}, close() {} } as unknown as MessagePort;
      connect({ data: "clowder:harmony", source: null, ports: [port] });
      port.onmessage!(new MessageEvent("message", { data: "actions-v1" }));
      const { WorkPreviewHtmlStage } = await vite.ssrLoadModule("/src/components/works/WorkPreviewFrames.tsx");
      const { useWorkPreviewData } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewData.ts");
      const { useWorkPreviewFit } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewFit.ts");
      const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
      api.getWork = async () => work;
      let reads = 0;
      globalThis.fetch = async (url) => {
        if (String(url) === "/api/v1/plugins") return Response.json([]);
        assert.match(String(url), /\/works\/example\/versions\/1\/raw/);
        return ++reads === 1 ? new Response(null, { status: 503 }) : new Response("<p>ok</p>");
      };
      let data!: ReturnType<typeof useWorkPreviewData>;
      let fit!: ReturnType<typeof useWorkPreviewFit>;
      function Harness({ initial = false }: { initial?: boolean }) {
        data = useWorkPreviewData({ workId: work.id, initialWork: work, htmlMode: "preview" });
        fit = useWorkPreviewFit({
          workId: work.id, workKind: "html", htmlMode: "preview", resetKey: String(data.retry),
          textContent: data.textContent, shouldProbeHtml: data.shouldProbeHtml, harmony: data.harmony,
        });
        return initial ? React.createElement(WorkPreviewHtmlStage, {
          work, activeVer: data.activeVer!, rawUrl: "/raw", fit,
          harmony: data.harmony, textLoading: data.textLoading,
          shouldProbeHtml: data.shouldProbeHtml, textContent: data.textContent,
        }) : null;
      }
      const html = renderToStaticMarkup(React.createElement(Harness, { initial: true }));
      assert.doesNotMatch(html, /<iframe/i);
      assert.match(html, /正在加载作品|Loading work/);

      const root = createRoot(dom.container as unknown as HTMLElement);
      try {
        await act(async () => { root.render(React.createElement(Harness, {})); });
        assert.match(data.error ?? "", /503/);
        await act(async () => { data.triggerRetry(); });
        assert.equal(data.error, null);
        assert.equal(data.textContent, "<p>ok</p>");
        assert.equal(reads, 2);
        assert.match(fit.htmlPreviewSrcDoc ?? "", /harmony-preview\.js/);
        const next = { postMessage() {} } as unknown as MessagePort;
        await act(async () => { connect({ data: "clowder:harmony", source: null, ports: [next] }); });
        assert.equal(data.harmony, false);
        assert.doesNotMatch(fit.htmlPreviewSrcDoc ?? "", /harmony-preview\.js/);
        await act(async () => { next.onmessage!(new MessageEvent("message", { data: "actions-v1" })); });
        assert.equal(data.harmony, true);
        assert.match(fit.htmlPreviewSrcDoc ?? "", /harmony-preview\.js/);
        const first = data.textRevision;
        await act(async () => { data.triggerRetry(); });
        assert.notEqual(data.textRevision, first, "a cached retry still needs a fresh one-shot frame");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

test("remote HTML works over 2 MiB keep srcDoc CSP sandbox without base hijack, surface read errors, and gate >16 MiB", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const originalFetch = globalThis.fetch;
  const large = makeHtmlWork("wk-3m", 3_208_566, "notes.html");
  const huge = makeHtmlWork("wk-20m", 20 * 1024 * 1024, "notes.html");
  try {
    await withViteSSR(async (vite) => {
      dom.doc.compatMode = "CSS1Compat";
      dom.win.top = dom.win;
      dom.win.location = { origin: "http://clowder.localhost", pathname: "/" };
      const { WorkPreviewHtmlStage } = await vite.ssrLoadModule("/src/components/works/WorkPreviewFrames.tsx");
      const { useWorkPreviewData } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewData.ts");
      const { useWorkPreviewFit } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewFit.ts");
      const { relayClient } = await vite.ssrLoadModule("/src/lib/relayClient.ts");
      const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
      const { getCached } = await vite.ssrLoadModule("/src/lib/viewCache.ts");
      const { workTextCacheKey } = await vite.ssrLoadModule("/src/lib/workFormat.ts");

      const blobs = new Set<string>();
      const acquired: string[] = [];
      relayClient.isRemoteMode = () => true;
      relayClient.getActiveHostId = () => "host-1";
      relayClient.openSSE = () => () => {};
      relayClient.acquireBlobUrl = (path: string) => {
        acquired.push(path);
        const url = `blob:http://clowder.localhost/${acquired.length}`;
        blobs.add(url);
        const resolved = { url, mimeType: "text/html", resized: false };
        return { url: Promise.resolve(url), meta: Promise.resolve(resolved), resolved, release() {} };
      };
      api.getWork = async (id: string) => (id === huge.id ? huge : large);
      let reads = 0;
      const bigBody = `<!doctype html><html><head><title>Notes</title></head><body><a href="#c1">C1</a>${"x".repeat(2_100_000)}</body></html>`;
      globalThis.fetch = async (input) => {
        assert.ok(blobs.has(String(input)), `expected tunneled blob URL, got ${input}`);
        return ++reads === 1 ? new Response(null, { status: 500 }) : new Response(bigBody);
      };

      let data!: ReturnType<typeof useWorkPreviewData>;
      let fit!: ReturnType<typeof useWorkPreviewFit>;
      const stage = (w: Work) => React.createElement(WorkPreviewHtmlStage, {
        work: w, activeVer: data.activeVer!, rawUrl: data.media.resolvedUrl,
        downloadUrl: `/api/v1/works/${w.id}/versions/1/raw?download=1`,
        fit, harmony: data.harmony, remoteHtml: data.remoteHtml, shouldProbeHtml: data.shouldProbeHtml, textContent: data.textContent,
      });
      function Harness({ work, ssr = false }: { work: Work; ssr?: boolean }) {
        data = useWorkPreviewData({ workId: work.id, initialWork: work, htmlMode: "preview" });
        fit = useWorkPreviewFit({
          workId: work.id, workKind: "html", htmlMode: "preview", resetKey: String(data.retry),
          textContent: data.textContent, shouldProbeHtml: data.shouldProbeHtml, harmony: data.harmony, remoteHtml: data.remoteHtml,
        });
        return ssr ? stage(work) : null;
      }

      const pre = renderToStaticMarkup(React.createElement(Harness, { work: large, ssr: true }));
      assert.doesNotMatch(pre, /<iframe/i);
      assert.match(pre, /正在加载作品|Loading work/);

      const root = createRoot(dom.container as unknown as HTMLElement);
      try {
        await act(async () => { root.render(React.createElement(Harness, { work: large })); });
        assert.match(data.error ?? "", /500/);
        await act(async () => { data.triggerRetry(); });
        assert.equal(data.error, null);
        assert.match(fit.htmlPreviewSrcDoc ?? "", /Content-Security-Policy.*connect-src 'none'/);
        assert.doesNotMatch(fit.htmlPreviewSrcDoc ?? "", /<base\b/i);
        assert.equal(getCached(workTextCacheKey(large.id, 1)), undefined);
        const rendered = renderToStaticMarkup(stage(large));
        assert.match(rendered, /sandbox="allow-scripts allow-downloads"/);
        assert.match(rendered, /srcDoc="/);
        assert.doesNotMatch(rendered, /\bsrc="blob:/);

        acquired.length = 0;
        await act(async () => { root.render(React.createElement(Harness, { work: huge })); });
        assert.equal(data.shouldProbeHtml, false);
        assert.deepEqual(acquired, []);
        const hugeHtml = renderToStaticMarkup(stage(huge));
        assert.doesNotMatch(hugeHtml, /<iframe/i);
        assert.match(hugeHtml, /16 MB/);
        assert.match(hugeHtml, /download="notes\.html"/);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});
