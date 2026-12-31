import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PluginInfo } from "../src/lib/api.ts";
import {
  findContentProvider,
  getActivePlugins,
  resolveContentProviderSaveCopy,
  subscribeActivePlugins,
  syncActivePlugins,
} from "../src/lib/activePlugins.ts";
import { handlePluginCopyText } from "../src/lib/pluginCopyText.ts";
import { handlePluginState } from "../src/lib/pluginState.ts";
import { shouldApplyPluginRevision } from "../src/lib/pluginUpdates.ts";
import { installGlobals, makeMemoryStorage, withViteSSR } from "./_helpers.ts";

const OFFICE_PLUGIN: PluginInfo = {
  id: "genoffice",
  name: "GenOffice",
  kind: "extension",
  version: "1.0.1",
  sourceType: "local",
  dir: "plugins/genoffice",
  hasHook: false,
  enabled: true,
  status: "active",
  contentProviders: [{ extensions: [".docx", ".pptx", ".xlsx"], entry: "dist/index.html", title: "GenOffice" }],
};

test("PluginViewFrame sandbox, fullscreen boundary, and openWork capability enforcement", async (t) => {
  await withViteSSR(async (vite) => {
    const { PluginViewFrame, dispatchPluginFrameIntent } = await vite.ssrLoadModule("/src/ui/PluginViewFrame.tsx");
    const { syncActivePlugins } = await vite.ssrLoadModule("/src/lib/activePlugins.ts");

    // 1. Only content_provider gets fullscreen; sandbox stays strictly "allow-scripts".
    const restoreDoc = installGlobals({ document: { documentElement: { dataset: {} } } });
    try {
      for (const mode of ["content_provider", "sidebar_nav", "composer_toolbar"]) {
        const html = renderToStaticMarkup(
          createElement(PluginViewFrame, { mode, pluginId: "genoffice", entry: "dist/index.html", title: "GenOffice" }),
        );
        assert.match(html, /sandbox="allow-scripts"/);
        assert.equal(/allowfullscreen=/i.test(html), mode === "content_provider");
        assert.equal(html.includes('allow="fullscreen *"'), mode === "content_provider");
      }
    } finally {
      restoreDoc();
    }

    // 2. openWork denies undeclared saveCopy and non-allowed extensions with zero confirms/uploads.
    let confirmCount = 0;
    let postCount = 0;
    const postedBlobs: Array<{ type: string; name: string }> = [];
    const sampleBytes = new TextEncoder().encode("sample-doc-bytes").buffer;
    const sampleDigest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", sampleBytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");

    t.after(() => syncActivePlugins([]));
    t.after(
      installGlobals({
        location: { origin: "http://127.0.0.1:3030" },
        window: {
          confirm: () => {
            confirmCount += 1;
            return true;
          },
          setTimeout: () => 0,
        },
        fetch: async (input: unknown, init?: RequestInit) => {
          if (init?.method === "POST" && String(input) === "/api/v1/works") {
            postCount += 1;
            const file = (init.body as FormData).get("file") as File;
            postedBlobs.push({ type: file.type, name: file.name });
            return Response.json({ work: { id: "wk-1" }, version: { version: 1 } }, { status: 201 });
          }
          return new Response(sampleBytes.slice(0), { status: 200 });
        },
      }),
    );

    syncActivePlugins([
      {
        ...OFFICE_PLUGIN,
        contentProviders: [
          {
            extensions: [".docx", ".pptx", ".xlsx"],
            entry: "dist/index.html",
            title: "GenOffice",
            saveCopy: {
              enabled: true,
              extensions: [".docx"],
              mimeTypes: { ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
            },
          },
        ],
      },
      {
        ...OFFICE_PLUGIN,
        id: "txt-reader",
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
        (ok: boolean, payload: unknown) => {
          result = { ok, payload };
        },
      );
      return result!;
    };

    assert.equal((await invoke("genoffice", "sheet.xlsx")).ok, false);
    assert.equal((await invoke("genoffice", "slides.pptx")).ok, false);
    assert.equal((await invoke("txt-reader", "readme.txt")).ok, false);
    assert.equal(confirmCount, 0);
    assert.equal(postCount, 0);

    const allowed = await invoke("genoffice", "report.docx");
    assert.equal(allowed.ok, true);
    assert.equal(confirmCount, 1);
    assert.equal(postCount, 1);
    assert.equal(postedBlobs[0]?.type, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  });
});

test("callHook sends page data only to the host-bound plugin and only from the sidebar page", async (t) => {
  await withViteSSR(async (vite) => {
    const { dispatchPluginFrameIntent } = await vite.ssrLoadModule("/src/ui/PluginViewFrame.tsx");
    const calls: Array<{ url: string; method?: string; body: unknown }> = [];
    t.after(installGlobals({
      fetch: async (url: string, init: RequestInit) => {
        calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
        return calls.length === 1
          ? Response.json({ result: { saved: 1 } })
          : Response.json({ error: "插件正在处理其他请求，请稍后再试" }, { status: 429 });
      },
    }));
    const send = async (mode: string, key?: string, pageKey: string | undefined = "k1") => {
      const replies: Array<{ ok: boolean; result: unknown }> = [];
      await dispatchPluginFrameIntent(
        { intent: "callHook", data: { star: "a" }, key, pluginId: "other", action: "uninstall" },
        "reader",
        { current: { mode, entry: "view/index.html", source: null, pageKey } },
        () => true,
        (ok: boolean, result: unknown) => replies.push({ ok, result }),
      );
      return replies;
    };
    for (const mode of ["content_provider", "composer_toolbar"]) assert.equal((await send(mode, "k1"))[0].ok, false);
    // A site that a link loaded into the frame has no key.
    for (const [key, pageKey] of [[undefined, "k1"], ["k2", "k1"], ["", ""]]) assert.equal((await send("sidebar_nav", key, pageKey))[0].ok, false);
    assert.deepEqual(calls, []);
    assert.deepEqual(await send("sidebar_nav", "k1"), [{ ok: true, result: { saved: 1 } }]);
    assert.deepEqual(calls, [{ url: "/api/v1/plugins/reader/view-request", method: "POST", body: { data: { star: "a" } } }]);
    await assert.rejects(send("sidebar_nav", "k1"), /请稍后再试/);
  });
});

test("resolveContentProviderSaveCopy fails closed on absent/disabled saveCopy and sanitizes injected MIME", () => {
  assert.equal(resolveContentProviderSaveCopy([OFFICE_PLUGIN], "genoffice", "dist/index.html", "报告.DOCX").allowed, false);
  const disabled: PluginInfo = {
    ...OFFICE_PLUGIN,
    id: "readonly-doc",
    contentProviders: [{ extensions: [".docx"], entry: "dist/viewer.html", title: "Readonly", saveCopy: { enabled: false } }],
  };
  assert.equal(resolveContentProviderSaveCopy([disabled], "readonly-doc", "dist/viewer.html", "spec.docx").allowed, false);

  const badMime: PluginInfo = {
    ...OFFICE_PLUGIN,
    id: "bad-mime-doc",
    contentProviders: [
      { extensions: [".md"], entry: "dist/viewer.html", title: "BadMime", saveCopy: { enabled: true, mimeTypes: { ".md": "text/plain; evil=1" } } },
    ],
  };
  assert.deepEqual(
    resolveContentProviderSaveCopy([badMime], "bad-mime-doc", "dist/viewer.html", "note.md"),
    { allowed: true, ext: ".md", mimeType: "application/octet-stream" },
  );
});

test("activePlugins notifies mounted subscribers on disable/re-enable/clear and rejects stale plugin revisions", (t) => {
  const provider = () => findContentProvider(getActivePlugins(), "报告.DOCX");
  syncActivePlugins([OFFICE_PLUGIN]);
  let current = provider();
  const off = subscribeActivePlugins(() => { current = provider(); });
  t.after(() => { off(); syncActivePlugins([]); });

  assert.equal(current?.pluginId, "genoffice");
  syncActivePlugins([{ ...OFFICE_PLUGIN, enabled: false, status: "disabled" }]);
  assert.equal(current, null);
  syncActivePlugins([OFFICE_PLUGIN]);
  assert.equal(current?.pluginId, "genoffice");
  syncActivePlugins([]);
  assert.equal(current, null);

  assert.equal(shouldApplyPluginRevision(5, 4), false);
  assert.equal(shouldApplyPluginRevision(5, 5), true);
  assert.equal(shouldApplyPluginRevision(5, 6), true);
});

test("copyText enforces 1..32768 length, never reads clipboard, and hides internal clipboard errors", async (t) => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setNavigator = (value: unknown) =>
    Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });

  const send = async (text: unknown) => {
    const replies: Array<{ ok: boolean; result: unknown }> = [];
    await handlePluginCopyText({ intent: "copyText", text }, (ok, result) => replies.push({ ok, result }));
    return replies;
  };

  const copied: string[] = [];
  let read = false;
  setNavigator({
    clipboard: {
      writeText: async (v: string) => {
        copied.push(v);
      },
      readText: async () => {
        read = true;
        return "secret";
      },
    },
  });

  const atLimit = "  中文\n\t" + "a".repeat(32768 - 6);
  assert.deepEqual(await send(atLimit), [{ ok: true, result: null }]);
  for (const invalid of [undefined, null, 42, true, {}, ["a"], "", "a".repeat(32769)]) {
    const replies = await send(invalid);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].ok, false);
  }
  assert.deepEqual(copied, [atLimit]);
  assert.equal(read, false);

  const secret = "INTERNAL_CLIPBOARD_SECRET";
  for (const clipboard of [
    undefined,
    {},
    { writeText: () => { throw new Error(secret); } },
    { writeText: async () => { throw new Error(secret); } },
  ]) {
    setNavigator(clipboard === undefined ? undefined : { clipboard });
    const replies = await send("hello");
    assert.equal(replies[0].ok, false);
    assert.equal(String(replies[0].result).includes(secret), false);
  }
});

