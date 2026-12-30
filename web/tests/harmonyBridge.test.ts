import assert from "node:assert/strict";
import test from "node:test";

test("only the local top-level page can receive a native channel", async () => {
  const listeners = [];
  const page = { addEventListener: (type, fn) => listeners.push(fn), location: { origin: "https://other.test" } };
  page.top = page;
  globalThis.window = page;
  globalThis.document = { addEventListener() {} };
  try {
    await import("../src/lib/harmonyBridge.ts?external");
    assert.equal(listeners.length, 0);
    page.location.origin = "https://clowder.localhost";
    page.top = {};
    await import("../src/lib/harmonyBridge.ts?child");
    assert.equal(listeners.length, 0);
    page.top = page;
    const bridge = await import("../src/lib/harmonyBridge.ts?app");
    const sent = [];
    const port = { postMessage: (msg) => sent.push(msg) };
    const event = { data: "clowder:harmony", source: null, ports: [port] };
    listeners[0]({ ...event, source: {} });
    listeners[0]({ ...event, source: page });
    assert.deepEqual(sent, []);
    listeners[0](event);
    bridge.harmonyAlert("disabled");
    assert.deepEqual(sent, ["status"]);
    port.onmessage({ data: "enabled" });
    bridge.harmonyAlert("hello\nthere");
    bridge.harmonyAlert("https://example.test/#pair=secret");
    bridge.harmonyAlert("🐈".repeat(65));
    assert.deepEqual(sent.slice(-3), ["alert:hello there", "alert:", "alert:" + "🐈".repeat(64)]);
    const results = [];
    bridge.scanHarmonyQr(text => results.push(text), true);
    assert.equal(sent.at(-1), "album");
    port.onmessage({ data: "qr:result" });
    port.onmessage({ data: "qr:duplicate" });
    bridge.scanHarmonyQr(text => results.push(text));
    assert.equal(sent.at(-1), "scan");
    port.onmessage({ data: "cancel" });
    assert.deepEqual(results, ["result", ""]);
    bridge.scanHarmonyQr(text => results.push(text));
    bridge.scanHarmonyQr(); // The pairing sheet is gone before the system picker returns.
    port.onmessage({ data: "qr:late-result" });
    assert.deepEqual(results, ["result", ""]);

    const stale = port.onmessage;
    port.close = () => sent.push("closed");
    const next = { postMessage: (msg) => sent.push(msg) };
    bridge.scanHarmonyQr(text => results.push(text));
    listeners[0]({ ...event, ports: [next] });
    assert.deepEqual(sent.slice(-2), ["closed", "status"]);
    assert.equal(port.onmessage, null);
    bridge.scanHarmonyQr(text => results.push(text));
    stale({ data: "qr:stale" });
    next.onmessage({ data: "qr:reconnected" });
    assert.deepEqual(results, ["result", "", "reconnected"]);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test("only a paired ArkWeb bridge identifies the HarmonyOS app to the desktop", async () => {
  let receive;
  const page = {
    location: { origin: "https://clowder.localhost" },
    addEventListener(type, fn) { if (type === "message") receive = fn; },
  };
  page.top = page;
  globalThis.window = page;
  globalThis.document = { addEventListener() {} };
  try {
    await import("../src/lib/harmonyBridge.ts");
    const { resolvePhoneName, buildHandshakeInitBundle } = await import("../src/lib/relayClientHelpers.ts");
    const { setActiveLocale } = await import("../src/lib/i18n.ts");
    const nav = { userAgent: "Mozilla/5.0 (Phone; OpenHarmony) ArkWeb" };
    assert.equal(await resolvePhoneName(nav), "远程浏览器");
    assert.equal(await resolvePhoneName({ userAgent: "iPhone" }), "iPhone Safari");
    assert.equal(await resolvePhoneName({ userAgent: "Android 13; Pixel 7)" }), "Pixel 7");
    receive({ data: "clowder:harmony", source: null, ports: [{ postMessage() {} }] });
    const sign = async () => ({ clientId: "phone", clientSignPub: "test", sig: "test" });
    const pair = async (clientName) => (await buildHandshakeInitBundle(
      sign, "host", undefined, { clientKind: "mobile", clientName }
    )).payload;
    const payload = await pair();
    assert.equal(payload.clientName, "猫咖鸿蒙版");
    assert.equal(payload.clientKind, "mobile");
    assert.equal((await pair("我的手机")).clientName, "我的手机");
    setActiveLocale("en");
    assert.equal(await resolvePhoneName(nav), "Clowder for HarmonyOS");
    setActiveLocale("zh-CN");
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});
