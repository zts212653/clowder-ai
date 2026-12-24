import assert from "node:assert/strict";
import test from "node:test";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";
import {
  fetchDesktopSystemState,
  openLocalSystemPath,
  reloadAppInterface,
  requestSystemRestart,
  setDesktopAutostart,
} from "../src/lib/desktopSystem.ts";

test("desktopSystem routes through authenticated desktop bridge when supported", async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    setDesktopBridgeForTest(null);
    globalThis.fetch = origFetch;
  });

  setDesktopBridgeForTest({
    bridgeUrl: "http://127.0.0.1:49999",
    token: "secret-tok",
    platform: "darwin",
    canOpenSettings: true,
    supportsSystemControls: true,
  });

  const calls: Array<{ url: string; method: string; token: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      token: headers.get("X-Clowder-Desktop-Token"),
    });
    if (url.endsWith("/system/state")) {
      return new Response(
        JSON.stringify({
          mode: "embedded",
          autostartSupported: true,
          autostartEnabled: false,
          supportsHotHandover: true,
          canRestart: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/system/autostart")) {
      return new Response(
        JSON.stringify({
          mode: "embedded",
          autostartSupported: true,
          autostartEnabled: true,
          supportsHotHandover: true,
          canRestart: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/system/restart")) {
      return new Response(
        JSON.stringify({ status: "confirm_required", workingTopics: ["Topic A"] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/system/open")) {
      return new Response(
        JSON.stringify({ opened: true, target: "log", path: "/tmp/server.log" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const st = await fetchDesktopSystemState();
  assert.equal(st?.autostartSupported, true);
  assert.equal(st?.autostartEnabled, false);

  const toggled = await setDesktopAutostart(true);
  assert.equal(toggled.autostartEnabled, true);

  const restartRes = await requestSystemRestart("auto", "unit test");
  assert.equal(restartRes.status, "confirm_required");
  assert.deepEqual(restartRes.workingTopics, ["Topic A"]);

  const openRes = await openLocalSystemPath("log");
  assert.equal(openRes.opened, true);
  assert.equal(openRes.path, "/tmp/server.log");

  await reloadAppInterface();

  assert.deepEqual(
    calls.map((c) => c.url),
    [
      "http://127.0.0.1:49999/system/state",
      "http://127.0.0.1:49999/system/autostart",
      "http://127.0.0.1:49999/system/restart",
      "http://127.0.0.1:49999/system/open",
      "http://127.0.0.1:49999/system/reload-ui",
    ],
  );
  for (const c of calls) {
    assert.equal(c.token, "secret-tok");
  }
});

test("desktopSystem falls back to server HTTP APIs in pure Web mode", async (t) => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    setDesktopBridgeForTest(null);
    globalThis.fetch = origFetch;
  });

  setDesktopBridgeForTest(null);
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/api/v1/system/restart")) {
      return new Response(
        JSON.stringify({ status: "restarting", strategy: "hot_handover" }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ opened: true, target: "data_dir", path: "/tmp/.clowder-l" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  assert.equal(await fetchDesktopSystemState(), null);
  const restart = await requestSystemRestart("auto", "web test");
  assert.equal(restart.status, "restarting");
  assert.equal(restart.strategy, "hot_handover");

  const opened = await openLocalSystemPath("data_dir");
  assert.equal(opened.opened, true);
  assert.equal(opened.target, "data_dir");

  assert.deepEqual(urls, ["/api/v1/system/restart", "/api/v1/system/open"]);
});
