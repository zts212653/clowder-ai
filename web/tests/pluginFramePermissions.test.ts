import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("only content providers receive fullscreen permission, without broadening the sandbox", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { PluginViewFrame } = await vite.ssrLoadModule("/src/ui/PluginViewFrame.tsx");
    const original = globalThis.document;
    try {
      Object.assign(globalThis, { document: { documentElement: { dataset: {} } } });
      for (const mode of ["content_provider", "sidebar_nav", "composer_toolbar"]) {
        const html = renderToStaticMarkup(createElement(PluginViewFrame, {
          mode, pluginId: "genoffice", entry: "dist/index.html", title: "GenOffice",
        }));
        assert.match(html, /sandbox="allow-scripts"/);
        assert.equal(/allowfullscreen=/i.test(html), mode === "content_provider");
        assert.equal(html.includes('allow="fullscreen *"'), mode === "content_provider");
      }
    } finally {
      if (original) globalThis.document = original;
      else Reflect.deleteProperty(globalThis, "document");
    }
  } finally {
    await vite.close();
  }
});

test("openWork intent denies undeclared saveCopy and non-allowed extensions without confirm or upload", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { dispatchPluginFrameIntent } = await vite.ssrLoadModule("/src/ui/PluginViewFrame.tsx");
    const { syncActivePlugins } = await vite.ssrLoadModule("/src/lib/activePlugins.ts");

    const origWindow = globalThis.window;
    const origLocation = globalThis.location;
    const origFetch = globalThis.fetch;

    let confirmCount = 0;
    let postCount = 0;
    const postedBlobs: { type: string; name: string }[] = [];
    const sampleBytes = new TextEncoder().encode("sample-doc-bytes").buffer;
    const sampleDigest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", sampleBytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");

    try {
      Object.assign(globalThis, {
        location: { origin: "http://127.0.0.1:3030" },
        window: {
          confirm: () => { confirmCount++; return true; },
          setTimeout: () => 0,
        },
        fetch: async (input: unknown, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === "POST" && url === "/api/v1/works") {
            postCount++;
            const fd = init.body as FormData;
            const file = fd.get("file") as File;
            postedBlobs.push({ type: file.type, name: file.name });
            return new Response(JSON.stringify({ work: { id: "wk-1" }, version: { version: 1 } }), { status: 201 });
          }
          return new Response(sampleBytes.slice(0), { status: 200 });
        },
      });

      syncActivePlugins([
        {
          id: "genoffice",
          name: "GenOffice",
          kind: "extension",
          version: "1.0.1",
          sourceType: "local",
          dir: "plugins/genoffice",
          hasHook: false,
          enabled: true,
          status: "active",
          contentProviders: [{
            extensions: [".docx", ".pptx", ".xlsx"],
            entry: "dist/index.html",
            title: "GenOffice",
            saveCopy: {
              enabled: true,
              extensions: [".docx"],
              mimeTypes: { ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
            },
          }],
        },
        {
          id: "txt-reader",
          name: "TxtReader",
          kind: "extension",
          version: "1.0.0",
          sourceType: "local",
          dir: "plugins/txt-reader",
          hasHook: false,
          enabled: true,
          status: "active",
          contentProviders: [{ extensions: [".txt"], entry: "dist/index.html", title: "TxtReader" }],
        },
      ]);

      const invoke = async (pluginId: string, fileName: string) => {
        let result: { ok: boolean; payload: unknown } | null = null;
        await dispatchPluginFrameIntent(
          { intent: "openWork", sha256: sampleDigest, bytes: sampleBytes.slice(0) },
          pluginId,
          {
            current: {
              mode: "content_provider",
              entry: "dist/index.html",
              source: { url: `/api/v1/topics/t1/file?path=${encodeURIComponent(fileName)}&raw=1`, name: fileName },
            },
          },
          () => true,
          (ok: boolean, payload: unknown) => { result = { ok, payload }; },
        );
        return result!;
      };

      // Disallowed extensions on normalized genoffice & undeclared txt reader: 0 confirms, 0 POSTs.
      assert.equal((await invoke("genoffice", "sheet.xlsx")).ok, false);
      assert.equal((await invoke("genoffice", "slides.pptx")).ok, false);
      assert.equal((await invoke("txt-reader", "readme.txt")).ok, false);
      assert.equal(confirmCount, 0);
      assert.equal(postCount, 0);

      // Allowed .docx on normalized genoffice: 1 confirm, 1 POST with exact Word MIME.
      const allowedRes = await invoke("genoffice", "report.docx");
      assert.equal(allowedRes.ok, true);
      assert.equal(confirmCount, 1);
      assert.equal(postCount, 1);
      assert.equal(postedBlobs[0]?.type, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      assert.match(postedBlobs[0]?.name ?? "", /\.docx$/);
    } finally {
      syncActivePlugins([]);
      if (origWindow) globalThis.window = origWindow; else Reflect.deleteProperty(globalThis, "window");
      if (origLocation) globalThis.location = origLocation; else Reflect.deleteProperty(globalThis, "location");
      if (origFetch) globalThis.fetch = origFetch; else Reflect.deleteProperty(globalThis, "fetch");
    }
  } finally {
    await vite.close();
  }
});
