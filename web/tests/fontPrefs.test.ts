import assert from "node:assert/strict";
import test from "node:test";
import { buildThemeCss, postThemeCssToIframe } from "../src/components/markdown/htmlVisualSandbox.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import {
  buildFontPickerGroups,
  clearFontCatalogCacheForTest,
  detectFontAvailable,
  loadBrowserLocalFontsOnDemand,
  loadFontCatalog,
  probeCuratedBrowserFonts,
  type FontCatalogEntry,
} from "../src/lib/fontCatalog.ts";
import {
  DEFAULT_FONT_BODY_STACK,
  DEFAULT_FONT_CODE_STACK,
  defaultFonts,
  formatCssFontFamily,
  getFonts,
  initFonts,
  normalizeFontFamily,
  readFonts,
  resolveFontBodyStack,
  resolveFontCodeStack,
  setFonts,
  subscribeFonts,
} from "../src/lib/fontPrefs.ts";

function installMockBrowserEnv() {
  const store = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const storageListeners: Array<(ev: { key: string | null }) => void> = [];

  const mockLocalStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
  const mockDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {
        setProperty: (name: string, val: string) => styleProps.set(name, val),
        removeProperty: (name: string) => styleProps.delete(name),
      },
    },
  };
  const mockWin = {
    addEventListener: (type: string, fn: (ev: { key: string | null }) => void) => {
      if (type === "storage") storageListeners.push(fn);
    },
    dispatchStorage: (key: string | null) => {
      for (const fn of storageListeners) fn({ key });
    },
  };

  const prev = {
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    window: globalThis.window,
  };
  Object.defineProperty(globalThis, "localStorage", { value: mockLocalStorage, configurable: true });
  Object.defineProperty(globalThis, "document", { value: mockDoc, configurable: true });
  Object.defineProperty(globalThis, "window", { value: mockWin, configurable: true });

  return {
    store,
    styleProps,
    mockWin,
    restore() {
      setFonts(defaultFonts);
      Object.defineProperty(globalThis, "localStorage", { value: prev.localStorage, configurable: true });
      Object.defineProperty(globalThis, "document", { value: prev.document, configurable: true });
      Object.defineProperty(globalThis, "window", { value: prev.window, configurable: true });
    },
  };
}

test("fontPrefs normalizes, escapes CSS font families, and prepends to default stacks", () => {
  assert.equal(normalizeFontFamily('  "JetBrains Mono"  '), "JetBrains Mono");
  assert.equal(normalizeFontFamily("LXGW WenKai; } body { color: red } </style>"), "LXGW WenKai body color: red /style");
  assert.equal(normalizeFontFamily("Bad\nFont\x00Name"), "BadFontName");
  assert.equal(formatCssFontFamily("Inter"), '"Inter"');
  assert.equal(formatCssFontFamily('Weird "Quote" \\ Font'), '"Weird \\"Quote\\" \\\\ Font"');
  assert.equal(formatCssFontFamily("monospace"), "monospace");

  assert.equal(resolveFontBodyStack(""), DEFAULT_FONT_BODY_STACK);
  assert.equal(resolveFontBodyStack("Inter"), `"Inter", ${DEFAULT_FONT_BODY_STACK}`);
  assert.equal(resolveFontCodeStack(""), DEFAULT_FONT_CODE_STACK);
  assert.equal(resolveFontCodeStack("JetBrains Mono"), `"JetBrains Mono", ${DEFAULT_FONT_CODE_STACK}`);
});

