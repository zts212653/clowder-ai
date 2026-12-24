import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { api, workVersionRawUrl, type WorkImageItem, type WorkCardRef } from "../src/lib/api.ts";
import { createWorkDownloadController } from "../src/lib/workDownload.ts";
import { galleryMove, galleryView, initialGallery } from "../src/lib/workGallery.ts";

test("gallery raw and saved copy selectors agree for an item, the archive and a plain work", async () => {
  const saved = globalThis.fetch;
  const calls: Array<[string, unknown]> = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, "POST");
    calls.push([String(url), init.body ? JSON.parse(String(init.body)) : null]);
    return Response.json({ ok: true, index: 7, path: "Downloads/test" });
  };
  const controller = createWorkDownloadController("abc", 2, api, () => {});
  try {
    const base = "/api/v1/works/abc/versions/2";
    assert.equal(workVersionRawUrl("abc", 2), base + "/raw");
    assert.equal(workVersionRawUrl("abc", 2, false, { item: 3 }), base + "/raw?item=3");
    for (const [target, suffix] of [[{ item: 3 }, "item=3"], [{ bundle: "zip" }, "bundle=zip"], [undefined, ""]] as const) {
      assert.equal(workVersionRawUrl("abc", 2, true, target), base + "/raw?download=1" + (suffix && "&" + suffix));
      await controller.download(target);
      await controller.reveal();
      assert.deepEqual(calls.splice(0), [
        [base + "/download" + (suffix && "?" + suffix), null],
        [base + "/download/reveal", { index: 7, ...target }],
      ]);
    }
  } finally {
    controller.dispose();
    globalThis.fetch = saved;
  }
});

test("gallery navigation stays within the selected version", () => {
  assert.equal(galleryMove("ArrowLeft", 0, 3), 0);
  assert.equal(galleryMove("ArrowRight", 0, 3), 1);
  assert.equal(galleryMove("ArrowRight", 2, 3), 2);
  assert.equal(galleryMove("Home", 1, 3), 0);
  assert.equal(galleryMove("End", 1, 3), 2);
  assert.equal(galleryMove("Escape", 1, 3), null);
});

test("overview selects a member and retry only refreshes that member", () => {
  const overview = galleryView(initialGallery, { grid: true });
  assert.equal(overview.grid, true);
  const chosen = galleryView(overview, { select: 2 });
  assert.equal(chosen.grid, false);
  assert.equal(chosen.index, 2);
  const retry = galleryView(chosen, { retry: 2 });
  assert.equal(retry.index, 2);
  assert.deepEqual(retry.attempts, { 2: 1 });
  assert.equal(galleryView(retry, { select: 1 }).index, 1);
});

test("returning to a recovered image refreshes its failed thumbnail only once", () => {
  const failed = galleryView(initialGallery, { thumbFailed: 1 });
  const away = galleryView(failed, { select: 2 });
  const other = galleryView(away, { loaded: 2 });
  assert.deepEqual(other.thumbs, failed.thumbs);
  const back = galleryView(other, { select: 1 });
  const recovered = galleryView(back, { loaded: 1 });
  assert.equal(recovered.thumbs[1].failed, false);
  assert.ok(recovered.thumbs[1].generation > failed.thumbs[1].generation);
  assert.deepEqual(galleryView(recovered, { loaded: 1 }), recovered);
});

test("one cover, snapshot cards and gallery controls only for multi-image versions", async () => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true }, esbuild: { jsx: "automatic" },
  });
  try {
    const { WorksLibrary, WorksLibraryListView } = await vite.ssrLoadModule("/src/components/WorksLibrary.tsx");
    const { MessageWorkCard } = await vite.ssrLoadModule("/src/ui/MessageWorkCard.tsx");
    const { ApprovalWorks } = await vite.ssrLoadModule("/src/components/ApprovalWorks.tsx");
    const items: WorkImageItem[] = ["cover.png", "page.jpg"].map(name => ({ name, size: 1024, mime: name.endsWith("png") ? "image/png" : "image/jpeg" }));
    for (const gallery of [true, false]) {
      const ref: WorkCardRef = { workId: "wk", slug: "set", title: "样图", version: 2, fileName: "cover.png",
        kind: "image", itemCount: gallery ? 2 : undefined };
      const latest = { ...ref, items: gallery ? items : undefined, sizeBytes: 2048, mimeType: "image/png" };
      const work = { ...ref, id: ref.workId, latest, latestVersion: 2, versions: [latest], updatedAt: new Date().toISOString() };
      const props = { works: [work], agents: [] };
      const grid = renderToStaticMarkup(createElement(WorksLibrary, props));
      assert.equal(grid.match(/class="work-card"/g)?.length, 1);
      assert.equal(grid.includes("2 张"), gallery);
      const list = renderToStaticMarkup(createElement(WorksLibraryListView, { ...props, agentMap: new Map() }));
      assert.equal(list.match(/class="works-list-row"/g)?.length, 1);
      assert.equal(list.includes("2 张"), gallery);
      const msg = renderToStaticMarkup(createElement(MessageWorkCard, { workRef: ref, onOpenWork: () => {} }));
      assert.ok(msg.includes(gallery ? "图片 · 2 张 · v2" : "图片 · v2"));
      const approval = { kind: "decision", payloadJson: JSON.stringify({ workRefs: [ref] }) };
      const pinned = renderToStaticMarkup(createElement(ApprovalWorks, { approval }));
      assert.ok(pinned.includes("v2"));
      assert.equal(pinned.includes("2 张"), gallery);
      const detail = renderToStaticMarkup(createElement(WorksLibrary, { ...props, activeWorkId: "wk", activeWorkVersion: 2 }));
      for (const part of ["1 / 2", "总览", "下载整套", "item=1", "bundle=zip", "page.jpg"]) {
        assert.equal(detail.includes(part), gallery, part);
      }
      assert.doesNotMatch(detail, /1 \/ 1/);
    }
  } finally {
    await vite.close();
  }
});
