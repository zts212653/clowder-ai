import assert from "node:assert/strict";
import test from "node:test";
import { relayClient } from "../src/lib/relayClient.ts";
import { RelayMediaPool } from "../src/lib/relayMediaPool.ts";
import { ApiError } from "../src/lib/api/client.ts";
import { galleryZipName, saveRelayWork } from "../src/lib/saveWork.ts";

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

test("failed relay loads leave no cached rejection and emit no unhandledrejection when only meta is awaited", async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const error = new Error("HTTP 404");
    t.mock.method(relayClient, "request", async () => { throw error; });
    const metaOnly = relayClient.acquireBlobUrl("/missing", "A");
    await assert.rejects(metaOnly.meta, e => e === error);
    metaOnly.release();
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(unhandled, []);

    const first = relayClient.acquireBlobUrl("/image", "A");
    await assert.rejects(first.url, e => e === error);
    t.mock.restoreAll();
    t.mock.method(relayClient, "request", async () => ({ ok: true, headers: {}, bytes: new Uint8Array() }));
    const next = relayClient.acquireBlobUrl("/image", "A");
    first.release();
    assert.match(await next.url, /^blob:/);
    next.release();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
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

async function loadAndRelease(lease: { url: Promise<string>; release: () => void }): Promise<string> {
  const url = await lease.url;
  lease.release();
  return url;
}

const cacheIdle = (pool: RelayMediaPool, key: string, size: number) =>
  loadAndRelease(pool.acquire(key, 0, async () => ({ blob: new Blob([new Uint8Array(size)]), cacheable: true })));

test("immutable relay media survives unmount for instant reuse, ignores mutable/max-age=0, and clears on host drop", async t => {
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const ccByPath: Record<string, string> = {
    "/api/v1/topics/t1/attachments/a1": "private, max-age=31536000, immutable",
    "/api/v1/topics/t1/file?path=shot.png&raw=1": "",
    "/api/v1/topics/t1/visuals/no-store.png": "no-store, immutable",
    "/api/v1/topics/t1/visuals/max-age-0.png": "private, max-age=0, immutable",
  };
  const request = t.mock.method(relayClient, "request", async (path: string) => ({
    ok: true,
    headers: { "Content-Type": "image/png", "Cache-Control": ccByPath[path] ?? "" },
    bytes: new Uint8Array([1, 2, 3]),
  }));

  const att = "/api/v1/topics/t1/attachments/a1";
  const url1 = await loadAndRelease(relayClient.acquireBlobUrl(att, "host-1"));
  assert.equal(revoke.mock.callCount(), 0);
  const hit = relayClient.acquireBlobUrl(att, "host-1");
  assert.equal(hit.resolved?.url, url1);
  assert.equal(request.mock.callCount(), 1);
  hit.release();

  // Explicit retry replaces cached entry and resets attempt once idle so later retries still refresh.
  const url2 = await loadAndRelease(relayClient.acquireBlobUrl(att, "host-1", 1));
  const url3 = await loadAndRelease(relayClient.acquireBlobUrl(att, "host-1", 1));
  assert.notEqual(url2, url1);
  assert.notEqual(url3, url2);
  assert.equal(request.mock.callCount(), 3);
  assert.equal(revoke.mock.callCount(), 2);

  for (const p of Object.keys(ccByPath).filter(k => k !== att)) {
    const before = request.mock.callCount();
    await loadAndRelease(relayClient.acquireBlobUrl(p, "host-1"));
    await loadAndRelease(relayClient.acquireBlobUrl(p, "host-1"));
    assert.equal(request.mock.callCount(), before + 2);
  }

  // Host removal (via dropSession) revokes only that host's retained media, leaving other hosts intact.
  const otherUrl = await loadAndRelease(relayClient.acquireBlobUrl(att, "host-2"));
  await relayClient.removeHost("host-1");
  assert.ok(revoke.mock.calls.some(c => c.arguments[0] === url3));
  assert.ok(!revoke.mock.calls.some(c => c.arguments[0] === otherUrl));
  const otherHit = relayClient.acquireBlobUrl(att, "host-2");
  assert.equal(otherHit.resolved?.url, otherUrl);
  otherHit.release();
  await relayClient.removeHost("host-2");
  assert.ok(revoke.mock.calls.some(c => c.arguments[0] === otherUrl));
});

test("RelayMediaPool enforces byte cap, entry cap, and oversized bypass independently", async t => {
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const pool = new RelayMediaPool({ maxRetainedBytes: 10, maxRetainedEntries: 3 });

  const urlA = await cacheIdle(pool, "H|a", 4);
  const urlB = await cacheIdle(pool, "H|b", 4);
  const aHit = pool.acquire("H|a", 0, async () => { throw new Error("unexpected reload"); });
  assert.equal(aHit.resolved?.url, urlA);
  aHit.release();

  // C(4) stays within 3 entries but hits 12 > 10 bytes -> evicts only B.
  const urlC = await cacheIdle(pool, "H|c", 4);
  assert.deepEqual(revoke.mock.calls.map(x => x.arguments[0]), [urlB]);

  // D(1) + E(1) keep total bytes at 10 <= 10 but exceed 3 entries -> evicts oldest (A).
  await cacheIdle(pool, "H|d", 1);
  await cacheIdle(pool, "H|e", 1);
  assert.deepEqual(revoke.mock.calls.map(x => x.arguments[0]), [urlB, urlA]);

  // Oversized entry (> 10 bytes) revokes on release without evicting C/D/E.
  const urlHuge = await cacheIdle(pool, "H|huge", 12);
  assert.deepEqual(revoke.mock.calls.map(x => x.arguments[0]), [urlB, urlA, urlHuge]);
  const cHit = pool.acquire("H|c", 0, async () => { throw new Error("unexpected reload"); });
  assert.equal(cHit.resolved?.url, urlC);
  cHit.release();
  pool.evict();
  assert.equal(revoke.mock.callCount(), 6);
});

test("pending unmount does not serve stale mutable file, and session drop blocks late resized retention", async t => {
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const pool = new RelayMediaPool({ maxRetainedBytes: 1024, maxRetainedEntries: 8 });
  let resolveV1!: (v: { blob: Blob; cacheable: boolean }) => void;
  let loads = 0;

  const v1 = pool.acquire("H|/file", 0, () => {
    loads++;
    return new Promise(r => { resolveV1 = r; });
  });
  v1.release();
  const v2 = pool.acquire("H|/file", 0, async () => {
    loads++;
    return { blob: new Blob([new Uint8Array([2])]), cacheable: false };
  });
  resolveV1({ blob: new Blob([new Uint8Array([1])]), cacheable: false });
  const [u1, u2] = await Promise.all([v1.url, v2.url]);
  assert.equal(loads, 2);
  assert.deepEqual(new Uint8Array(await (await fetch(u2)).arrayBuffer()), new Uint8Array([2]));
  v2.release();
  await Promise.resolve();
  assert.deepEqual(new Set(revoke.mock.calls.map(c => c.arguments[0])), new Set([u1, u2]));

  // Evicting host on session drop/LAN switch prevents late-settling resized preview from caching.
  let resolveResized!: (v: { blob: Blob; cacheable: boolean; resized: boolean }) => void;
  const active = pool.acquire("H|/att", 0, () => new Promise(r => { resolveResized = r; }));
  pool.evict("H|");
  resolveResized({ blob: new Blob([new Uint8Array([9])]), cacheable: true, resized: true });
  const oldUrl = await active.url;
  assert.equal(revoke.mock.calls.some(c => c.arguments[0] === oldUrl), false);
  active.release();
  await Promise.resolve();
  assert.equal(revoke.mock.calls.some(c => c.arguments[0] === oldUrl), true);

  let freshLoads = 0;
  const fresh = pool.acquire("H|/att", 0, async () => {
    freshLoads++;
    return { blob: new Blob([new Uint8Array([10])]), cacheable: true, resized: false };
  });
  assert.equal(fresh.resolved, null);
  assert.equal((await fresh.meta).resized, false);
  assert.equal(freshLoads, 1);
  fresh.release();
  pool.evict();
});