test("fontPrefs persists per-device families, syncs CSS vars, storage events, and sandbox theme CSS", () => {
  const env = installMockBrowserEnv();
  try {
    // Backwards compatible with legacy size-only localStorage entries.
    env.store.set("clowder-font-prefs", JSON.stringify({ ui: 16, content: 17 }));
    assert.deepEqual(readFonts(), { ui: 16, content: 17, bodyFamily: "", codeFamily: "" });

    let notifications = 0;
    const unsub = subscribeFonts(() => {
      notifications += 1;
    });
    initFonts();
    assert.equal(env.styleProps.get("--font-size-ui"), "16px");
    assert.equal(env.styleProps.has("--font-body"), false);

    setFonts({ ui: 15, content: 16, bodyFamily: "LXGW WenKai", codeFamily: "JetBrains Mono" });
    assert.equal(getFonts().bodyFamily, "LXGW WenKai");
    assert.equal(env.styleProps.get("--font-body"), `"LXGW WenKai", ${DEFAULT_FONT_BODY_STACK}`);
    assert.equal(env.styleProps.get("--font-code"), `"JetBrains Mono", ${DEFAULT_FONT_CODE_STACK}`);

    const lightCss = buildThemeCss("light");
    assert.ok(lightCss.includes(`--font-body: "LXGW WenKai", ${DEFAULT_FONT_BODY_STACK};`));
    assert.ok(lightCss.includes(`--font-code: "JetBrains Mono", ${DEFAULT_FONT_CODE_STACK};`));

    // Newly mounted fullscreen/reloaded iframes sync the latest custom font CSS on load.
    const posted: Array<{ msg: unknown; origin: string }> = [];
    postThemeCssToIframe(
      { contentWindow: { postMessage: (msg, origin) => posted.push({ msg, origin }) } },
      "light",
    );
    assert.equal(posted.length, 1);
    assert.equal(posted[0].origin, "*");
    const themeMsg = posted[0].msg as { __clowderTheme: boolean; css: string };
    assert.equal(themeMsg.__clowderTheme, true);
    assert.ok(themeMsg.css.includes(`--font-body: "LXGW WenKai", ${DEFAULT_FONT_BODY_STACK};`));
    assert.ok(themeMsg.css.includes(`--font-code: "JetBrains Mono", ${DEFAULT_FONT_CODE_STACK};`));

    // Cross-tab storage sync updates live state and notifies subscribers.
    const beforeNotify = notifications;
    env.store.set("clowder-font-prefs", JSON.stringify({ ui: 14, content: 15, bodyFamily: "Inter" }));
    env.mockWin.dispatchStorage("clowder-font-prefs");
    assert.equal(getFonts().bodyFamily, "Inter");
    assert.equal(getFonts().codeFamily, "");
    assert.equal(env.styleProps.has("--font-code"), false);
    assert.ok(notifications > beforeNotify);

    // Reset clears both CSS overrides and localStorage key.
    setFonts(defaultFonts);
    assert.equal(env.store.has("clowder-font-prefs"), false);
    assert.equal(env.styleProps.has("--font-body"), false);
    assert.equal(env.styleProps.has("--font-code"), false);

    // Blocked site storage (getter throws SecurityError) must not throw out of readFonts/setFonts.
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new Error("SecurityError: storage disabled");
      },
      configurable: true,
    });
    assert.deepEqual(readFonts(), defaultFonts);
    setFonts({ ui: 15, content: 16, bodyFamily: "Georgia", codeFamily: "" });
    assert.equal(getFonts().bodyFamily, "Georgia");
    unsub();
  } finally {
    env.restore();
  }
});

test("fontCatalog probes browser fonts via Canvas widths without touching backend", async () => {
  const installed = new Set(["PingFang SC", "JetBrains Mono", "Custom Hand Font"]);
  const fakeMeasure = (cssFont: string) => {
    for (const name of installed) {
      if (cssFont.includes(`"${name}"`)) return 312.5;
    }
    if (cssFont.endsWith("monospace")) return 280;
    if (cssFont.endsWith("serif")) return 245;
    return 260;
  };

  assert.equal(detectFontAvailable("Custom Hand Font", fakeMeasure), true);
  assert.equal(detectFontAvailable("Missing Font XYZ", fakeMeasure), false);

  const probed = probeCuratedBrowserFonts(fakeMeasure);
  assert.deepEqual(
    probed.map((e) => e.family),
    ["PingFang SC", "JetBrains Mono"],
  );
  assert.equal(probed[0].monospace, false);
  assert.equal(probed[1].monospace, true);

  // Without desktop bridge, loadFontCatalog never calls fetch().
  setDesktopBridgeForTest(null);
  clearFontCatalogCacheForTest();
  const prevFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("browser fallback must not fetch host fonts");
  }) as typeof fetch;
  try {
    const snap = await loadFontCatalog();
    assert.equal(snap.source, "browser-probe");
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = prevFetch;
    clearFontCatalogCacheForTest();
  }
});

