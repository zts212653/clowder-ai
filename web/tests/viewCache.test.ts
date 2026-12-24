import assert from "node:assert/strict";
import test from "node:test";
import {
  clearViewCache,
  deleteCached,
  deleteCachedByPrefix,
  fetchCached,
  getCached,
  hasCached,
  setCached,
  subscribeCached,
} from "../src/lib/viewCache.ts";

test("viewCache stores, updates, notifies subscribers, and deletes keys cleanly", () => {
  clearViewCache();

  assert.equal(hasCached("accounts:snapshot"), false);
  assert.equal(getCached("accounts:snapshot"), undefined);

  const seen: number[] = [];
  const unsub = subscribeCached<number>("accounts:snapshot", (v) => seen.push(v));

  setCached("accounts:snapshot", 1);
  assert.equal(hasCached("accounts:snapshot"), true);
  assert.equal(getCached<number>("accounts:snapshot"), 1);

  setCached("accounts:snapshot", 2);
  unsub();
  setCached("accounts:snapshot", 3);
  assert.deepEqual(seen, [1, 2]);

  deleteCached("accounts:snapshot");
  assert.equal(hasCached("accounts:snapshot"), false);
});

test("fetchCached deduplicates concurrent in-flight requests and supports force refresh", async () => {
  clearViewCache();

  let calls = 0;
  let resolveFirst!: (val: string) => void;
  const firstPromise = new Promise<string>((resolve) => {
    resolveFirst = resolve;
  });

  const p1 = fetchCached("accounts:snapshot", () => {
    calls += 1;
    return firstPromise;
  });
  const p2 = fetchCached("accounts:snapshot", () => {
    calls += 1;
    return Promise.resolve("should-not-run");
  });

  assert.equal(calls, 1);
  resolveFirst("snap-v1");

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, "snap-v1");
  assert.equal(r2, "snap-v1");
  assert.equal(getCached<string>("accounts:snapshot"), "snap-v1");

  // Force refresh bypasses any in-flight entry and updates cache.
  const r3 = await fetchCached(
    "accounts:snapshot",
    async () => {
      calls += 1;
      return "snap-v2";
    },
    { force: true },
  );
  assert.equal(calls, 2);
  assert.equal(r3, "snap-v2");
  assert.equal(getCached<string>("accounts:snapshot"), "snap-v2");
});

test("viewCache enforces bounded LRU eviction per prefix bucket and supports prefix clearing", () => {
  clearViewCache();

  const opts = { bucketPrefix: "topic:messages:", maxBucketEntries: 3 };
  setCached("other:key", "keep", undefined);
  setCached("topic:messages:a", "A", opts);
  setCached("topic:messages:b", "B", opts);
  setCached("topic:messages:c", "C", opts);

  // Touch 'a' so 'b' becomes the least recently used entry.
  assert.equal(getCached<string>("topic:messages:a"), "A");

  setCached("topic:messages:d", "D", opts);

  assert.equal(getCached<string>("topic:messages:b"), undefined);
  assert.equal(getCached<string>("topic:messages:a"), "A");
  assert.equal(getCached<string>("topic:messages:c"), "C");
  assert.equal(getCached<string>("topic:messages:d"), "D");
  assert.equal(getCached<string>("other:key"), "keep");

  deleteCachedByPrefix("topic:messages:");
  assert.equal(getCached<string>("topic:messages:a"), undefined);
  assert.equal(getCached<string>("other:key"), "keep");
});

test("a failed work detail fetch rejects its caller and allows a fresh retry", async () => {
  clearViewCache();
  const key = "works:detail:wk_missing";
  const error = new Error("not found");
  await assert.rejects(fetchCached(key, () => Promise.reject(error)), error);
  assert.equal(hasCached(key), false);
  assert.equal(await fetchCached(key, async () => "restored"), "restored");
});

test("force refresh supersedes an older in-flight fetch even if the older request resolves later", async () => {
  clearViewCache();

  let resolveOld!: (val: { tables: string[] }) => void;
  const oldPromise = new Promise<{ tables: string[] }>((resolve) => {
    resolveOld = resolve;
  });

  // Initial overview fetch is still in-flight with stale empty result.
  const pOld = fetchCached("commons:overview", () => oldPromise);

  // commons_changed arrives before initial fetch returns -> force refresh starts and finishes first.
  const fresh = await fetchCached(
    "commons:overview",
    async () => ({ tables: ["memories"] }),
    { force: true },
  );
  assert.deepEqual(fresh, { tables: ["memories"] });
  assert.deepEqual(getCached("commons:overview"), { tables: ["memories"] });

  // Stale initial fetch resolves afterwards; it must NOT overwrite the fresher cache entry.
  resolveOld({ tables: [] });
  await pOld;
  assert.deepEqual(getCached("commons:overview"), { tables: ["memories"] });
});

test("deleteCached invalidates any in-flight fetch so stale responses do not repopulate cache", async () => {
  clearViewCache();

  let resolveStale!: (val: string) => void;
  const stalePromise = new Promise<string>((resolve) => {
    resolveStale = resolve;
  });

  const p = fetchCached("commons:rows:notes", () => stalePromise);
  deleteCachedByPrefix("commons:rows:");

  resolveStale("stale-rows");
  await p;
  assert.equal(hasCached("commons:rows:notes"), false);
});
