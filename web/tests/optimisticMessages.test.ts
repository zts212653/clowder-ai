import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "../src/lib/api/client.ts";
import { topicsApi } from "../src/lib/api/topics.ts";
import { relayClient } from "../src/lib/relayClient.ts";
import {
  PENDING_SPINNER_DELAY_MS,
  buildOptimisticScopeKey,
  dismissOptimisticMessage,
  getOptimisticEntry,
  getOptimisticMessages,
  mergeOptimisticMessages,
  purgeOptimisticMessagesForTopic,
  resetOptimisticMessagesForTest,
  retryOptimisticMessage,
  sendOptimisticMessage,
  type OptimisticPostResult,
} from "../src/lib/optimisticMessages.ts";
import { sortTimelineMessages } from "../src/lib/topicStream.ts";
import { createMinimalReactDom, makeMessage, withViteSSR } from "./_helpers.ts";

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("optimistic send appends at timeline tail, deduplicates SSE 1-to-1, and settles cleanly", async () => {
  resetOptimisticMessagesForTest();
  const scope = buildOptimisticScopeKey("host-1", "t-1");
  const confirmed = [makeMessage({ id: "m1", topicId: "t-1", seq: 5, senderType: "user", content: "earlier" })];

  const d1 = deferred<OptimisticPostResult>();
  const d2 = deferred<OptimisticPostResult>();
  let settledCount = 0;

  const id1 = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-1",
    afterMaxSeq: 5,
    content: "ok",
    attachmentIds: [],
    post: () => d1.promise,
    onSettled: () => { settledCount += 1; },
  });
  const id2 = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-1",
    afterMaxSeq: 5,
    content: "ok",
    attachmentIds: [],
    post: () => d2.promise,
    onSettled: () => { settledCount += 1; },
  });

  // Optimistic seq:0 bubbles must stay at the tail even after desktop sortTimelineMessages.
  const initialMerged = sortTimelineMessages(mergeOptimisticMessages(confirmed, getOptimisticMessages(scope)));
  assert.deepEqual(initialMerged.map((m) => m.id), ["m1", id1, id2]);

  // SSE delivers the first "ok" before HTTP POST resolves: suppress only 1 of the 2 duplicates.
  const withFirstSse = [
    ...confirmed,
    makeMessage({ id: "m6", topicId: "t-1", seq: 6, senderType: "user", content: "ok" }),
  ];
  const deduped = mergeOptimisticMessages(withFirstSse, getOptimisticMessages(scope));
  assert.deepEqual(deduped.map((m) => m.id), ["m1", "m6", id2]);

  d1.resolve({ message: withFirstSse[1] });
  await Promise.resolve();
  assert.equal(getOptimisticEntry(id1), undefined);
  assert.equal(settledCount, 1);

  d2.resolve({ message: makeMessage({ id: "m7", topicId: "t-1", seq: 7, senderType: "user", content: "ok" }) });
  await Promise.resolve();
  assert.equal(getOptimisticMessages(scope).length, 0);
  assert.equal(settledCount, 2);
});

