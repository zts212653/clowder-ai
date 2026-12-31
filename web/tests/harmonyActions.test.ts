import test from "node:test";
import assert from "node:assert/strict";

async function setup(t, shared = false, actions = true) {
  let receive;
  const sent = [];
  const page = {
    location: { origin: "https://clowder.localhost" },
    top: null,
    addEventListener(name, fn) { if (name === "message") receive = fn; },
  };
  page.top = page;
  globalThis.window = page;
  globalThis.document = { addEventListener() {}, querySelector() { return null; } };
  const attach = port => receive({ data: "clowder:harmony", source: null, ports: [port] });
  const replace = () => attach({ postMessage() {}, close() {} });
  t.after(() => {
    try { replace(); } finally { delete globalThis.window; delete globalThis.document; }
  });
  const api = shared
    ? await import("../src/lib/harmonyBridge.ts")
    : await import("../src/lib/harmonyBridge.ts?" + encodeURIComponent(t.name));
  const port = { postMessage(data) { sent.push(data); }, close() {} };
  attach(port);
  if (actions) port.onmessage({ data: "actions-v1" });
  sent.length = 0;
  return { api, sent, emit: data => port.onmessage({ data }), replace };
}

test("an older shell retains pairing without claiming unsupported actions", async t => {
  const { api, sent, emit, replace } = await setup(t, false, false);
  emit("disabled");
  assert.ok(api.isHarmonyApp());
  assert.equal(api.openHarmonyLink("https://example.test/"), false);
  assert.equal(await api.saveHarmonyBlob(new Blob(["x"]), "x"), "save-error");
  assert.deepEqual(sent, []);
  emit("actions-v1");
  assert.deepEqual(sent, ["actions-v1"]);
  assert.ok(api.openHarmonyLink("https://example.test/"));
  replace();
  assert.equal(api.openHarmonyLink("https://example.test/"), false);
});

test("back consumes a preview, then the topic, then backgrounds the app", async t => {
  const { emit, sent } = await setup(t);
  let topic = true, preview = true;
  const { registerMobileBack } = await import("../src/lib/mobileBack.ts");
  const offBase = registerMobileBack(() => {
    if (!topic) return false;
    topic = false;
    return true;
  }, true);
  t.after(offBase);
  const off = registerMobileBack(() => { preview = false; return true; });
  emit("back");
  assert.equal(preview, false);
  assert.equal(topic, true);
  off();
  emit("back");
  emit("back");
  assert.equal(topic, false);
  assert.deepEqual(sent, ["handled", "handled", "root"]);
});

test("external links leave via the phone only, with no pairing or local URLs", async t => {
  const { api, sent } = await setup(t);
  for (const url of [
    "file:///x", "javascript:alert(1)", "https://clowder.localhost/api/v1/x", "https://u:p@example.test",
    "https://example.test/#pair=secret", "https://example.test/?pairSecret=t", "https://example.test/#%70air%3Da",
  ]) {
    assert.equal(api.openHarmonyLink(url), false, url);
  }
  assert.ok(api.openHarmonyLink("https://example.test/trip?q=1#map"));
  assert.deepEqual(sent, ["open:https://example.test/trip?q=1#map"]);
});

test("web links keep percent signs and legacy bytes without hiding encoded controls or pairing data", async t => {
  const { api, sent } = await setup(t);
  for (const tail of ["100%", "%D6%D0%CE%C4", "a@b.test", "%E4%B8%AD%"]) {
    const href = "https://example.test/?q=" + tail;
    assert.ok(api.openHarmonyLink(href), tail);
    assert.equal(sent.pop(), "open:" + href);
  }
  for (const tail of ["%D6%0a", "%C2%85%", "%D6%5C", "100%&%70air%3Dsecret", "%D6pair%53ecret"]) {
    assert.equal(api.openHarmonyLink("https://example.test/?q=" + tail), false, tail);
  }
  assert.deepEqual(sent, []);
});

