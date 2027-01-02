import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import test from "node:test";
import { waitForPageSettle } from "../../internal/browser/ext/cdp.js";
import { executeTool } from "../../internal/browser/ext/tools.js";

function setupBrowser(t) {
  const session = new Session();
  session.connect();
  t.after(() => {
    session.disconnect();
    delete globalThis.chrome;
    delete globalThis.document;
  });
  const tab = { url: "https://example.org/start" };
  globalThis.document = { body: { innerText: "Ready Busy" } };
  globalThis.chrome = {
    tabs: { get: () => tab },
    debugger: { sendCommand: (_, method, params) => session.post(method, params) },
  };
  let captures = 0;
  const ctx = {
    resolveSessionTab: () => 1, ensureAttached() {},
    snapshotOfTab: () => { captures++; return {}; },
  };
  const wait = (args) => executeTool(ctx, "test", "browser_wait", { timeout: 1, ...args });
  return { wait, tab, captures: () => captures };
}

test("browser_wait requires every condition", async (t) => {
  const { wait, captures } = setupBrowser(t);
  await Promise.all([
    assert.rejects(wait({ text: "Ready", textGone: "Busy", url: "/start" }), { code: "TIMEOUT" }),
    assert.rejects(wait({ text: "Missing", url: "/start" }), { code: "TIMEOUT" }),
    assert.rejects(wait({ text: "Ready", url: "/end" }), { code: "TIMEOUT" }),
  ]);
  assert.equal(captures(), 0);
});

test("browser_wait never treats read errors as absence and recovers after navigation", { timeout: 12000 }, async (t) => {
  const { wait, captures, tab } = setupBrowser(t);
  delete globalThis.document;
  await assert.rejects(wait({ textGone: "Busy" }), { code: "TIMEOUT" });
  assert.equal(captures(), 0);
  tab.url = "https://example.org/end";
  setTimeout(() => { globalThis.document = { body: { innerText: "Ready" } }; }, 50);
  await wait({ text: "Ready", textGone: "Busy", url: "/end" });
  assert.equal(captures(), 1);

  // A navigation destroys the old context before the next page finishes loading resources.
  const send = chrome.debugger.sendCommand;
  chrome.debugger.sendCommand = () => {
    chrome.debugger.sendCommand = send;
    throw new Error("Execution context was destroyed.");
  };
  document.readyState = "loading";
  setTimeout(() => { document.readyState = "interactive"; }, 50);
  await waitForPageSettle(1);
  assert.equal(document.readyState, "interactive");
});
