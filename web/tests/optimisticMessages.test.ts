import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ApiError } from "../src/lib/api/client.ts";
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

  d1.reject(new Error("relay offline"));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(getOptimisticEntry(id)?.status, "failed");
  assert.equal(failMsg, "relay offline");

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