test("optimistic send handles failure, retry with updated afterMaxSeq, messageSaved, dismiss, and topic purge", async () => {
  resetOptimisticMessagesForTest();
  const scope = buildOptimisticScopeKey("host-1", "t-2");
  let attempts = 0;
  let currentMaxSeq = 10;
  let failMsg = "";

  const d1 = deferred<OptimisticPostResult>();
  const d2 = deferred<OptimisticPostResult>();
  const id = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-2",
    afterMaxSeq: currentMaxSeq,
    getCurrentMaxSeq: () => currentMaxSeq,
    content: "ping",
    attachmentIds: [],
    post: () => {
      attempts += 1;
      return attempts === 1 ? d1.promise : d2.promise;
    },
    onFailure: (m) => { failMsg = m; },
  });

  d1.reject(new ApiError(400, "invalid recipient"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(id)?.status, "failed");
  assert.equal(getOptimisticEntry(id)?.uncertain, false);
  assert.equal(failMsg, "invalid recipient");

  currentMaxSeq = 14;
  retryOptimisticMessage(id);
  assert.equal(getOptimisticEntry(id)?.status, "sending");
  assert.equal(getOptimisticEntry(id)?.afterMaxSeq, 14);

  d2.resolve({ message: makeMessage({ id: "m15", topicId: "t-2", seq: 15, senderType: "user", content: "ping" }) });
  await Promise.resolve();
  assert.equal(getOptimisticEntry(id), undefined);

  // ApiError with messageSaved=true must remove the optimistic placeholder instead of showing red "!".
  let savedErr = "";
  const idSaved = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-2",
    afterMaxSeq: 15,
    content: "saved-then-dispatch-fail",
    attachmentIds: [],
    post: () => Promise.reject(new ApiError(500, "dispatch failed", undefined, undefined, undefined, { messageSaved: true })),
    onSavedError: (err) => { savedErr = err.message; },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(idSaved), undefined);
  assert.equal(savedErr, "dispatch failed");

  // Dismiss and purge clean up cleanly.
  const idA = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-2",
    afterMaxSeq: 15,
    content: "a",
    attachmentIds: [],
    post: () => deferred<OptimisticPostResult>().promise,
  });
  const idB = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-2",
    afterMaxSeq: 15,
    content: "b",
    attachmentIds: [],
    post: () => deferred<OptimisticPostResult>().promise,
  });
  dismissOptimisticMessage(idA);
  assert.deepEqual(getOptimisticMessages(scope).map((e) => e.clientId), [idB]);
  purgeOptimisticMessagesForTopic("t-2");
  assert.equal(getOptimisticMessages(scope).length, 0);
});

