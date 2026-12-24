import assert from "node:assert/strict";
import test from "node:test";
import { relayClient } from "../src/lib/relayClient.ts";
import { ApiError } from "../src/lib/api/client.ts";
import { galleryZipName, saveRelayWork } from "../src/lib/saveWork.ts";
import { createWorkDownloadController, type WorkDownloadState } from "../src/lib/workDownload.ts";

for (const timing of ["before", "after"]) {
  test("duplicate release " + timing + " response preserves the other lease", async t => {
    const revoke = t.mock.method(URL, "revokeObjectURL");
    t.mock.method(relayClient, "request", async () => ({ ok: true, headers: {}, bytes: new Uint8Array([42]) }));
    const a = relayClient.acquireBlobUrl("/shared", "A");
    const b = relayClient.acquireBlobUrl("/shared", "A");
    if (timing === "after") await a.url;
    a.release();
    a.release();
    const url = await b.url;
    assert.equal(await a.url, url);
    assert.deepEqual(new Uint8Array(await (await fetch(url)).arrayBuffer()), new Uint8Array([42]));
    assert.equal(revoke.mock.callCount(), 0);
    b.release();
    await Promise.resolve();
    assert.equal(revoke.mock.callCount(), 1);
    assert.equal(revoke.mock.calls[0].arguments[0], url);
  });
}

test("gallery archive keeps the stem with or without an extension", () => {
  assert.equal(galleryZipName("album.v2.webp"), "album.v2.zip");
  assert.equal(galleryZipName("album"), "album.zip");
});

test("same-tick remote saves share a synchronous lock and release it on failure", async t => {
  const error = new Error("offline");
  const request = t.mock.method(relayClient, "request", async () => { throw error; });
  const lock = { current: false };
  const save = () => saveRelayWork("/raw?bundle=zip", "album.zip", "A", lock);
  const first = save();
  const second = save();
  await assert.rejects(first, e => e === error);
  await second;
  assert.equal(request.mock.callCount(), 1);
  await assert.rejects(save(), e => e === error);
  assert.equal(request.mock.callCount(), 2);
});

test("100 members share concurrent loads and release every URL, including late arrivals", async t => {
  const request = t.mock.method(relayClient, "request", async () => ({
    ok: true, headers: { "Content-Type": "image/png" }, bytes: new Uint8Array([1]),
  }));
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const members = Array.from({ length: 100 }, (_, i) => relayClient.acquireBlobUrl("/raw?item=" + (i + 1), "A"));
  const cover = relayClient.acquireBlobUrl("/raw?item=1", "A");
  members[99].release();
  const urls = await Promise.all(members.map(m => m.url));
  assert.equal(await cover.url, urls[0]);
  assert.equal(request.mock.callCount(), 100);
  cover.release();
  assert.equal(revoke.mock.callCount(), 1);
  const retry = relayClient.acquireBlobUrl("/raw?item=1", "A", 1);
  const thumb = relayClient.acquireBlobUrl("/raw?item=1", "A", 1);
  const other = relayClient.acquireBlobUrl("/raw?item=1", "B");
  assert.equal(await retry.url, await thumb.url);
  assert.notEqual(await retry.url, urls[0]);
  assert.notEqual(await other.url, await retry.url);
  for (const member of members.slice(0, 99)) member.release();
  retry.release();
  thumb.release();
  other.release();
  await Promise.resolve();
  assert.equal(revoke.mock.callCount(), 102);
  assert.equal(new Set(revoke.mock.calls.map(c => c.arguments[0])).size, 102);
});

test("failed relay loads leave no cached rejection", async t => {
  const error = new Error("offline");
  t.mock.method(relayClient, "request", async () => { throw error; });
  const first = relayClient.acquireBlobUrl("/image", "A");
  await assert.rejects(first.url, e => e === error);
  t.mock.restoreAll();
  t.mock.method(relayClient, "request", async () => ({ ok: true, headers: {}, bytes: new Uint8Array() }));
  const next = relayClient.acquireBlobUrl("/image", "A");
  first.release();
  assert.match(await next.url, /^blob:/);
  next.release();
});

test("relay download preserves 413 and original reason, then saves one image with a live attached link", async t => {
  t.mock.method(relayClient, "request", async (path: string) => path.includes("zip")
    ? { ok: false, status: 413, text: () => "frame too large" }
    : { ok: true, bytes: new Uint8Array([1]) });
  await assert.rejects(saveRelayWork("/raw?bundle=zip", "images.zip"),
    e => e instanceof ApiError && e.status === 413 && e.message === "frame too large");
  let attached = false;
  let clicked = false;
  const link = {
    hidden: false, download: "", href: "",
    click() { assert.ok(attached && link.hidden); clicked = true; },
    remove() { attached = false; },
  };
  const revoke = t.mock.method(URL, "revokeObjectURL");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    createElement: () => link, body: { appendChild() { attached = true; } },
  } });
  try {
    await saveRelayWork("/raw?item=2", "second.png");
    assert.ok(clicked && !attached);
    assert.equal(link.download, "second.png");
    t.mock.timers.tick(1);
    assert.equal(revoke.mock.callCount(), 0);
    t.mock.timers.tick(60_000);
    assert.equal(revoke.mock.calls[0].arguments[0], link.href);
  } finally {
    Reflect.deleteProperty(globalThis, "document");
  }
});

test("concurrent click cannot replace the pending or failed retry target", async () => {
  const states: WorkDownloadState[] = [];
  const controller = createWorkDownloadController("w", 2, {
    downloadWorkVersion: async () => { throw new Error("full"); },
    revealWorkDownload: async () => {},
  }, state => states.push(state));
  await Promise.all([controller.download({ item: 2 }), controller.download({ bundle: "zip" })]);
  assert.deepEqual(states.map(s => [s.phase, s.target]), [["downloading", { item: 2 }], ["error", { item: 2 }]]);
  controller.dispose();
});
