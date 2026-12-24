import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

test("memory consolidation uses the global toast store", async (t) => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const { reportDreamError } = await vite.ssrLoadModule("/src/components/MemoryView.tsx");
  const { ApiError } = await vite.ssrLoadModule("/src/lib/api.ts");
  const { getToasts, resetToastsForTest } = await vite.ssrLoadModule("/src/lib/toast.ts");
  t.afterEach(() => resetToastsForTest());

  const busy = new ApiError(409, "", "memory_dream_busy");
  for (const view of ["items", "dreams"] as const) {
    await t.test(`busy action uses the tab at click time: ${view}`, (t) => {
      const viewRef = { current: view === "items" ? "dreams" : "items" };
      const select = t.mock.fn();
      const refresh = t.mock.fn(async () => {});
      reportDreamError(busy, viewRef, select, refresh);
      reportDreamError(busy, viewRef, select, refresh);
      const notices = getToasts();
      assert.equal(notices.length, 1);
      const [notice] = notices;
      assert.equal(notice.key, "memory-dream-busy");
      assert.equal(notice.tone, "info");
      assert.equal(notice.count, 2);
      assert.equal(notice.title, "记忆整理正在进行");
      assert.equal(notice.action.label, "查看做梦日志");
      assert.equal(select.mock.callCount() + refresh.mock.callCount(), 0);
      viewRef.current = view;
      notice.action.onClick();
      assert.deepEqual(select.mock.calls.map((call) => call.arguments), view === "items" ? [["dreams"]] : []);
      assert.equal(refresh.mock.callCount(), view === "dreams" ? 1 : 0);
    });
  }

  await t.test("a late busy response cannot offer an action after unmount", () => {
    reportDreamError(busy, { current: null }, assert.fail, assert.fail);
    assert.deepEqual(getToasts(), []);
  });

  await t.test("a real error replaces busy and groups only identical details", () => {
    const report = (err: unknown) => reportDreamError(err, { current: "dreams" }, assert.fail, assert.fail);
    report(busy);
    report(new ApiError(409, "", "memory_dream_conflict"));
    assert.equal(getToasts().length, 1);
    report(new ApiError(500, "internal error", "memory_dream_busy"));
    report(new ApiError(500, "internal error", "memory_dream_busy"));
    const notices = getToasts();
    assert.equal(notices.length, 2);
    for (const notice of notices) {
      assert.equal(notice.tone, "error");
      assert.equal(notice.title, "整理失败");
      assert.equal(notice.action, undefined);
    }
    assert.match(notices[0].detail, /已保留新内容/);
    assert.equal(notices[0].count, 1);
    assert.equal(notices[1].detail, "internal error");
    assert.equal(notices[1].count, 2);
  });
  assert.deepEqual(getToasts(), []);
});
