import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import test from "node:test";
import { executeTool } from "../../internal/browser/ext/tools.js";

test("browser_wait requires every condition and never treats read errors as absence", async (t) => {
  const session = new Session();
  session.connect();
  t.after(() => {
    session.disconnect();
    delete globalThis.chrome;
    delete globalThis.document;
  });
  let url = "https://example.org/start";
  globalThis.document = { body: { innerText: "Ready Busy" } };
  globalThis.chrome = {
    tabs: { get: () => ({ url }) },
    debugger: { sendCommand: (_, method, params) => session.post(method, params) },
  };
  let captures = 0;
  const ctx = {
    resolveSessionTab: () => 1, ensureAttached() {},
    snapshotOfTab: () => { captures++; return {}; },
  };
  const wait = (args) => executeTool(ctx, "test", "browser_wait", { timeout: 1, ...args });
  await assert.rejects(wait({ text: "Ready", textGone: "Busy", url: "/start" }), { code: "TIMEOUT" });
  await assert.rejects(wait({ text: "Missing", url: "/start" }), { code: "TIMEOUT" });
  await assert.rejects(wait({ text: "Ready", url: "/end" }), { code: "TIMEOUT" });
  delete globalThis.document;
  await assert.rejects(wait({ textGone: "Busy" }), { code: "SCRIPT_ERROR" });
  assert.equal(captures, 0);
  url = "https://example.org/end";
  globalThis.document = { body: { innerText: "Ready" } };
  await wait({ text: "Ready", textGone: "Busy", url: "/end" });
  assert.equal(captures, 1);
});
