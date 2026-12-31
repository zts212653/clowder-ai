import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Work } from "../src/lib/api.ts";
import { createMinimalReactDom, withViteSSR } from "./_helpers.ts";

test("Harmony waits for isolated HTML on first render and retries a failed read without a raw iframe", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const originalFetch = globalThis.fetch;
  const work: Work = {
    id: "example", slug: "example", kind: "html", title: "Example", latestVersion: 1,
    createdAt: "", updatedAt: "",
    latest: { id: "v1", workId: "example", version: 1, fileName: "demo.html",
      mimeType: "text/html", sizeBytes: 100, createdAt: "" },
  };
  try {
    await withViteSSR(async (vite) => {
      dom.doc.compatMode = "CSS1Compat";
      dom.win.top = dom.win;
      dom.win.location = { origin: "https://clowder.localhost", pathname: "/" };
      let connect!: (event: Partial<MessageEvent>) => void;
      dom.win.addEventListener = (type: string, fn: typeof connect) => { if (type === "message") connect = fn; };
      await vite.ssrLoadModule("/src/lib/harmonyBridge.ts");
      const port = { postMessage() {} } as unknown as MessagePort;
      connect({ data: "clowder:harmony", source: null, ports: [port] });
      port.onmessage!(new MessageEvent("message", { data: "actions-v1" }));
      const { WorkPreviewSurface } = await vite.ssrLoadModule("/src/components/WorkPreviewSurface.tsx");
      const html = renderToStaticMarkup(React.createElement(WorkPreviewSurface, {
        workId: work.id, initialWork: work, agents: [],
      }));
      assert.doesNotMatch(html, /<iframe/i);
      assert.match(html, /正在加载作品|Loading work/);

      const { useWorkPreviewData } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewData.ts");
      const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
      api.getWork = async () => work;
      let reads = 0;
      globalThis.fetch = async (url) => {
        if (String(url) === "/api/v1/plugins") return Response.json([]);
        assert.match(String(url), /\/works\/example\/versions\/1\/raw/);
        return ++reads === 1 ? new Response(null, { status: 503 }) : new Response("<p>ok</p>");
      };
      let data!: ReturnType<typeof useWorkPreviewData>;
      function Harness() {
        data = useWorkPreviewData({ workId: work.id, initialWork: work, htmlMode: "preview" });
        return null;
      }
      const root = createRoot(dom.container as unknown as HTMLElement);
      try {
        await act(async () => { root.render(React.createElement(Harness)); });
        assert.match(data.error ?? "", /503/);
        await act(async () => { data.triggerRetry(); });
        assert.equal(data.error, null);
        assert.equal(data.textContent, "<p>ok</p>");
        assert.equal(reads, 2);
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});