test("OutgoingSendStatus stays silent under 1s, shows spinner at 1s, and red ! retries on click", async () => {
  const dom = createMinimalReactDom();
  const baseCreate = dom.doc.createElement as (tag: string) => Record<string, unknown>;
  const makeElem = (tag: string) => {
    const n = baseCreate(tag);
    const attrs: Record<string, string> = {};
    n.attrs = attrs;
    n.setAttribute = (k: string, v: string) => {
      attrs[k] = String(v);
      if (k === "class") n.className = String(v);
    };
    n.removeAttribute = (k: string) => { delete attrs[k]; };
    return n;
  };
  dom.doc.createElement = makeElem;
  dom.doc.createElementNS = (_ns: string, tag: string) => makeElem(tag);

  const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  dom.win.setTimeout = (fn: () => void, ms?: number) => {
    const entry = { fn, ms: ms ?? 0, cleared: false };
    scheduled.push(entry);
    return scheduled.length;
  };
  dom.win.clearTimeout = (id?: number) => {
    if (typeof id === "number" && scheduled[id - 1]) scheduled[id - 1].cleared = true;
  };
  const restore = dom.install();

  try {
    await withViteSSR(async (vite) => {
      const optMod = (await vite.ssrLoadModule("/src/lib/optimisticMessages.ts")) as typeof import("../src/lib/optimisticMessages.ts");
      const { OutgoingSendStatus } = (await vite.ssrLoadModule("/src/ui/OutgoingSendStatus.tsx")) as {
        OutgoingSendStatus: React.ComponentType<{ messageId: string; compact?: boolean }>;
      };

      optMod.resetOptimisticMessagesForTest();
      const d1 = deferred<OptimisticPostResult>();
      const d2 = deferred<OptimisticPostResult>();
      let postCalls = 0;
      const clientId = optMod.sendOptimisticMessage({
        scopeKey: "host:t-ui",
        topicId: "t-ui",
        afterMaxSeq: 1,
        content: "hello",
        attachmentIds: [],
        post: () => {
          postCalls += 1;
          return postCalls === 1 ? d1.promise : d2.promise;
        },
      });

      const container = dom.container as { childNodes: Array<Record<string, unknown>> };
      const root = createRoot(dom.container as unknown as Element);

      // t = 0ms: WeChat silent phase — no spinner, no red badge.
      await act(async () => {
        root.render(React.createElement(OutgoingSendStatus, { messageId: clientId }));
      });
      assert.equal(container.childNodes.length, 0);
      assert.ok(scheduled.some((t) => !t.cleared && t.ms > 0 && t.ms <= PENDING_SPINNER_DELAY_MS));

      // t = 1000ms: spinner appears.
      await act(async () => {
        for (const t of scheduled) {
          if (!t.cleared) t.fn();
        }
      });
      assert.equal(container.childNodes.length, 1);
      assert.equal(container.childNodes[0].className, "msg-send-pending");

      // Failure -> red "!" button appears; clicking retries and hides "!".
      await act(async () => {
        d1.reject(new Error("timeout"));
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(container.childNodes.length, 1);
      const failBtn = container.childNodes[0];
      assert.equal(failBtn.className, "msg-send-fail-btn");
      const propsKey = Object.keys(failBtn).find((k) => k.startsWith("__reactProps$"));
      assert.ok(propsKey, "expected React props on retry button");
      const onClick = (failBtn[propsKey] as { onClick?: (e: { stopPropagation: () => void }) => void }).onClick;
      assert.equal(typeof onClick, "function");

      await act(async () => {
        onClick!({ stopPropagation() {} });
      });
      assert.equal(postCalls, 2);
      assert.equal(container.childNodes.length, 0);

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    restore();
  }
});

test("SSE arrival before POST drop clears placeholder; uncertain retry verifies server without swallowing back-to-back duplicates", async () => {
  resetOptimisticMessagesForTest();
  const scope = buildOptimisticScopeKey("host-1", "t-uncertain");
  let confirmed: ReturnType<typeof makeMessage>[] = [];

  // 1. SSE arrives before POST fails with a transport drop -> must settle silently, zero red "!".
  const d1 = deferred<OptimisticPostResult>();
  let failCalls = 0;
  const id1 = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-uncertain",
    afterMaxSeq: 0,
    getConfirmedMessages: () => confirmed,
    content: "Review message",
    attachmentIds: [],
    post: () => d1.promise,
    onFailure: () => { failCalls += 1; },
  });
  const sseMsg = makeMessage({ id: "m-1", topicId: "t-uncertain", seq: 1, senderType: "user", content: "Review message" });
  confirmed = [sseMsg];
  d1.reject(new ApiError(0, "无法连接到本地服务，请确认服务正在运行", "network_error"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(id1), undefined);
  assert.equal(failCalls, 0);

  // 2. POST drops BEFORE SSE arrives -> uncertain failure; clicking retry verifies server and avoids duplicate POST.
  const d2 = deferred<OptimisticPostResult>();
  let post2Calls = 0;
  let settled2Id = "";
  const id2 = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-uncertain",
    afterMaxSeq: 1,
    getConfirmedMessages: () => confirmed,
    verifyUnsent: async () => [
      ...confirmed,
      makeMessage({ id: "m-2", topicId: "t-uncertain", seq: 2, senderType: "user", content: "hello" }),
    ],
    content: "hello",
    attachmentIds: [],
    post: () => {
      post2Calls += 1;
      return d2.promise;
    },
    onSettled: (res) => { settled2Id = res.message?.id ?? ""; },
  });
  d2.reject(new ApiError(0, "请求超时，请稍后重试", "timeout"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(id2)?.status, "failed");
  assert.equal(getOptimisticEntry(id2)?.uncertain, true);

  retryOptimisticMessage(id2);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(post2Calls, 1, "must not send a duplicate POST when server already has seq 2");
  assert.equal(settled2Id, "m-2");
  assert.equal(getOptimisticEntry(id2), undefined);

  // 3. Intentional back-to-back identical "ok" #1 (settled -> claimed) + "ok" #2 (uncertain drop) MUST retry #2.
  const settledOk1 = makeMessage({ id: "m-3", topicId: "t-uncertain", seq: 3, senderType: "user", content: "ok" });
  const settledOk2 = makeMessage({ id: "m-4", topicId: "t-uncertain", seq: 4, senderType: "user", content: "ok" });
  sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-uncertain",
    afterMaxSeq: 2,
    getConfirmedMessages: () => confirmed,
    content: "ok",
    attachmentIds: [],
    post: async () => ({ message: settledOk1 }),
  });
  let ok2Posts = 0;
  const ok2Id = sendOptimisticMessage({
    scopeKey: scope,
    topicId: "t-uncertain",
    afterMaxSeq: 2,
    getConfirmedMessages: () => [settledOk1],
    verifyUnsent: async () => [settledOk1],
    content: "ok",
    attachmentIds: [],
    post: async () => {
      ok2Posts += 1;
      if (ok2Posts === 1) throw new ApiError(0, "请求超时，请稍后重试", "timeout");
      return { message: settledOk2 };
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(ok2Id)?.status, "failed");
  retryOptimisticMessage(ok2Id);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ok2Posts, 2, "must not falsely match already-claimed #1 and swallow #2");
  assert.equal(getOptimisticEntry(ok2Id), undefined);

  // 4. Same text in a DIFFERENT topic must NEVER clear an uncertain send on topic A.
  const otherTopicMsg = makeMessage({ id: "m-other", topicId: "t-other", seq: 40, senderType: "user", content: "收到" });
  const crossDrop = deferred<OptimisticPostResult>();
  const crossId = sendOptimisticMessage({
    scopeKey: buildOptimisticScopeKey("host-1", "t-a"),
    topicId: "t-a",
    afterMaxSeq: 0,
    getConfirmedMessages: () => [otherTopicMsg],
    content: "收到",
    attachmentIds: [],
    post: () => crossDrop.promise,
  });
  crossDrop.reject(new ApiError(0, "无法连接到本地服务，请确认服务正在运行", "network_error"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(crossId)?.status, "failed");
});

test("postMessage keeps local attachments unbounded and gives remote attachments 65s instead of 25s", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const origFetch = globalThis.fetch;
  let capturedSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      capturedSignal = init?.signal ?? undefined;
      capturedSignal?.addEventListener("abort", () => reject(capturedSignal?.reason));
      setTimeout(() => resolve(Response.json({ message: { id: "done" } })), 70_000);
    })) as typeof globalThis.fetch;
  const rc = relayClient as unknown as {
    activeHostId: string;
    request: (path: string, init?: { timeoutMs?: number }) => Promise<{ ok: boolean; status: number; json: () => unknown }>;
  };
  const origHostId = rc.activeHostId;
  const origRequest = rc.request;
  let remoteTimeoutMs: number | undefined;
  try {
    const reqP = topicsApi.postMessage("t-att", "", { attachmentIds: ["file-1"] });
    mock.timers.tick(65_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(Boolean(capturedSignal?.aborted), false);
    mock.timers.tick(5_000);
    const res = await reqP;
    assert.equal(res.message.id, "done");

    rc.activeHostId = "remote-host";
    rc.request = async (_path, init) => {
      remoteTimeoutMs = init?.timeoutMs;
      return { ok: true, status: 201, json: () => ({ message: { id: "remote-done" } }) };
    };
    const remoteRes = await topicsApi.postMessage("t-att", "", { attachmentIds: ["file-1"] });
    assert.equal(remoteRes.message.id, "remote-done");
    assert.equal(remoteTimeoutMs, 65_000);
  } finally {
    rc.activeHostId = origHostId;
    rc.request = origRequest;
    globalThis.fetch = origFetch;
    mock.timers.reset();
  }
});