test("fontCatalog uses desktopBridge /fonts when available and supports on-demand queryLocalFonts", async () => {
  clearFontCatalogCacheForTest();
  const prevFetch = globalThis.fetch;
  let requestedUrl = "";
  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:45678",
    token: "secret-tok",
    platform: "darwin",
    canOpenSettings: true,
    supportsSystemFonts: true,
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    requestedUrl = String(input);
    return new Response(
      JSON.stringify({
        supported: true,
        fonts: [
          { family: ".HiddenInternal", monospace: false },
          { family: "Menlo", monospace: true },
          { family: "PingFang SC", displayName: "苹方-简", monospace: false },
          { family: "DengXian", displayName: "等线", monospace: false },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const snap = await loadFontCatalog();
    assert.equal(requestedUrl, "http://127.0.0.1:45678/fonts");
    assert.equal(snap.source, "desktop");
    assert.deepEqual(
      snap.fonts.map((f) => f.family),
      ["Menlo", "PingFang SC", "DengXian"],
    );

    // Bidirectional zh/en search and monospace-first grouping.
    const zhSearch = buildFontPickerGroups(snap.fonts, "苹方", "body", "zh-CN");
    assert.equal(zhSearch[0]?.items[0]?.family, "PingFang SC");

    const enSearch = buildFontPickerGroups(snap.fonts, "dengxian", "body", "en");
    assert.equal(enSearch[0]?.items[0]?.family, "DengXian");

    const codeGroups = buildFontPickerGroups(snap.fonts, "", "code", "zh-CN");
    assert.equal(codeGroups[0]?.id, "mono");
    assert.deepEqual(
      codeGroups[0]?.items.map((f) => f.family),
      ["Menlo"],
    );
    assert.equal(codeGroups[1]?.id, "other");
  } finally {
    globalThis.fetch = prevFetch;
    setDesktopBridgeForTest(null);
    clearFontCatalogCacheForTest();
  }

  // On-demand browser queryLocalFonts: empty [] (Chrome permission denied) preserves existing cache
  // and allows retrying once permission is granted.
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  setDesktopBridgeForTest(null);
  clearFontCatalogCacheForTest();
  Object.defineProperty(globalThis, "document", {
    value: {
      createElement: () => ({
        getContext: () => ({
          font: "",
          measureText() {
            return this.font.includes('"Menlo"') ? { width: 312 } : { width: 260 };
          },
        }),
      }),
    },
    configurable: true,
  });

  let allowLocalFonts = false;
  Object.defineProperty(globalThis, "window", {
    value: {
      queryLocalFonts: async () =>
        allowLocalFonts
          ? [
              { family: "@Microsoft YaHei" },
              { family: ".SF NS" },
              { family: "JetBrains Mono" },
              { family: "JetBrains Mono" },
              { family: "Acme Coding Mono" },
              { family: "PingFang SC" },
            ]
          : [],
    },
    configurable: true,
  });
  try {
    const initial = await loadFontCatalog();
    assert.equal(initial.source, "browser-probe");
    assert.equal(initial.fonts.length, 1);

    await assert.rejects(() => loadBrowserLocalFontsOnDemand(), /empty/);
    const afterDenied = await loadFontCatalog();
    assert.equal(afterDenied.source, "browser-probe");
    assert.equal(afterDenied.fonts.length, 1);

    allowLocalFonts = true;
    const snap = await loadBrowserLocalFontsOnDemand();
    assert.equal(snap.source, "local-fonts-api");
    const byFamily = new Map<string, FontCatalogEntry>(snap.fonts.map((f) => [f.family, f]));
    assert.equal(byFamily.has("@Microsoft YaHei"), false);
    assert.equal(byFamily.has(".SF NS"), false);
    assert.equal(byFamily.get("JetBrains Mono")?.monospace, true);
    assert.equal(byFamily.get("Acme Coding Mono")?.monospace, true);
    assert.equal(byFamily.get("PingFang SC")?.monospace, false);
  } finally {
    Object.defineProperty(globalThis, "window", { value: prevWin, configurable: true });
    Object.defineProperty(globalThis, "document", { value: prevDoc, configurable: true });
    clearFontCatalogCacheForTest();
  }
});