test("native link errors use the shared toast even without a mounted click listener", async t => {
  const { emit } = await setup(t);
  const { getToasts, resetToastsForTest } = await import("../src/lib/toast.ts");
  t.after(resetToastsForTest);
  emit("open-error");
  assert.match(getToasts()[0]?.title ?? "", /无法打开链接|Could not open link/);
});

test("phone numbers and email drafts are limited to safe system actions", async t => {
  const { api, sent } = await setup(t);
  for (const href of ["tel:*123%23", "tel:123,99", "tel:123;ext=4", "tel://123", "tel:---",
    "mailto:", "mailto://a@b.test", "mailto:me@example.test?subject=x%0aBcc:evil@example.test",
    "mailto:a@b.test?pairSecret=x", "sms:123", "https://example.test/%0d%0a", "https://example.test/%C2%85"]) {
    assert.equal(api.openHarmonyLink(href), false, href);
  }
  assert.ok(api.openHarmonyLink("tel:+86-12345678"));
  assert.ok(api.openHarmonyLink("mailto:hello@example.test?subject=Hello%20there"));
  assert.deepEqual(sent, ["open:tel:+8612345678", "open:mailto:hello@example.test?subject=Hello%20there"]);
});

test("HTML download sends intact binary data in bounded chunks, waits for save result", async t => {
  const { api, emit, sent } = await setup(t);
  const blob = new Blob(["示例页", new Uint8Array(3 * 1024 * 1024)]);
  const save = api.saveHarmonyBlob(blob, "../示例页.html");
  assert.equal(sent.length, 1);
  assert.equal(sent.shift(), "save:" + blob.size + ":示例页.html");
  assert.equal(await api.saveHarmonyBlob(blob, "b"), "busy");
  let bytes = 0;
  const buffers = [];
  while (bytes < blob.size) {
    emit("pull");
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise(r => setTimeout(r, 1));
    const buf = sent.shift();
    assert.ok(buf instanceof ArrayBuffer && buf.byteLength > 0 && buf.byteLength <= 128 * 1024);
    bytes += buf.byteLength;
    buffers.push(buf);
  }
  emit("saved");
  assert.equal(await save, "saved");
  assert.deepEqual(await new Blob(buffers).arrayBuffer(), await blob.arrayBuffer());
});

test("cancel and channel replacement release the save slot", async t => {
  const { api, emit, replace } = await setup(t);
  const p = api.saveHarmonyBlob(new Blob(["x"]), "x");
  emit("cancel-save");
  assert.equal(await p, "cancel-save");
  const q = api.saveHarmonyBlob(new Blob(["y"]), "y");
  replace();
  assert.equal(await q, "save-error");
});

test("a work preview cannot swallow the download click at its panel boundary", async t => {
  const { sent } = await setup(t, true);
  const { installHarmonyLinks } = await import("../src/lib/desktopDownload.ts");
  const captures = new Set();
  document.addEventListener = (name, fn, capture) => {
    if (name === "click" && capture === true) captures.add(fn);
  };
  document.removeEventListener = (name, fn, capture) => {
    if (name === "click" && capture === true) captures.delete(fn);
  };
  const off = installHarmonyLinks();
  assert.equal(captures.size, 1);
  const [click] = captures;
  let stopped = false;
  const anchor = { href: "data:text/html,test", hasAttribute: k => k === "download", download: "地图.html" };
  const event = { button: 0, target: { closest: () => anchor }, preventDefault() {}, stopPropagation() { stopped = true; } };
  click({ ...event, isTrusted: false });
  assert.equal(stopped, false);
  click({ ...event, isTrusted: true });
  assert.ok(stopped);
  for (let i = 0; i < 100 && !sent.length; i++) await new Promise(r => setTimeout(r, 1));
  assert.deepEqual(sent, ["save:4:地图.html"]);
  off();
  assert.equal(captures.size, 0);
});
