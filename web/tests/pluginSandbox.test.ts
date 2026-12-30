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
import { getTopicDraft, resetDraftStoreForTest, updateTopicDraft } from "../src/lib/draftStore.ts";
import { handlePluginOpenUrl, handlePluginTopicDraft, startPluginTopicDraft, watchPageClicks, type PageClick } from "../src/lib/pluginClickActions.ts";
import { handlePluginCopyText } from "../src/lib/pluginCopyText.ts";
import { handlePluginState } from "../src/lib/pluginState.ts";
import { shouldApplyPluginRevision } from "../src/lib/pluginUpdates.ts";
import { getToasts, resetToastsForTest } from "../src/lib/toast.ts";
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

test("openExternalUrl and startTopicDraft fail closed outside a real click in the sidebar page", async (t) => {
  await withViteSSR(async (vite) => {
    const { dispatchPluginFrameIntent } = await vite.ssrLoadModule("/src/ui/PluginViewFrame.tsx");
    const opened: string[] = [];
    const drafts: string[] = [];
    t.after(installGlobals({ window: { location: { hash: "", search: "" }, open: (url: string) => { opened.push(url); return null; } } }));
    const send = async (data: Record<string, unknown>, mode = "sidebar_nav", click?: () => string, key: unknown = "k1") => {
      const replies: boolean[] = [];
      const latest = { current: { mode, entry: "view/index.html", source: null, pageKey: "k1", onStartTopicDraft: (text: string) => drafts.push(text) } };
      const args = [{ ...data, key }, "reader", latest, () => true, (ok: boolean) => replies.push(ok)];
      await (click ? dispatchPluginFrameIntent(...args, click) : dispatchPluginFrameIntent(...args));
      assert.equal(replies.length, 1);
      return replies[0];
    };
    const link = { intent: "openExternalUrl", url: "https://example.org/a" };
    const draft = { intent: "startTopicDraft", text: "read this" };
    for (const data of [link, draft]) {
      assert.equal(await send(data), false, "a caller that does not vouch for a click is refused");
      assert.equal(await send(data, "sidebar_nav", () => "no"), false);
      for (const mode of ["content_provider", "composer_toolbar"]) assert.equal(await send(data, mode, () => "yes"), false);
      for (const key of [null, "", "k2"]) assert.equal(await send(data, "sidebar_nav", () => "yes", key), false, "a site that a link loaded into the frame has no key");
    }
    assert.deepEqual([opened, drafts], [[], []]);
    assert.equal(await send(link, "sidebar_nav", () => "yes"), true);
    assert.equal(await send(draft, "sidebar_nav", () => "yes"), true);
    assert.deepEqual([opened, drafts], [["https://example.org/a"], ["read this"]]);
  });
});

test("a click counts once and only for the page it was made in", async (t) => {
  const frame = {} as Element;
  const press: Array<() => void> = [];
  let now = 0;
  let focused: unknown = frame;
  const user = { isActive: true };
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userActivation: user }, configurable: true, writable: true });
  t.after(() => { if (nav) Object.defineProperty(globalThis, "navigator", nav); });
  t.mock.method(performance, "now", () => now);
  t.after(installGlobals({
    document: { get activeElement() { return focused; } },
    window: { addEventListener: (_: string, cb: () => void) => press.push(cb), removeEventListener() {} },
  }));
  const settled = () => new Promise((done) => setTimeout(done));
  // `own` is what Chromium says about the sending page. Engines without the field leave it out.
  const page = () => {
    const clicks = watchPageClicks();
    return async (own?: { isActive: boolean } | null) => {
      const click = clicks.take((own === undefined ? {} : { userActivation: own }) as MessageEvent, frame);
      await settled();
      return click;
    };
  };

  // Chromium: its word is enough right after a press in the host, and a page that sends none is refused.
  let send = page();
  assert.equal(await send({ isActive: false }), "no");
  assert.equal(await send(null), "no");
  assert.equal(await send({ isActive: true }), "yes");
  // The desktop bridge does not spend the click, so it cannot count twice.
  now = 999;
  assert.equal(await send({ isActive: true }), "no");
  now = 1000;
  assert.equal(await send({ isActive: true }), "unclear");
  // A browser does spend it: whatever was already on its way is refused, and the next click counts at once.
  send = page();
  const spent = send({ isActive: true });
  user.isActive = false;
  assert.equal(await spent, "yes");
  assert.equal(await send({ isActive: true }), "no");
  user.isActive = true;
  assert.equal(await send({ isActive: true }), "yes");

  // Other engines: the page can take the focus, so a press in the host less than five seconds ago leaves it unclear.
  send = page();
  now += 4999;
  assert.equal(await send(), "unclear");
  now += 5000;
  assert.equal(await send(), "yes");
  now += 5000;
  press.at(-1)!();
  assert.equal(await send(), "unclear");
  now += 5000;
  focused = {};
  assert.equal(await send(), "no");
  focused = frame;
  user.isActive = false;
  assert.equal(await send(), "no");
});

