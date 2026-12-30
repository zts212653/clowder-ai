import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { Message, Topic, TopicQueueSnapshot } from "../src/lib/api.ts";
import { FakeEventSource, createMinimalReactDom, makeMessage, makeTopic, withViteSSR } from "./_helpers.ts";

function createTestDom() {
  const rowTop = (id: string) => {
    const m = /^m(\d+)$/.exec(id);
    return m ? Number(m[1]) * 50 : 0;
  };
  let renderedIds = new Set<string>();
  const base = createMinimalReactDom();
  const scroller = Object.assign(base.makeNode("div"), {
    querySelector(this: { scrollTop: number }, sel: string) {
      const m = sel.match(/data-scroll-anchor="([^"]+)"/);
      if (!m || !renderedIds.has(m[1])) return null;
      const top = rowTop(m[1]) - this.scrollTop;
      return { getBoundingClientRect: () => ({ top, bottom: top + 40, height: 40, left: 0, right: 400, width: 400 }) };
    },
  });
  return {
    ...base, scroller, rowTop,
    setVisibleIds: (ids: string[]) => { renderedIds = new Set(ids); },
    anchorOffset: (id: string) => rowTop(id) - scroller.scrollTop,
  };
}

const seqMsgs = (topicId: string, from: number, to: number, extra: Partial<Message> = {}) =>
  Array.from({ length: to - from + 1 }, (_, i) =>
    makeMessage({ id: `m${from + i}`, topicId, seq: from + i, content: `msg-${from + i}`, ...extra }),
  );

const drain = async (pred?: () => boolean, maxTicks = 20) => {
  for (let i = 0; i < maxTicks; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    if (pred?.()) return;
  }
};