test("pluginState isolates host-bound pluginIds, blocks unsupported modes, and enforces 128 KiB UTF-8 cap", (t) => {
  const LIMIT = 131072;
  const key = (id: string) => `clowder.plugin.state.${id}`;
  const origStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (origStorage) Object.defineProperty(globalThis, "localStorage", origStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  let storage = makeMemoryStorage();
  const useStorage = (initial?: Record<string, string>) => {
    storage = makeMemoryStorage(initial);
    Object.defineProperty(globalThis, "localStorage", { get: () => storage, configurable: true });
  };
  const send = (intent: string, mode: string, pluginId: string, data: Record<string, unknown> = {}) => {
    const replies: Array<{ ok: boolean; result: unknown }> = [];
    handlePluginState({ intent, ...data }, mode, pluginId, (ok, result) => replies.push({ ok, result }));
    assert.equal(replies.length, 1);
    return replies[0];
  };

  // Host-bound pluginId ignores forged keys/pluginIds/modes.
  useStorage();
  const forged = { key: key("feedback"), storageKey: key("feedback"), pluginId: "feedback", mode: "content_provider" };
  assert.equal(send("writePluginState", "composer_toolbar", "quick-phrases", { ...forged, value: "你好" }).ok, true);
  assert.equal(send("writePluginState", "sidebar_nav", "feedback", { ...forged, value: "draft" }).ok, true);
  assert.deepEqual(send("readPluginState", "composer_toolbar", "quick-phrases", forged), { ok: true, result: { value: "你好" } });
  assert.deepEqual(send("readPluginState", "sidebar_nav", "feedback", forged), { ok: true, result: { value: "draft" } });
  assert.equal(send("writePluginState", "composer_toolbar", "quick-phrases", { value: null }).ok, true);
  assert.deepEqual(send("readPluginState", "composer_toolbar", "quick-phrases"), { ok: true, result: { value: null } });

  // Unsupported modes reject against a working storage with zero reads/writes/side effects.
  useStorage({ [key("genoffice")]: "existing" });
  let storageTouches = 0;
  const origGet = storage.getItem.bind(storage);
  const origSet = storage.setItem.bind(storage);
  const origRemove = storage.removeItem.bind(storage);
  storage.getItem = (k: string) => { storageTouches += 1; return origGet(k); };
  storage.setItem = (k: string, v: string) => { storageTouches += 1; origSet(k, v); };
  storage.removeItem = (k: string) => { storageTouches += 1; origRemove(k); };
  for (const mode of ["content_provider", "future_slot"]) {
    assert.deepEqual(send("readPluginState", mode, "genoffice"), { ok: false, result: "当前挂点不支持该操作" });
    assert.deepEqual(send("writePluginState", mode, "genoffice", { value: "x" }), { ok: false, result: "当前挂点不支持该操作" });
    assert.deepEqual(send("writePluginState", mode, "genoffice", { value: null }), { ok: false, result: "当前挂点不支持该操作" });
  }
  assert.equal(storageTouches, 0);
  assert.equal(origGet(key("genoffice")), "existing");

  // Invalid values and storage exceptions reject safely while preserving existing state.
  useStorage({ [key("p")]: "keep" });
  for (const data of [{}, { value: 42 }, { value: { x: 1 } }, { value: ["a"] }]) {
    assert.equal(send("writePluginState", "composer_toolbar", "p", data).ok, false);
  }
  storage.setItem = () => { throw new Error("denied"); };
  assert.equal(send("writePluginState", "composer_toolbar", "p", { value: "new" }).ok, false);
  assert.equal(storage.getItem(key("p")), "keep");

  // Exact 128 KiB UTF-8 byte boundary.
  useStorage();
  const exact = "中".repeat(43690) + "ab";
  const over = "中".repeat(43691);
  assert.equal(send("writePluginState", "composer_toolbar", "p", { value: exact }).ok, true);
  assert.equal(send("writePluginState", "composer_toolbar", "p", { value: over }).ok, false);
  assert.equal(send("writePluginState", "composer_toolbar", "p", { value: "a".repeat(LIMIT + 1) }).ok, false);
  assert.equal(storage.getItem(key("p")), exact);
});