test("MobileUserMessage surfaces offline P2P direct errorText and resend controls", async () => {
  await withViteSSR(async (vite) => {
    const { MobileUserMessage } = (await vite.ssrLoadModule("/src/components/mobile/MobileUserMessage.tsx")) as {
      MobileUserMessage: React.ComponentType<Record<string, unknown>>;
    };
    const offlineMsg = makeMessage({
      id: "m-offline",
      topicId: "tp-friend",
      seq: 3,
      senderType: "user",
      peerTopicId: "friend:peer-b",
      peerDirection: "out",
      content: "Review message",
      eventMeta: { sourceId: "friend:peer-b", sourceName: "B", eventType: "friend_direct", topicKey: "|via=offline|cat=|src=human" },
      errorText: "B 当前离线，消息未送达",
    });
    const html = renderToStaticMarkup(
      React.createElement(MobileUserMessage, {
        msg: offlineMsg,
        topicId: "tp-friend",
        agents: [],
        copied: false,
        workPreview: null,
        openWork: () => {},
        onOpenFile: () => {},
        onFillComposer: () => {},
        onOpenLightbox: () => {},
        onCopyText: () => {},
        onCopyUserMsg: () => {},
        orderedMessages: [offlineMsg],
      }),
    );
    assert.ok(html.includes("msg-send-fail-btn"), "expected red ! retry button on mobile offline message");
    assert.ok(html.includes("B 当前离线，消息未送达"), "expected offline errorText rendered");
    assert.ok(html.includes("m-direct-resend-btn"), "expected resend action button rendered");
  });
});
