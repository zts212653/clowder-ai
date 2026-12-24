import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundedLRU,
  SerialTaskQueue,
  computeVideoSeekTime,
  computeVideoThumbDimensions,
  formatVideoDuration,
  isPptxFile,
  normalizePptxCover,
  pickCoverColors,
} from "../src/lib/workCardCover.ts";

test("BoundedLRU evicts least recently used entry and distinguishes miss vs null", () => {
  const cache = new BoundedLRU<string, number | null>(2);
  assert.equal(cache.get("missing"), undefined);
  cache.set("a", null);
  cache.set("b", 2);
  assert.equal(cache.get("a"), null); // touch "a", so "b" is oldest
  cache.set("c", 3);
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), null);
  assert.equal(cache.get("c"), 3);
  assert.equal(cache.size, 2);
});

test("SerialTaskQueue runs max 1 task, cancels queued and RUNNING tasks immediately", async () => {
  const queue = new SerialTaskQueue();
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];

  const t1 = queue.enqueue(
    (ctx) =>
      new Promise<void>((resolve) => {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push("t1-start");
        const timer = setTimeout(() => {
          order.push("t1-timeout-should-not-fire");
          active--;
          resolve();
        }, 5000);
        ctx.onCancel(() => {
          clearTimeout(timer);
          order.push("t1-cancelled");
          active--;
          resolve();
        });
      }),
  );
  const t2 = queue.enqueue(async () => {
    order.push("t2-should-not-run");
  });
  const t3 = queue.enqueue(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push("t3-start");
    await new Promise((r) => setTimeout(r, 10));
    order.push("t3-end");
    active--;
  });

  t2.cancel();
  const started = Date.now();
  await new Promise((r) => setTimeout(r, 15));
  t1.cancel(); // cancel currently running task
  await Promise.all([t1.promise, t2.promise, t3.promise]);
  const elapsed = Date.now() - started;

  assert.equal(maxActive, 1);
  assert.ok(elapsed < 1000, `expected immediate cancellation, took ${elapsed}ms`);
  assert.deepEqual(order, ["t1-start", "t1-cancelled", "t3-start", "t3-end"]);
});

test("normalizePptxCover rejects missing/blank title even when slideCount exists", () => {
  assert.equal(normalizePptxCover({ kind: "none" }), null);
  assert.equal(normalizePptxCover({ kind: "pptx", slideCount: 12 }), null);
  assert.equal(normalizePptxCover({ kind: "pptx", slideCount: 12, title: "   " }), null);
  const valid = { kind: "pptx" as const, slideCount: 12, title: "真实标题" };
  assert.deepEqual(normalizePptxCover(valid), valid);
});

test("computeVideoSeekTime clamps to min(1, duration/2)", () => {
  assert.equal(computeVideoSeekTime(41), 1);
  assert.equal(computeVideoSeekTime(1.2), 0.6);
  assert.equal(computeVideoSeekTime(0.4), 0.2);
  assert.equal(computeVideoSeekTime(0), 0);
  assert.equal(computeVideoSeekTime(NaN), 0);
});

test("computeVideoThumbDimensions scales to maxWidth and detects portrait", () => {
  assert.deepEqual(computeVideoThumbDimensions(1280, 720), { width: 384, height: 216, isPortrait: false });
  assert.deepEqual(computeVideoThumbDimensions(720, 1280), { width: 384, height: 683, isPortrait: true });
  assert.deepEqual(computeVideoThumbDimensions(320, 180), { width: 320, height: 180, isPortrait: false });
  assert.equal(computeVideoThumbDimensions(0, 100), null);
});

test("formatVideoDuration formats short and long videos", () => {
  assert.equal(formatVideoDuration(47.5), "0:47");
  assert.equal(formatVideoDuration(125), "2:05");
  assert.equal(formatVideoDuration(3661), "1:01:01");
  assert.equal(formatVideoDuration(0), "");
  assert.equal(formatVideoDuration(undefined), "");
});

test("pickCoverColors enforces readable contrast on dark and light backgrounds", () => {
  assert.deepEqual(pickCoverColors("#fbf8f3"), { background: "#FBF8F3", color: "#282521" });
  assert.deepEqual(pickCoverColors("#172e49"), { background: "#172E49", color: "#FFFFFF" });
  assert.deepEqual(pickCoverColors("invalid"), {});
  assert.deepEqual(pickCoverColors(undefined), {});
});

test("isPptxFile checks extension and OOXML mime type", () => {
  assert.equal(isPptxFile("live2-r3-slides.pptx"), true);
  assert.equal(isPptxFile("DECK.PPTX"), true);
  assert.equal(
    isPptxFile("file", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    true,
  );
  assert.equal(isPptxFile("archive.zip"), false);
  assert.equal(isPptxFile("doc.pdf", "application/pdf"), false);
});
