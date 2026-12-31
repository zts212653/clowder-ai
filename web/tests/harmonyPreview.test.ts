import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { Work } from "../src/lib/api.ts";
import { createMinimalReactDom, withViteSSR } from "./_helpers.ts";

test("Harmony isolates the first HTML read, retries failures and renews the frame on reconnect or refresh", async () => {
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
      dom.win.addEventListener = () => {}; // Other message listeners must not replace the bridge.
      const port = { postMessage() {}, close() {} } as unknown as MessagePort;
      connect({ data: "clowder:harmony", source: null, ports: [port] });
      port.onmessage!(new MessageEvent("message", { data: "actions-v1" }));
      const { WorkPreviewHtmlStage } = await vite.ssrLoadModule("/src/components/works/WorkPreviewFrames.tsx");
      const { useWorkPreviewData } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewData.ts");
      const { useWorkPreviewFit } = await vite.ssrLoadModule("/src/components/works/useWorkPreviewFit.ts");
      const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
      api.getWork = async () => work;
      let reads = 0;
      globalThis.fetch = async (url) => {
        if (String(url) === "/api/v1/plugins") return Response.json([]);
        assert.match(String(url), /\/works\/example\/versions\/1\/raw/);
        return ++reads === 1 ? new Response(null, { status: 503 }) : new Response("<p>ok</p>");
      };
      let data!: ReturnType<typeof useWorkPreviewData>;
      let fit!: ReturnType<typeof useWorkPreviewFit>;
      function Harness({ initial = false }: { initial?: boolean }) {
        data = useWorkPreviewData({ workId: work.id, initialWork: work, htmlMode: "preview" });
        fit = useWorkPreviewFit({
          workId: work.id, workKind: "html", htmlMode: "preview", resetKey: String(data.retry),
          textContent: data.textContent, shouldProbeHtml: data.shouldProbeHtml, harmony: data.harmony,
        });
        return initial ? React.createElement(WorkPreviewHtmlStage, {
          work, activeVer: data.activeVer, rawUrl: "/raw", fit,
          harmony: data.harmony, textLoading: data.textLoading,
          shouldProbeHtml: data.shouldProbeHtml, textContent: data.textContent,
        }) : null;
      }
      const html = renderToStaticMarkup(React.createElement(Harness, { initial: true }));
      assert.doesNotMatch(html, /<iframe/i);
      assert.match(html, /正在加载作品|Loading work/);

      const root = createRoot(dom.container as unknown as HTMLElement);
      try {
        await act(async () => { root.render(React.createElement(Harness, {})); });
        assert.match(data.error ?? "", /503/);
        await act(async () => { data.triggerRetry(); });
        assert.equal(data.error, null);
        assert.equal(data.textContent, "<p>ok</p>");
        assert.equal(reads, 2);
        assert.match(fit.htmlPreviewSrcDoc, /harmony-preview\.js/);
        const next = { postMessage() {} } as unknown as MessagePort;
        await act(async () => { connect({ data: "clowder:harmony", source: null, ports: [next] }); });
        assert.equal(data.harmony, false);
        assert.doesNotMatch(fit.htmlPreviewSrcDoc, /harmony-preview\.js/);
        await act(async () => { next.onmessage!(new MessageEvent("message", { data: "actions-v1" })); });
        assert.equal(data.harmony, true);
        assert.match(fit.htmlPreviewSrcDoc, /harmony-preview\.js/);
        const first = data.textRevision;
        await act(async () => { data.triggerRetry(); });
        assert.notEqual(data.textRevision, first, "a cached retry still needs a fresh one-shot frame");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});
