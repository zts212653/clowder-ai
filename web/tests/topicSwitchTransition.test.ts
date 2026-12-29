import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { Message, Topic } from "../src/lib/api.ts";
import { FakeEventSource, createMinimalReactDom, makeMessage, makeTopic, withViteSSR } from "./_helpers.ts";

test("useTopicSwitchTransition releases exit phase on timeout, load failure, and topic switch", async (t) => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  t.mock.timers.enable({ apis: ["setTimeout"] });

  try {
    await withViteSSR(async (vite) => {
      const mod = (await vite.ssrLoadModule(
        "/src/components/chat/useTopicSwitchTransition.ts",
      )) as typeof import("../src/components/chat/useTopicSwitchTransition.ts");

      let latest!: ReturnType<typeof mod.useTopicSwitchTransition<string>>;

      function Harness(props: { topicId: string; messagesLoaded: boolean; loadFailed?: boolean; view: string }) {
        latest = mod.useTopicSwitchTransition({
          topicId: props.topicId,
          messagesLoaded: props.messagesLoaded,
          loadFailed: props.loadFailed,
          currentView: props.view,
        });
        return null;
      }

      const root = createRoot(dom.container as unknown as Element);
      const render = (props: Parameters<typeof Harness>[0]) =>
        act(async () => {
          root.render(React.createElement(Harness, props));
        });

      try {
        // Initial loaded topic A
        await render({ topicId: "A", messagesLoaded: true, view: "view-A" });
        assert.equal(latest.phase, "idle");
        assert.equal(latest.displayView, "view-A");

        // Switch to cold topic B: enters exiting holding view-A, then shows beam at 95ms
        await render({ topicId: "B", messagesLoaded: false, view: "view-B-empty" });
        assert.equal(latest.phase, "exiting");
        assert.equal(latest.displayView, "view-A");
        assert.notEqual(mod.resolveTopicSwitchExitClass(latest.phase, latest.direction), "");

        await act(async () => {
          t.mock.timers.tick(mod.SWITCH_BEAM_DELAY_MS);
        });
        assert.equal(latest.showBeam, true);
        assert.equal(latest.phase, "exiting");

        // Exceeding SWITCH_EXIT_MAX_WAIT_MS clears blurred exit state & drops stale view-A while keeping beam
        await act(async () => {
          t.mock.timers.tick(mod.SWITCH_EXIT_MAX_WAIT_MS);
        });
        assert.equal(latest.phase, "idle");
        assert.equal(mod.resolveTopicSwitchExitClass(latest.phase, latest.direction), "");
        assert.equal(latest.displayView, "view-B-empty");
        assert.equal(latest.showBeam, true);

        // A slow response should not leave the empty timeline with only a beam.
        await act(async () => { t.mock.timers.tick(4_000); });
        assert.equal(latest.showBeam, false);
        assert.equal(latest.showRetry, true);
        await act(async () => { latest.restartWait(); });
        assert.equal(latest.showRetry, false);
        assert.equal(latest.displayView, "view-B-empty");
        await act(async () => { t.mock.timers.tick(4_000); });
        assert.equal(latest.showRetry, true);

        // When B finally finishes loading, it still glides in cleanly and hides the beam
        await render({ topicId: "B", messagesLoaded: true, view: "view-B-loaded" });
        assert.equal(latest.phase, "entering");
        assert.equal(latest.displayView, "view-B-loaded");
        assert.equal(latest.showBeam, false);
        assert.equal(latest.showRetry, false);

        // Switch to cold topic C and immediately fail: exit phase and beam clear at once
        await render({ topicId: "C", messagesLoaded: false, view: "view-C-empty" });
        assert.equal(latest.phase, "exiting");
        await render({ topicId: "C", messagesLoaded: false, loadFailed: true, view: "view-C-error" });
        assert.equal(latest.phase, "idle");
        assert.equal(latest.displayView, "view-C-error");
        assert.equal(latest.showBeam, false);

        // Switching to cached A and back to cold C resets transition state cleanly
        await render({ topicId: "A", messagesLoaded: true, view: "view-A" });
        assert.equal(latest.phase, "entering");
        await render({ topicId: "C", messagesLoaded: false, view: "view-C-empty" });
        assert.equal(latest.phase, "exiting");
        assert.equal(latest.displayView, "view-A");
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  } finally {
    t.mock.timers.reset();
    restore();
  }
});

test("useTopicStream recovers cold topics from stalled SSE, transient fetch error, and manual retry", async (t) => {
  const dom = createMinimalReactDom();
  FakeEventSource.reset();
  const restore = dom.install();
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };

  try {
    await withViteSSR(async (vite) => {
      const streamMod = (await vite.ssrLoadModule(
        "/src/hooks/useTopicStream.ts",
      )) as typeof import("../src/hooks/useTopicStream.ts");
      const cacheMod = await vite.ssrLoadModule("/src/lib/viewCache.ts");
      cacheMod.clearViewCache();

      let listHandler: (url: URL) => Promise<{ status?: number; messages: Message[]; hasMore?: boolean }> =
        async () => ({ messages: [], hasMore: false });
      const stalled: AbortSignal[] = [];
      let lastSignal: AbortSignal | undefined;
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname.endsWith("/partial/messages") && stalled.length < 2) {
          const signal = init!.signal!;
          stalled.push(signal);
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"messages":['));
              signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
            },
          }));
        }
        if (url.pathname.endsWith("/messages")) {
          lastSignal = init?.signal ?? undefined;
          const res = await listHandler(url);
          return Response.json(res, { status: res.status ?? 200 });
        }
        if (url.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
        return Response.json({});
      });

      const noop = () => {};
      const noopAsync = async () => {};
      let latest!: ReturnType<typeof streamMod.useTopicStream>;

      function Harness({ topic, topics }: { topic: Topic | null; topics: Topic[] }) {
        const activeIdRef = React.useRef<string | null>(topic?.id ?? null);
        activeIdRef.current = topic?.id ?? null;
        const creatingRef = React.useRef(false);
        const topicsRef = React.useRef(topics);
        topicsRef.current = topics;
        const extRef = React.useRef<Topic | null>(null);
        latest = streamMod.useTopicStream({
          activeTopic: topic,
          activeTopicId: topic?.id ?? null,
          activeTopicIdRef: activeIdRef,
          creatingNewTopicRef: creatingRef,
          topicsRef,
          externalTopicRef: extRef,
          activeViewedTopicId: topic?.id ?? null,
          topics,
          setActiveTopicId: noop,
          setLoginRequest: noop,
          markReadIfVisible: noopAsync,
          refreshTopics: noopAsync,
          scheduleWorktreeRefresh: noop,
          onTopicUpdated: noop,
          removeKnownTopic: noop,
        });
        return null;
      }

      const root = createRoot(dom.container as unknown as Element);
      const render = (topic: Topic | null, topics: Topic[]) =>
        act(async () => {
          root.render(React.createElement(Harness, { topic, topics }));
        });

      try {
        // 1. Stalled SSE (no ready, no error): cold fallback timer loads messages via REST
        const tpStall = makeTopic({ id: "tp-stall" });
        listHandler = async () => ({
          messages: [makeMessage({ id: "m1", topicId: "tp-stall", seq: 1, content: "hello" })],
          hasMore: false,
        });
        await render(tpStall, [tpStall]);
        assert.equal(latest.resolvedTopicMessagesLoaded, false);
        assert.equal(latest.resolvedTopicMessagesLoadError, false);

        await act(async () => {
          t.mock.timers.tick(streamMod.COLD_SSE_READY_FALLBACK_MS);
        });
        await flushMicrotasks();
        assert.equal(latest.resolvedTopicMessagesLoaded, true);
        assert.equal(latest.resolvedTopicMessagesAuthoritative, false);
        assert.equal(latest.resolvedTopicMessages.length, 1);

        // Late SSE ready upgrades to authoritative
        await act(async () => {
          FakeEventSource.instances.at(-1)!.emit("ready", {});
        });
        await flushMicrotasks();
        assert.equal(latest.resolvedTopicMessagesAuthoritative, true);

        // 2. Transient 500 on initial ready snapshot auto-retries and succeeds
        const tpTransient = makeTopic({ id: "tp-transient" });
        let transientCalls = 0;
        listHandler = async () => {
          transientCalls += 1;
          if (transientCalls === 1) return { status: 500, messages: [] };
          return {
            messages: [makeMessage({ id: "m2", topicId: "tp-transient", seq: 1, content: "recovered" })],
            hasMore: false,
          };
        };
        await render(tpTransient, [tpStall, tpTransient]);
        await act(async () => {
          FakeEventSource.instances.at(-1)!.emit("ready", {});
        });
        await flushMicrotasks();
        assert.equal(latest.resolvedTopicMessagesLoaded, false);
        assert.equal(latest.resolvedTopicMessagesLoadError, false);

        await act(async () => {
          t.mock.timers.tick(streamMod.COLD_SNAPSHOT_RETRY_DELAYS_MS[0]);
        });
        await flushMicrotasks();
        assert.equal(transientCalls, 2);
        assert.equal(latest.resolvedTopicMessagesLoaded, true);
        assert.equal(latest.resolvedTopicMessagesLoadError, false);

        // 3. Persistent 500 exhausts retries -> sets loadError -> retryLoadMessages recovers cleanly
        const tpFail = makeTopic({ id: "tp-fail" });
        let shouldFail = true;
        listHandler = async () =>
          shouldFail
            ? { status: 500, messages: [] }
            : {
                messages: [makeMessage({ id: "m3", topicId: "tp-fail", seq: 1, content: "after-retry" })],
                hasMore: false,
              };
        const esBeforeFail = FakeEventSource.instances.length;
        await render(tpFail, [tpStall, tpTransient, tpFail]);
        await act(async () => {
          FakeEventSource.instances.at(-1)!.emit("ready", {});
        });
        await flushMicrotasks();
        for (const delay of streamMod.COLD_SNAPSHOT_RETRY_DELAYS_MS) {
          await act(async () => {
            t.mock.timers.tick(delay);
          });
          await flushMicrotasks();
        }
        assert.equal(latest.resolvedTopicMessagesLoaded, false);
        assert.equal(latest.resolvedTopicMessagesLoadError, true);

        // Manual retry resets error, opens a fresh EventSource, and loads messages
        shouldFail = false;
        await act(async () => {
          latest.retryLoadMessages();
        });
        assert.equal(latest.resolvedTopicMessagesLoadError, false);
        assert.equal(FakeEventSource.instances.length, esBeforeFail + 2);
        await act(async () => {
          FakeEventSource.instances.at(-1)!.emit("ready", {});
        });
        await flushMicrotasks();
        assert.equal(latest.resolvedTopicMessagesLoaded, true);
        assert.equal(latest.resolvedTopicMessagesLoadError, false);
        assert.equal(latest.resolvedTopicMessages[0]?.content, "after-retry");

        // A 200 with a stalled body must still time out. Leaving during the
        // next attempt cancels it and cannot poison the next visit.
        const partial = makeTopic({ id: "partial" });
        const ready = () => act(async () => { FakeEventSource.instances.at(-1)!.emit("ready", {}); });
        const { SNAPSHOT_FETCH_TIMEOUT_MS } = await vite.ssrLoadModule("/src/hooks/topicStreamEcho.ts");
        await render(partial, [partial]);
        await ready();
        await flushMicrotasks();
        await act(async () => { t.mock.timers.tick(SNAPSHOT_FETCH_TIMEOUT_MS); });
        assert.equal(stalled[0].aborted, true);
        await act(async () => { t.mock.timers.tick(streamMod.COLD_SNAPSHOT_RETRY_DELAYS_MS[0]); });
        await flushMicrotasks();
        assert.equal(stalled.length, 2);
        await render(tpFail, [tpFail, partial]);
        assert.equal(stalled[1].aborted, true);
        listHandler = async () => ({ messages: [makeMessage({ topicId: partial.id, content: "fresh" })] });
        await render(partial, [tpFail, partial]);
        await ready();
        await flushMicrotasks();
        assert.equal(latest.resolvedTopicMessages[0]?.content, "fresh");
        assert.equal(latest.resolvedTopicMessagesLoadError, false);

        // SSE ready supersedes the fallback even if its transport ignores abort.
        const superseded = makeTopic({ id: "superseded" });
        const fallback = Promise.withResolvers<{ status: number; messages: Message[] }>();
        const current = Promise.withResolvers<{ messages: Message[] }>();
        listHandler = () => fallback.promise;
        await render(superseded, [superseded]);
        await act(async () => { t.mock.timers.tick(streamMod.COLD_SSE_READY_FALLBACK_MS); });
        const oldSignal = lastSignal;
        listHandler = () => current.promise;
        await ready();
        assert.equal(oldSignal?.aborted, true);
        assert.equal(lastSignal?.aborted, false);
        await act(async () => { fallback.resolve({ status: 403, messages: [] }); });
        assert.equal(latest.resolvedTopicMessagesLoadError, false);
        await act(async () => { current.resolve({ messages: [] }); });
        assert.equal(latest.resolvedTopicMessagesAuthoritative, true);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  } finally {
    t.mock.timers.reset();
    restore();
  }
});