test("openExternalUrl opens only http(s) links", async (t) => {
  const opened: string[] = [];
  let asked = 0;
  let launches = true;
  const open = (url: string) => { opened.push(url); if (!launches) throw new Error("blocked"); return null; };
  t.after(installGlobals({ window: { location: { hash: "", search: "" }, open } }));
  const send = async (url: unknown, click: PageClick = "yes") => {
    const replies: boolean[] = [];
    await handlePluginOpenUrl({ url }, (ok) => replies.push(ok), "Reader", () => { asked += 1; return click; });
    assert.equal(replies.length, 1);
    return replies[0];
  };
  for (const bad of [
    undefined, 42, "", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "mailto:a@b.c", "tel:123",
    "clowder://topic/1", "/api/v1/topics", "//example.org", "https://example.org/\n", `https://example.org/${"a".repeat(5000)}`,
  ]) assert.equal(await send(bad), false, String(bad).slice(0, 60));
  assert.deepEqual([opened, asked], [[], 0], "a link that would not open leaves the click unspent");

  assert.equal(await send("https://example.org/no", "no"), false);
  assert.equal(await send("https://example.org/one"), true);
  assert.equal(await send("http://example.org/two"), true);
  launches = false;
  assert.equal(await send("https://example.org/three"), false);
  assert.deepEqual(opened, ["https://example.org/one", "http://example.org/two", "https://example.org/three"]);
});

test("an unclear click puts one notice to the user, and only its button acts", async (t) => {
  const done: string[] = [];
  resetToastsForTest();
  t.after(resetToastsForTest);
  t.after(installGlobals({ window: { location: { hash: "", search: "" }, open: (url: string) => { done.push(url); return null; } } }));
  const open = async (url: string) => {
    let answer: unknown;
    await handlePluginOpenUrl({ url }, (ok) => { answer = ok; }, "Reader", () => "unclear");
    return answer;
  };
  const draft = (text: string) => {
    let answer: unknown;
    handlePluginTopicDraft({ text }, (ok) => { answer = ok; }, "Reader", () => "unclear", (v) => done.push(v));
    return answer;
  };
  const long = `https://user@example.org/${"a".repeat(300)}`;
  assert.equal(await open(long), true);
  assert.equal(draft("swapped under the pointer"), false);
  assert.equal(await open("https://example.org/swapped"), false);
  const [notice] = getToasts();
  assert.equal(getToasts().length, 1);
  assert.match(notice.title, /Reader.* example\.org$/, "the user sees the real host");
  assert.equal(notice.detail, `${long.slice(0, 200)}…`);
  assert.deepEqual(done, []);
  notice.action!.onClick();
  assert.deepEqual(done, [long]);

  resetToastsForTest();
  assert.equal(draft("read this"), true);
  assert.deepEqual(done, [long]);
  assert.equal(getToasts()[0].detail, "read this");
  getToasts()[0].action!.onClick();
  assert.deepEqual(done, [long, "read this"]);
});

test("startTopicDraft fills the new-topic draft within 8000 characters and never replaces what is there", (t) => {
  const started: string[] = [];
  let asked = 0;
  const send = (text: unknown, click: PageClick = "yes") => {
    const replies: boolean[] = [];
    handlePluginTopicDraft({ text }, (ok) => replies.push(ok), "Reader", () => { asked += 1; return click; }, (v) => started.push(v));
    assert.equal(replies.length, 1);
    return replies[0];
  };
  for (const bad of [undefined, 42, "", " \n ", "a".repeat(8001)]) assert.equal(send(bad), false);
  assert.equal(asked, 0);
  assert.equal(send("read this", "no"), false);
  const atLimit = "中".repeat(8000);
  assert.equal(send(atLimit), true);
  assert.deepEqual(started, [atLimit]);

  t.after(installGlobals({ window: { localStorage: makeMemoryStorage(), addEventListener() {}, removeEventListener() {} } }));
  resetDraftStoreForTest();
  t.after(resetDraftStoreForTest);
  const key = "__new__";
  const projects: (string | null | undefined)[] = [];
  const start = (projectId?: string | null) => projects.push(projectId);
  startPluginTopicDraft(key, "read A", start);
  assert.equal(getTopicDraft(key).text, "read A");
  startPluginTopicDraft(key, "read A", start);
  assert.equal(getTopicDraft(key).text, "read A", "clicking the same item twice adds it once");
  const quote = { messageId: "m1", topicId: "t1", text: "quoted" } as never;
  updateTopicDraft(key, (prev) => ({ ...prev, text: "my own words\n", quote }));
  startPluginTopicDraft(key, "read B", start);
  assert.deepEqual(projects, [null, null, null], "plugin drafts do not inherit the current project");
  assert.equal(getTopicDraft(key).text, "my own words\n\nread B");
  assert.equal(getTopicDraft(key).quote, quote);
});
