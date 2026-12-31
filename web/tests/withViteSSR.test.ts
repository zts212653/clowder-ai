import assert from "node:assert/strict";
import test from "node:test";
import { withViteSSR } from "./_helpers.ts";

test("withViteSSR isolates consecutive runs and keeps one singleton instance within a same-millisecond run", async () => {
  // Warm Vite's module graph with both a stateful singleton module and a consumer that imports it.
  await withViteSSR(async (vite) => {
    const cache = await vite.ssrLoadModule("/src/lib/viewCache.ts");
    await vite.ssrLoadModule("/src/lib/workFormat.ts");
    cache.setCached("probe", "run-1");
    assert.equal(cache.getCached("probe"), "run-1");
  });

  // Freeze Date.now() to reproduce fast machines where the next run loads modules within the same millisecond.
  const realDateNow = Date.now;
  const frozenNow = realDateNow() + 1_000;
  Date.now = () => frozenNow;
  try {
    await withViteSSR(async (vite) => {
      const cache = await vite.ssrLoadModule("/src/lib/viewCache.ts");
      assert.equal(cache.getCached("probe"), undefined, "module state must not leak across withViteSSR runs");

      cache.setCached("probe", "run-2");
      // Loading a consumer of viewCache.ts must reuse the already-evaluated singleton, not re-evaluate it.
      await vite.ssrLoadModule("/src/lib/workFormat.ts");
      const cacheAfter = await vite.ssrLoadModule("/src/lib/viewCache.ts");

      assert.equal(cacheAfter, cache);
      assert.equal(cacheAfter.getCached("probe"), "run-2");
    });
  } finally {
    Date.now = realDateNow;
  }
});