test("useTopicStream + useChatTimelineScroll lifecycle contracts and regression counterexamples", async (t) => {
  const dom = createTestDom();
  FakeEventSource.reset();
  const restore = dom.install();

  try {
    await withViteSSR(async (vite) => {
      const { useTopicStream } = (await vite.ssrLoadModule("/src/hooks/useTopicStream.ts")) as typeof import("../src/hooks/useTopicStream.ts");
      const { useChatTimelineScroll } = (await vite.ssrLoadModule("/src/components/chat/useChatTimelineScroll.ts")) as typeof import("../src/components/chat/useChatTimelineScroll.ts");
      const cacheMod = await vite.ssrLoadModule("/src/lib/viewCache.ts");
      const scrollMemMod = await vite.ssrLoadModule("/src/lib/scrollMemory.ts");
      const toastMod = (await vite.ssrLoadModule("/src/lib/toast.ts")) as typeof import("../src/lib/toast.ts");

      type SnapResp = { messages: Message[]; hasMore: boolean; oldestSeq?: number; activeAgents?: string[]; activeAgentStates?: Record<string, unknown>; queue?: TopicQueueSnapshot; status?: number };
      let listHandler: (url: URL) => Promise<SnapResp> = async () => ({ messages: [], hasMore: false, activeAgents: [] });
      let listCalls = 0;
      let nextReadOk = true;
      const readCalls: Array<{ topicId: string; upToSeq?: number }> = [];
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname.endsWith("/messages")) {
          listCalls += 1;
          const res = await listHandler(url);
          return Response.json(res, { status: res.status ?? 200 });
        }
        if (url.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
        if (url.pathname.endsWith("/queue")) return Response.json({ topicId: "tp-x", revision: 1, paused: false, items: [], activeAgentIds: [] });
        return Response.json({});
      });

      const noop = () => {};
      const noopAsync = async () => {};
      const markRead = async (topicId: string, upToSeq?: number) => {
        readCalls.push({ topicId, upToSeq });
        return nextReadOk;
      };
      let latestStream!: ReturnType<typeof useTopicStream>;
      let latestScroll!: ReturnType<typeof useChatTimelineScroll>;

      function Harness({
        topic,
        topics,
        viewedId,
        withScroll,
        focusMessageId,
        focusTargetSeq,
        focusMessageSeq,
        onFocusMessageHandled,
        onSearchHit,
      }: {
        topic: Topic | null;
        topics: Topic[];
        viewedId: string | null;
        withScroll?: boolean;
        focusMessageId?: string | null;
        focusTargetSeq?: number;
        focusMessageSeq?: number;
        onFocusMessageHandled?: (seq?: number) => void;
        onSearchHit?: (id: string, seq: number) => void;
      }) {
        const activeIdRef = React.useRef<string | null>(topic?.id ?? null);
        activeIdRef.current = topic?.id ?? null;
        const creatingRef = React.useRef(false);
        const topicsRef = React.useRef(topics);
        topicsRef.current = topics;
        const extRef = React.useRef<Topic | null>(null);
        const stream = useTopicStream({
          activeTopic: topic, activeTopicId: topic?.id ?? null, activeTopicIdRef: activeIdRef,
          creatingNewTopicRef: creatingRef, topicsRef, externalTopicRef: extRef,
          activeViewedTopicId: viewedId, topics,
          setActiveTopicId: noop, setLoginRequest: noop, markReadIfVisible: markRead,
          refreshTopics: noopAsync, scheduleWorktreeRefresh: noop, onTopicUpdated: noop, removeKnownTopic: noop,
        });
        latestStream = stream;
        const tidRef = React.useRef(topic?.id ?? "");
        tidRef.current = topic?.id ?? "";
        const scroll = useChatTimelineScroll({
          topicId: topic?.id ?? "", topicIdRef: tidRef,
          messages: stream.resolvedTopicMessages,
          messagesLoaded: stream.resolvedTopicMessagesLoaded,
          messagesAuthoritative: stream.resolvedTopicMessagesAuthoritative,
          messagesSyncEpoch: stream.resolvedTopicMessagesSyncEpoch,
          hasMoreOnServer: stream.resolvedHasMoreMessages,
          loadingOlderMessages: stream.resolvedLoadingOlderMessages,
          onLoadOlderMessages: stream.loadOlderMessages,
          onBackfillToAnchor: stream.backfillToAnchor,
          onLoadMessagesToSeq: stream.loadMessagesToSeq,
          onSearchHit: onSearchHit ?? noop,
          focusMessageId,
          focusTargetSeq,
          focusMessageSeq,
          onFocusMessageHandled,
        });
        if (withScroll) {
          scroll.timelineRef.current = dom.scroller as never;
          dom.setVisibleIds(scroll.visibleItems.flatMap((it) => it.kind === "message" && it.message ? [it.message.id] : []));
        }
        latestScroll = scroll;
        return null;
      }

      const root = createRoot(dom.container as unknown as Element);
      const render = (props: Parameters<typeof Harness>[0]) => act(async () => { root.render(React.createElement(Harness, props)); });

      try {
        // 1. Hot cache + mid-sync m121 + reconnect 62..121 must NOT fabricate continuity (no missing 61, hasMore=true).
        //    Also verifies pre-ready refreshTopicSnapshot never grants authoritative read eligibility.
        const tpGap = makeTopic({ id: "tp-gap", unreadCount: 3, lastReadSeq: 57 });
        cacheMod.setCached(`${cacheMod.VIEW_CACHE_KEYS.topicMessagesPrefix}tp-gap`, {
          items: seqMsgs("tp-gap", 1, 60), activeAgents: [], hasMore: false, oldestSeq: 1,
        });
        const pendingFirst = Promise.withResolvers<SnapResp>();
        let gapReq = 0;
        listHandler = async () => (++gapReq === 1 ? pendingFirst.promise : { messages: seqMsgs("tp-gap", 62, 121), hasMore: true, oldestSeq: 62, activeAgents: [] });
        await render({ topic: tpGap, topics: [tpGap], viewedId: "tp-gap" });
        assert.equal(readCalls.length, 0, "cached render must not fire read");
        await act(async () => { void latestStream.refreshTopicSnapshot("tp-gap"); });
        await drain();
        assert.equal(latestStream.resolvedTopicMessagesAuthoritative, false, "pre-ready refresh must not mark authoritative");
        assert.equal(readCalls.length, 0);

        const esGap = FakeEventSource.instances.at(-1)!;
        gapReq = 0;
        await act(async () => { esGap.emit("ready", {}); });
        await act(async () => { esGap.emit("message_created", makeMessage({ id: "m121", topicId: "tp-gap", seq: 121, status: "streaming", content: "" })); });
        // Reconnect before first snapshot settles -> baseline must stay pure 1..60 (unpolluted by m121).
        await act(async () => { esGap.emit("ready", {}); });
        await drain(() => latestStream.resolvedTopicMessagesAuthoritative);
        assert.equal(latestStream.resolvedTopicMessages.length, 60);
        assert.equal(latestStream.resolvedTopicMessages[0].seq, 62);
        assert.equal(latestStream.resolvedHasMoreMessages, true);
        assert.deepEqual(readCalls, [{ topicId: "tp-gap", upToSeq: 121 }]);

        // 2. Reconnect mid-flight suspends authoritative read; failed read retries on refocus;
        //    buffered idle & queue v2 & monotonic lastEventAt survive stale REST snapshot.
        readCalls.length = 0;
        nextReadOk = false;
        const tpSync = makeTopic({ id: "tp-sync", unreadCount: 2, lastReadSeq: 58 });
        const snap2 = Promise.withResolvers<SnapResp>();
        let syncPhase = 0;
        listHandler = async () => (++syncPhase === 1
          ? { messages: seqMsgs("tp-sync", 1, 60), hasMore: false, oldestSeq: 1, activeAgents: [] }
          : snap2.promise);
        await render({ topic: tpSync, topics: [tpSync], viewedId: "tp-sync" });
        const esSync = FakeEventSource.instances.at(-1)!;
        await act(async () => { esSync.emit("ready", {}); });
        await drain(() => readCalls.length === 1);
        assert.deepEqual(readCalls, [{ topicId: "tp-sync", upToSeq: 60 }]);

        // First /read failed (500) -> blur then refocus retries read and succeeds.
        nextReadOk = true;
        await render({ topic: tpSync, topics: [tpSync], viewedId: null });
        await render({ topic: tpSync, topics: [tpSync], viewedId: "tp-sync" });
        await drain(() => readCalls.length === 2);
        assert.deepEqual(readCalls, [{ topicId: "tp-sync", upToSeq: 60 }, { topicId: "tp-sync", upToSeq: 60 }]);

        // Reconnect starts (snap2 pending) -> m122 done arrives mid-recovery must NOT fire read yet!
        await act(async () => { esSync.emit("ready", {}); });
        await act(async () => {
          esSync.emit("message_done", makeMessage({ id: "m122", topicId: "tp-sync", seq: 122, content: "done" }));
          esSync.emit("agent_status", { agentId: "claude", status: "idle" });
          esSync.emit("queue_updated", { topicId: "tp-sync", revision: 2, paused: true, items: [], activeAgentIds: [] });
        });
        await drain();
        assert.equal(readCalls.length, 2, "must not advance read watermark while reconnect snapshot is in flight");

        await act(async () => {
          snap2.resolve({
            messages: seqMsgs("tp-sync", 62, 121),
            hasMore: true,
            oldestSeq: 62,
            activeAgents: ["claude"],
            queue: { topicId: "tp-sync", revision: 1, paused: false, items: [], activeAgentIds: ["claude"] },
          });
        });
        await drain(() => readCalls.length === 3);
        assert.deepEqual(readCalls[2], { topicId: "tp-sync", upToSeq: 122 });
        assert.deepEqual(latestStream.resolvedActiveAgents, []);
        assert.equal(latestStream.topicQueue?.revision, 2);

        // 3. Empty or streaming-only snapshots NEVER emit watermark-less POST /read {};
        //    terminal first SSE error (403 CLOSED) triggers at most 1 bounded REST fallback.
        readCalls.length = 0;
        const tpEmpty = makeTopic({ id: "tp-empty", unreadCount: 1, lastReadSeq: 0 });
        listHandler = async () => ({ messages: [makeMessage({ id: "ms1", topicId: "tp-empty", seq: 1, status: "streaming" })], hasMore: false, oldestSeq: 1, activeAgents: [] });
        await render({ topic: tpEmpty, topics: [tpEmpty], viewedId: "tp-empty" });
        await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        await drain(() => latestStream.resolvedTopicMessagesAuthoritative);
        assert.equal(readCalls.length, 0, "streaming-only authoritative snapshot must not fire POST /read {}");

        listCalls = 0;
        const tp403 = makeTopic({ id: "tp-403", unreadCount: 1, lastReadSeq: 0 });
        listHandler = async () => ({ messages: seqMsgs("tp-403", 1, 2), hasMore: false, oldestSeq: 1, activeAgents: [] });
        await render({ topic: tp403, topics: [tp403], viewedId: "tp-403" });
        const es403 = FakeEventSource.instances.at(-1)!;
        es403.readyState = 2;
        await act(async () => { es403.emit("error", ""); es403.emit("error", ""); });
        await drain(() => latestStream.resolvedTopicMessages.length === 2);
        assert.equal(listCalls, 1);
        assert.equal(latestStream.resolvedTopicMessagesAuthoritative, false);

        // 4. Cached m20 evicted by authoritative replacement 62..121 unlocks & backfills m20 to exact 3px DOM offset;
        //    continuous 500 on history pagination halts after 1 attempt (no infinite retry loop).
        const tpAnchor = makeTopic({ id: "tp-anchor", unreadCount: 0, lastReadSeq: 121 });
        scrollMemMod.setTopicScrollSnapshot("tp-anchor", { atBottom: false, scrollTop: 997, anchorId: "m20", anchorOffset: 3 }, true);
        cacheMod.setCached(`${cacheMod.VIEW_CACHE_KEYS.topicMessagesPrefix}tp-anchor`, {
          items: seqMsgs("tp-anchor", 1, 60), activeAgents: [], hasMore: false, oldestSeq: 1,
        });
        listHandler = async (url) => {
          const before = Number(url.searchParams.get("beforeSeq") || "0");
          if (before === 0) return { messages: seqMsgs("tp-anchor", 62, 121), hasMore: true, oldestSeq: 62, activeAgents: [] };
          return { messages: seqMsgs("tp-anchor", 1, 61), hasMore: false, oldestSeq: 1, activeAgents: [] };
        };
        await render({ topic: tpAnchor, topics: [tpAnchor], viewedId: "tp-anchor", withScroll: true });
        assert.equal(dom.anchorOffset("m20"), 3, "cache paint initially anchors m20 at 3px");
        await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        await drain(() => latestScroll.visibleItems.some((it) => it.kind === "message" && it.message?.id === "m20") && dom.anchorOffset("m20") === 3);
        assert.equal(dom.anchorOffset("m20"), 3, "authoritative replacement must backfill m20 and restore 3px DOM offset");

        // Persistent 500 on older page stops after 1 bounded attempt.
        const tp500 = makeTopic({ id: "tp-500", unreadCount: 0, lastReadSeq: 121 });
        scrollMemMod.setTopicScrollSnapshot("tp-500", { atBottom: false, scrollTop: 997, anchorId: "m20", anchorOffset: 3 }, true);
        let errPageCalls = 0;
        listHandler = async (url) => {
          const before = Number(url.searchParams.get("beforeSeq") || "0");
          if (before === 0) return { messages: seqMsgs("tp-500", 62, 121), hasMore: true, oldestSeq: 62, activeAgents: [] };
          errPageCalls += 1;
          return { messages: [], hasMore: true, status: 500 };
        };
        await render({ topic: tp500, topics: [tp500], viewedId: "tp-500", withScroll: true });
        await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        await drain(undefined, 8);
        assert.equal(errPageCalls, 1, "500 on backfill page must terminate after 1 request without looping");

        // Each new inbox click can retry the same unloaded ID after restoration.
        const handled: number[] = [];
        for (const focusMessageSeq of [1, 2]) {
          await render({
            topic: tp500, topics: [tp500], viewedId: "tp-500", withScroll: true,
            focusMessageId: "m20", focusMessageSeq, onFocusMessageHandled: (seq) => handled.push(seq!),
          });
          await drain();
          assert.equal(errPageCalls, 1 + focusMessageSeq);
        }
        assert.deepEqual(handled, [1, 2]);

        // 5. Tokenized pagination lock across A -> B -> A prevents late first-visit page from releasing second-visit lock.
        const tpLockA = makeTopic({ id: "tp-lock-a", unreadCount: 0, lastReadSeq: 120 });
        const tpLockB = makeTopic({ id: "tp-lock-b", unreadCount: 0, lastReadSeq: 10 });
        const slowA1 = Promise.withResolvers<SnapResp>();
        const slowA2 = Promise.withResolvers<SnapResp>();
        let olderA = 0;
        listHandler = async (url) => {
          if (url.pathname.includes("/tp-lock-b/")) return { messages: seqMsgs("tp-lock-b", 1, 10), hasMore: false, oldestSeq: 1, activeAgents: [] };
          if (!Number(url.searchParams.get("beforeSeq") || "0")) return { messages: seqMsgs("tp-lock-a", 61, 120), hasMore: true, oldestSeq: 61, activeAgents: [] };
          return ++olderA === 1 ? slowA1.promise : slowA2.promise;
        };
        await render({ topic: tpLockA, topics: [tpLockA, tpLockB], viewedId: "tp-lock-a" });
        await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        await drain(() => latestStream.resolvedTopicMessagesAuthoritative);
        await act(async () => { void latestStream.loadOlderMessages(); });
        await render({ topic: tpLockB, topics: [tpLockA, tpLockB], viewedId: "tp-lock-b" });
        await render({ topic: tpLockA, topics: [tpLockA, tpLockB], viewedId: "tp-lock-a" });
        await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        await drain(() => latestStream.resolvedTopicMessagesAuthoritative);
        await act(async () => { void latestStream.loadOlderMessages(); });
        await act(async () => { slowA1.resolve({ messages: seqMsgs("tp-lock-a", 1, 60), hasMore: false, oldestSeq: 1, activeAgents: [] }); });
        await drain();
        await act(async () => { void latestStream.loadOlderMessages(); });
        assert.equal(olderA, 2, "stale A1 response must not release active A2 pagination lock");
        await act(async () => { slowA2.resolve({ messages: seqMsgs("tp-lock-a", 1, 60), hasMore: false, oldestSeq: 1, activeAgents: [] }); });
        await drain(() => latestStream.resolvedTopicMessages.length === 120);
        assert.equal(latestStream.resolvedLoadingOlderMessages, false);

        // 6. refreshTopicSnapshot racing with both backfill APIs across same-tick, delete-after-prepend,
        //    failed-refresh recovery, continuous snapshot, and window-shift-left (no resurrection or stale overwrite).
        for (const mode of ["toSeq", "older"] as const) {
          const triggerPage = () => (mode === "toSeq" ? latestStream.loadMessagesToSeq(10) : latestStream.loadOlderMessages());
          const tidA = `tp-race-a-${mode}`;
          const tpA = makeTopic({ id: tidA, unreadCount: 0, lastReadSeq: 120 });
          const snapFail = Promise.withResolvers<SnapResp>();
          const snapOk = Promise.withResolvers<SnapResp>();
          const pageA = Promise.withResolvers<SnapResp>();
          let sCalls = 0;
          listHandler = async (url) => {
            if (!Number(url.searchParams.get("beforeSeq") || "0")) {
              sCalls += 1;
              if (sCalls === 1) return { messages: seqMsgs(tidA, 61, 120), hasMore: true, oldestSeq: 61, activeAgents: [] };
              return sCalls === 2 ? snapFail.promise : snapOk.promise;
            }
            return pageA.promise;
          };
          await render({ topic: tpA, topics: [tpA], viewedId: tidA });
          const esA = FakeEventSource.instances.at(-1)!;
          await act(async () => { esA.emit("ready", {}); });
          await drain(() => latestStream.resolvedTopicMessagesAuthoritative);

          // Same-tick completion + SSE delete of m10 + failed first refresh followed by second refresh.
          await act(async () => {
            const r1 = latestStream.refreshTopicSnapshot(tidA);
            const p1 = triggerPage();
            pageA.resolve({ messages: seqMsgs(tidA, 1, 60), hasMore: false, oldestSeq: 1, activeAgents: [] });
            snapFail.resolve({ messages: [], hasMore: false, status: 500 });
            await Promise.all([r1, p1]);
          });
          await act(async () => { esA.emit("message_deleted", { messageId: "m10" }); });
          await drain(() => !latestStream.resolvedTopicMessages.some((m) => m.id === "m10"));
          await act(async () => {
            const r2 = latestStream.refreshTopicSnapshot(tidA);
            snapOk.resolve({ messages: seqMsgs(tidA, 62, 121), hasMore: true, oldestSeq: 62, activeAgents: [] });
            await r2;
          });
          await drain(() => latestStream.resolvedTopicMessages.at(-1)?.seq === 121);
          assert.equal(latestStream.resolvedTopicMessages[0]?.seq, 1, `${mode}: must keep 1..60 across same-tick + retry refresh`);
          assert.equal(latestStream.resolvedTopicMessages.some((m) => m.id === "m10"), false, `${mode}: must not resurrect deleted m10`);
          assert.equal(latestStream.resolvedTopicMessages.length, 120);

          // Window shifts left to #59 (m60 deleted, m59 updated) before late older page arrives: must not resurrect m60 or overwrite m59.
          const tidShift = `tp-shift-${mode}`;
          const tpShift = makeTopic({ id: tidShift, unreadCount: 0, lastReadSeq: 120 });
          const shiftPage = Promise.withResolvers<SnapResp>();
          const shiftSnap = Promise.withResolvers<SnapResp>();
          sCalls = 0;
          listHandler = async (url) => {
            if (!Number(url.searchParams.get("beforeSeq") || "0")) {
              return ++sCalls === 1
                ? { messages: seqMsgs(tidShift, 61, 120), hasMore: true, oldestSeq: 61, activeAgents: [] }
                : shiftSnap.promise;
            }
            return shiftPage.promise;
          };
          await render({ topic: tpShift, topics: [tpShift], viewedId: tidShift });
          await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
          await drain(() => latestStream.resolvedTopicMessagesAuthoritative);
          await act(async () => {
            const pShift = triggerPage();
            const rShift = latestStream.refreshTopicSnapshot(tidShift);
            const shifted = [makeMessage({ id: "m59", topicId: tidShift, seq: 59, content: "fresh-59" }), ...seqMsgs(tidShift, 61, 120)];
            shiftSnap.resolve({ messages: shifted, hasMore: true, oldestSeq: 59, activeAgents: [] });
            await rShift;
            shiftPage.resolve({ messages: seqMsgs(tidShift, 1, 60), hasMore: false, oldestSeq: 1, activeAgents: [] });
            await pShift;
          });
          await drain();
          assert.equal(latestStream.resolvedTopicMessages.some((m) => m.id === "m60"), false, `${mode}: late page must not resurrect deleted m60`);
          assert.equal(latestStream.resolvedTopicMessages.find((m) => m.id === "m59")?.content, "fresh-59", `${mode}: late page must not overwrite fresh m59`);
        }

        // 7. Focus jump feedback: targetSeq > maxLoadedSeq warns "not synced"; late 500 from superseded focus
        //    must never re-emit toast or invoke onFocusMessageHandled out of order.
        const tpToast = makeTopic({ id: "tp-toast", unreadCount: 0, lastReadSeq: 120 });
        const delayed500 = Promise.withResolvers<SnapResp>();
        listHandler = async (url) => {
          if (!Number(url.searchParams.get("beforeSeq") || "0")) {
            return { messages: seqMsgs("tp-toast", 61, 120), hasMore: true, oldestSeq: 61, activeAgents: [] };
          }
          return delayed500.promise;
        };
        await render({ topic: tpToast, topics: [tpToast], viewedId: "tp-toast", withScroll: true });
        await act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        await drain(() => latestStream.resolvedTopicMessagesAuthoritative);

        toastMod.resetToastsForTest();
        const handledSeqs: number[] = [];
        const onHandled = (s?: number) => { if (s !== undefined) handledSeqs.push(s); };
        await render({
          topic: tpToast, topics: [tpToast], viewedId: "tp-toast", withScroll: true,
          focusMessageId: "m130", focusTargetSeq: 130, focusMessageSeq: 1, onFocusMessageHandled: onHandled,
        });
        await drain(() => handledSeqs.includes(1));
        assert.match(toastMod.getToasts().find((x) => x.key === "chat-jump-seq")?.title ?? "", /尚未同步|synced/);

        // Start a delayed 500 backfill (#2), supersede it with an already-loaded hit (#3), then settle the delayed 500.
        await render({
          topic: tpToast, topics: [tpToast], viewedId: "tp-toast", withScroll: true,
          focusMessageId: "m10", focusTargetSeq: 10, focusMessageSeq: 2, onFocusMessageHandled: onHandled,
        });
        await drain(() => latestStream.resolvedLoadingOlderMessages);
        await render({
          topic: tpToast, topics: [tpToast], viewedId: "tp-toast", withScroll: true,
          focusMessageId: "m115", focusTargetSeq: 115, focusMessageSeq: 3, onFocusMessageHandled: onHandled,
        });
        await act(async () => { delayed500.resolve({ messages: [], hasMore: true, status: 500 }); });
        await drain();
        assert.equal(handledSeqs.includes(2), false, "superseded delayed 500 must not fire onFocusMessageHandled(2)");
        assert.equal(toastMod.getToasts().some((x) => x.key === "chat-jump-seq"), false, "superseded delayed 500 must not re-pop jump toast");

        // 8. Re-entering with a stale non-bottom snapshot that now lands at bottom promotes scrollMemory to atBottom=true,
        //    and returning with atBottom=true after visiting an empty topic resets any stale hidden-tail window to live tail.
        const tpRepin = makeTopic({ id: "tp-repin", unreadCount: 0, lastReadSeq: 160 });
        const tpBlank = makeTopic({ id: "tp-blank", unreadCount: 0, lastReadSeq: 0 });
        const repinMsgs = seqMsgs("tp-repin", 1, 160);
        scrollMemMod.setTopicScrollSnapshot("tp-repin", { atBottom: false, scrollTop: 11580, anchorId: "m159", anchorOffset: 10 }, true);
        cacheMod.setCached(`${cacheMod.VIEW_CACHE_KEYS.topicMessagesPrefix}tp-repin`, {
          items: repinMsgs, activeAgents: [], hasMore: false, oldestSeq: 1,
        });
        listHandler = async (url) => {
          if (url.pathname.includes("tp-blank")) return { messages: [], hasMore: false, oldestSeq: 0, activeAgents: [] };
          return { messages: repinMsgs, hasMore: false, oldestSeq: 1, activeAgents: [] };
        };
        await render({ topic: tpRepin, topics: [tpRepin, tpBlank], viewedId: "tp-repin", withScroll: true });
        assert.equal(scrollMemMod.getTopicScrollSnapshot("tp-repin")?.atBottom, true, "bottom-promoted restore must clear stale atBottom=false snapshot");

        // Seed a hidden-tail window on tp-repin (anchor at m5 > HISTORY_WINDOW_MAX_JUMP_SPAN), bounce through empty tp-blank, then return with atBottom=true.
        scrollMemMod.setTopicScrollSnapshot("tp-repin", { atBottom: false, scrollTop: 200, anchorId: "m5", anchorOffset: 0 }, true);
        await render({ topic: tpBlank, topics: [tpRepin, tpBlank], viewedId: "tp-blank", withScroll: true });
        await render({ topic: tpRepin, topics: [tpRepin, tpBlank], viewedId: "tp-repin", withScroll: true });
        assert.ok(latestScroll.visibleRange.endIndex < latestScroll.timelineItems.length, "deep anchor should mount bounded hidden-tail window");
        await render({ topic: tpBlank, topics: [tpRepin, tpBlank], viewedId: "tp-blank", withScroll: true });
        scrollMemMod.setTopicScrollSnapshot("tp-repin", { atBottom: true, scrollTop: 12000 }, true);
        await render({ topic: tpRepin, topics: [tpRepin, tpBlank], viewedId: "tp-repin", withScroll: true });
        assert.equal(latestScroll.visibleRange.endIndex, latestScroll.timelineItems.length, "atBottom restore after empty topic must snap stale hidden-tail window back to live tail");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    restore();
  }
});
