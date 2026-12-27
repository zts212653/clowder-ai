import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  VISUAL_RESOURCE_TIMEOUT_MS,
  buildVisualBridgeScript,
  formatVisualResourceNotice,
  parseVisualResourceNotice,
  type VisualResourceNotice,
} from "../src/components/markdown/htmlVisualFallback.ts";
import {
  IFRAME_CSP,
  buildSandboxedSrcDoc,
  buildThemeCss,
} from "../src/components/markdown/htmlVisualSandbox.ts";

type Listener = (ev?: any) => void;

function makeElement(tag: string, attrs: Record<string, string> = {}) {
  const listeners: Record<string, Listener[]> = {};
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ||= []).push(fn);
    },
    dispatch(type: string, ev: any = {}) {
      for (const fn of [...(listeners[type] ?? [])]) fn(ev);
    },
    querySelectorAll() {
      return [];
    },
  };
}

function createHarness(initialOnline: boolean) {
  const posted: Array<{ msg: any; target: string }> = [];
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimerId = 1;
  const elements: any[] = [];
  const docListeners: Record<string, Listener[]> = {};
  const winListeners: Record<string, Listener[]> = {};
  const themeEl = { textContent: "orig" };

  const document: any = {
    nodeType: 9,
    body: null,
    documentElement: { style: {} },
    addEventListener(type: string, fn: Listener) {
      (docListeners[type] ||= []).push(fn);
    },
    getElementById(id: string) {
      return id === "clowder-theme-vars" ? themeEl : null;
    },
    querySelectorAll() {
      return elements.filter((el) => {
        if (el.tagName === "SCRIPT" && el.getAttribute("src") !== null) return true;
        if (el.tagName === "LINK" && el.getAttribute("rel") !== null) return true;
        return false;
      });
    },
  };
  const parent = {
    postMessage(msg: any, target: string) {
      posted.push({ msg, target });
    },
  };
  const win: any = {
    parent,
    innerWidth: 1024,
    addEventListener(type: string, fn: Listener) {
      (winListeners[type] ||= []).push(fn);
    },
  };
  const navigator = { onLine: initialOnline };
  let observerCallback: ((records: any[]) => void) | null = null;

  const sandbox: Record<string, any> = {
    window: win,
    document,
    navigator,
    console,
    setTimeout(fn: () => void, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    MutationObserver: class {
      constructor(cb: (records: any[]) => void) {
        observerCallback = cb;
      }
      observe() {}
    },
  };

  vm.runInNewContext(buildVisualBridgeScript("frame-1"), sandbox, { timeout: 1000 });

  return {
    posted,
    timers,
    document,
    win,
    parent,
    themeEl,
    setOnline(online: boolean) {
      navigator.onLine = online;
    },
    addElement(el: any) {
      elements.push(el);
      observerCallback?.([{ addedNodes: [el] }]);
    },
    emitWindow(type: string, ev?: any) {
      for (const fn of [...(winListeners[type] ?? [])]) fn(ev);
    },
    emitDocument(type: string, ev?: any) {
      for (const fn of [...(docListeners[type] ?? [])]) fn(ev);
    },
    fireTimers() {
      for (const [id, timer] of [...timers.entries()]) {
        timers.delete(id);
        timer.fn();
      }
    },
    resourceMessages() {
      return posted.filter((p) => p.msg?.type === "resource").map((p) => p.msg);
    },
  };
}

function preview(height: number) {
  const h = createHarness(true);
  h.win.innerHeight = 64;
  h.win.getComputedStyle = (el: any) => el.style;
  h.document.body = {
    offsetHeight: height, scrollHeight: height, clientHeight: height, children: [], style: {},
    getBoundingClientRect() { return { width: h.win.innerWidth, height: this.offsetHeight, top: 0 }; },
  };
  h.document.styleSheets = [];
  return h;
}

test("matched viewport heights follow the preview width and can shrink after a resize", () => {
  for (const style of [{ height: "100vh" }, { minHeight: "100dvh" }]) {
    const h = preview(70);
    const stage = { offsetHeight: 70, offsetWidth: 1024 };
    h.document.styleSheets = [{
      ownerNode: { tagName: "STYLE" }, cssRules: [{ selectorText: "main", style }],
    }];
    h.document.querySelectorAll = (selector: string) => selector === "main" ? [stage] : [];
    h.emitWindow("DOMContentLoaded");
    assert.equal(h.posted.at(-1)?.msg.height, 576);
    h.win.innerWidth = 360;
    stage.offsetWidth = 360;
    stage.offsetHeight = 576;
    h.win.innerHeight = h.document.body.offsetHeight = h.document.body.scrollHeight = 576;
    h.emitWindow("resize");
    h.win.clowder.notifyHeight();
    assert.equal(h.posted.at(-1)?.msg.height, 420);
  }
});

test("inline viewport plus a footer does not keep growing, and tall articles retain their height", () => {
  const h = preview(134);
  const stage = { style: { height: "100vh" }, offsetHeight: 64, offsetWidth: 1024 };
  h.document.querySelectorAll = (selector: string) => selector === "[style]" ? [stage] : [];
  h.emitWindow("DOMContentLoaded");
  h.win.innerHeight = stage.offsetHeight = 576;
  h.document.body.scrollHeight = 646;
  h.emitWindow("resize");
  assert.equal(h.posted.at(-1)?.msg.height, 576);

  const article = preview(940);
  article.document.body.style.minHeight = "100vh";
  article.document.body.offsetWidth = 1024;
  article.document.querySelectorAll = () => [article.document.body];
  article.emitWindow("DOMContentLoaded");
  article.win.innerHeight = 940;
  article.emitWindow("resize");
  assert.equal(article.posted.at(-1)?.msg.height, 940);
});

test("fixed stages and clipped slides get room while small charts and toolbars stay compact", () => {
  const h = preview(70);
  const panel = {
    style: { position: "fixed" },
    getBoundingClientRect: () => ({ top: 40, width: 1024, height: 24 }),
  };
  h.document.body.children.push(panel);
  h.emitWindow("DOMContentLoaded");
  assert.equal(h.posted.at(-1)?.msg.height, 70);
  panel.getBoundingClientRect = () => ({ top: 0, width: 1024, height: 64 });
  h.win.clowder.notifyHeight();
  assert.equal(h.posted.at(-1)?.msg.height, 576);

  const clipped = preview(64);
  clipped.document.documentElement.style.overflowY = "hidden";
  clipped.document.body.style.overflowY = "hidden";
  clipped.document.body.scrollHeight = 380;
  clipped.win.clowder.notifyHeight();
  assert.equal(clipped.posted.at(-1)?.msg.height, 576);
});

test("prelude bridge keeps clowder bridge ids and only accepts theme updates from parent", () => {
  const harness = createHarness(true);

  harness.emitWindow("message", {
    source: {},
    data: { __clowderTheme: true, css: "evil-theme" },
  });
  assert.equal(harness.themeEl.textContent, "orig");

  harness.emitWindow("message", {
    source: harness.parent,
    data: { __clowderTheme: true, css: ".ok {}" },
  });
  assert.equal(harness.themeEl.textContent, ".ok {}");

  harness.win.clowder.fill("hello");
  harness.win.clowder.send("go");
  const bridgePosts = harness.posted.map((p) => ({
    __clowderVisual: p.msg.__clowderVisual,
    id: p.msg.id,
    type: p.msg.type,
    text: p.msg.text,
  }));
  assert.deepEqual(bridgePosts, [
    { __clowderVisual: true, id: "frame-1", type: "fill", text: "hello" },
    { __clowderVisual: true, id: "frame-1", type: "send", text: "go" },
  ]);
  assert.ok(harness.posted.every((p) => p.target === "*"));
});

test("static inline-only HTML never triggers a resource warning, even offline", () => {
  const harness = createHarness(false);
  harness.addElement(makeElement("script"));
  harness.addElement(makeElement("link", { rel: "icon", href: "https://example.com/fav.ico" }));
  harness.addElement(
    makeElement("script", { type: "text/template", src: "https://example.com/tpl.js" }),
  );

  assert.equal(harness.timers.size, 0);
  harness.fireTimers();
  harness.emitWindow("error", {
    target: makeElement("img", { src: "https://example.com/static.png" }),
  });
  assert.deepEqual(harness.resourceMessages(), []);
});

test("external script load clears the timeout and failures report failed/offline", () => {
  const harness = createHarness(true);
  const script = makeElement("script", { src: "https://cdn.jsdelivr.net/npm/app.js" });
  harness.addElement(script);
  assert.equal(harness.timers.size, 1);
  assert.equal([...harness.timers.values()][0].delay, VISUAL_RESOURCE_TIMEOUT_MS);

  script.dispatch("load");
  assert.equal(harness.timers.size, 0);
  assert.deepEqual(harness.resourceMessages(), []);

  const style = makeElement("link", {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Noto+Sans+SC",
  });
  harness.addElement(style);
  style.dispatch("error");

  const messages = harness.resourceMessages();
  assert.equal(messages.length, 1);
  const msg = messages[0];
  assert.equal(msg.__clowderVisual, true);
  assert.equal(msg.id, "frame-1");
  assert.equal(msg.status, "failed");
  assert.equal(msg.kind, "style");
  assert.deepEqual(parseVisualResourceNotice(msg, "frame-1"), {
    status: "failed",
    kind: "style",
  });
  assert.equal(parseVisualResourceNotice(msg, "other-frame"), null);

  const offlineHarness = createHarness(false);
  const offlineScript = makeElement("script", { src: "https://unpkg.com/x.js" });
  offlineHarness.addElement(offlineScript);
  offlineScript.dispatch("error");
  assert.deepEqual(offlineHarness.resourceMessages().map((m) => [m.status, m.kind]), [
    ["offline", "script"],
  ]);
});

test("pending external resources time out and CSP-blocked resources report blocked", () => {
  const harness = createHarness(true);
  harness.addElement(makeElement("style"));
  harness.addElement(makeElement("script", { src: "https://cdnjs.cloudflare.com/ajax/libs/x.js" }));
  assert.equal(harness.timers.size, 1);
  harness.fireTimers();
  const timeoutMessages = harness.resourceMessages();
  assert.equal(timeoutMessages.length, 1);
  assert.equal(timeoutMessages[0].status, "timeout");
  assert.equal(timeoutMessages[0].kind, "script");
  assert.deepEqual(parseVisualResourceNotice(timeoutMessages[0], "frame-1"), {
    status: "timeout",
    kind: "script",
  });

  const blockedScript = createHarness(true);
  blockedScript.emitDocument("securitypolicyviolation", { effectiveDirective: "script-src-elem" });
  assert.deepEqual(blockedScript.resourceMessages().map((m) => [m.status, m.kind]), [
    ["blocked", "script"],
  ]);

  const blockedStyle = createHarness(true);
  blockedStyle.emitWindow("securitypolicyviolation", { violatedDirective: "style-src-elem" });
  assert.deepEqual(blockedStyle.resourceMessages().map((m) => [m.status, m.kind]), [
    ["blocked", "style"],
  ]);

  const unrelatedViolation = createHarness(true);
  unrelatedViolation.emitDocument("securitypolicyviolation", { effectiveDirective: "connect-src" });
  assert.deepEqual(unrelatedViolation.resourceMessages(), []);
});

test("parseVisualResourceNotice validates shape/id and formatVisualResourceNotice copy", () => {
  assert.equal(parseVisualResourceNotice(null, "frame-1"), null);
  assert.equal(parseVisualResourceNotice({}, "frame-1"), null);
  assert.equal(
    parseVisualResourceNotice(
      { __clowderVisual: true, id: "frame-1", type: "fill", kind: "script", status: "failed" },
      "frame-1",
    ),
    null,
  );
  assert.equal(
    parseVisualResourceNotice(
      { __clowderVisual: true, id: "frame-1", type: "resource", kind: "image", status: "failed" },
      "frame-1",
    ),
    null,
  );
  assert.equal(
    parseVisualResourceNotice(
      { __clowderVisual: true, id: "frame-1", type: "resource", kind: "script", status: "weird" },
      "frame-1",
    ),
    null,
  );

  const cases: Array<[VisualResourceNotice, string]> = [
    [
      { status: "offline", kind: "script" },
      "当前处于离线状态，外部脚本未能加载，预览可能不完整。",
    ],
    [{ status: "failed", kind: "style" }, "外部样式加载失败，预览可能不完整。"],
    [{ status: "blocked", kind: "script" }, "外部脚本被安全策略拦截，预览可能不完整。"],
    [{ status: "timeout", kind: "style" }, "外部样式加载超时，预览可能不完整。"],
  ];
  for (const [notice, expected] of cases) {
    assert.equal(formatVisualResourceNotice(notice), expected);
  }
});

test("buildSandboxedSrcDoc injects CSP, theme vars, and @layer clowder-base preset before author styles", () => {
  const fragmentDoc = buildSandboxedSrcDoc(
    `<div class="ui-card"><input type="range" min="1" max="10" /></div>`,
    "f-1",
    "light",
  );
  assert.ok(fragmentDoc.includes(`content="${IFRAME_CSP}"`), "strict CSP must stay injected");
  assert.ok(fragmentDoc.includes('<style id="clowder-theme-vars">'), "theme vars style block required");
  assert.ok(fragmentDoc.includes('<style id="clowder-base-preset">'), "preset style block required");
  assert.ok(fragmentDoc.includes("@layer clowder-base"), "preset must be wrapped in low-specificity @layer");
  assert.ok(fragmentDoc.includes(".ui-card") && fragmentDoc.includes(".ui-kpi") && fragmentDoc.includes(".ui-tabs"));
  assert.ok(fragmentDoc.includes('input[type="range"]'));

  const fullDoc = buildSandboxedSrcDoc(
    `<!doctype html><html><head><style>button { background: red; }</style></head><body><button>Hi</button></body></html>`,
    "f-2",
    "dark",
  );
  const presetPos = fullDoc.indexOf('<style id="clowder-base-preset">');
  const authorPos = fullDoc.indexOf("<style>button { background: red; }</style>");
  assert.ok(presetPos > 0 && authorPos > presetPos, "author styles must follow preset block so custom HTML is never broken");
  assert.ok(buildThemeCss("light").includes("--blue-tint:") && buildThemeCss("dark").includes("--blue-tint:"));
});
