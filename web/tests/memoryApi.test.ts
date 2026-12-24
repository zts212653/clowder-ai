import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, api, isBackendReachabilityError } from "../src/lib/api.ts";
function installFetch(body: unknown = { ok: true }, status = 200) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase(),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}
test("memory API follows /api/v1/memory routes and payloads", async () => {
  const config = { enabled: true, dreamEnabled: false, dreamIntervalMinutes: 60,
    agentId: "agent-1" };
  const recorder = installFetch({ config });
  try {
    assert.deepEqual(await api.getMemoryStatus(), { config });
    await api.updateMemoryConfig(config);
    await api.listMemoryItems();
    await api.listMemoryItems(" foo bar ", "project");
    await api.createMemoryItem({ text: "项目约定", kind: "rule", scope: "project",
      projectId: "proj-1", agentId: "" });
    await api.updateMemoryItem("id/with space", { text: "updated", kind: "rule" });
    await api.deleteMemoryItem("item-1");
    await api.listMemoryDreams();
    await api.getMemoryDreamDetail("dream/1");
    await api.runMemoryDream();
    await api.rollbackMemoryDream("dream-1");
    const routes = recorder.calls.map((call) => `${call.method} ${call.url}`);
    for (const route of [
      "GET /api/v1/memory/status", "PUT /api/v1/memory/config",
      "GET /api/v1/memory/items", "GET /api/v1/memory/items?q=foo+bar&scope=project",
      "POST /api/v1/memory/items", "PUT /api/v1/memory/items/id%2Fwith%20space",
      "DELETE /api/v1/memory/items/item-1", "GET /api/v1/memory/dreams",
      "GET /api/v1/memory/dreams/dream%2F1",
      "POST /api/v1/memory/dreams", "POST /api/v1/memory/dreams/dream-1/rollback",
    ]) assert.ok(routes.includes(route), `missing route ${route}`);
    assert.deepEqual(recorder.calls.find((call) => call.url.endsWith("/config"))?.body, config);
  } finally { recorder.restore(); }
});
test("memory MCP toggle returns {view,sync} and errors surface {error}", async () => {
  const view = { dir: "/lib", mcp: [{ name: "clowder-memory" }] };
  const sync = { syncedAt: "2026-01-01T00:00:00Z", changed: 1 };
  const recorder = installFetch({ view, sync });
  try {
    assert.deepEqual(await api.setMemoryMCP(true), { view, sync });
    assert.deepEqual(await api.setMemoryMCP(false), { view, sync });
    assert.deepEqual(
      recorder.calls.map((c) => `${c.method} ${c.url} ${JSON.stringify(c.body)}`),
      [
        "PUT /api/v1/memory/mcp {\"enabled\":true}",
        "PUT /api/v1/memory/mcp {\"enabled\":false}",
      ],
    );
  }
  finally { recorder.restore(); }
  const failing = installFetch({ error: "memory.db is locked" }, 409);
  try {
    await assert.rejects(() => api.deleteMemoryItem("item-1"), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 409);
      assert.equal(err.message, "memory.db is locked");
      return true;
    });
  } finally { failing.restore(); }

  const dreamTimeout = installFetch(
    { error: "memory consolidation timed out", code: "memory_dream_timeout" },
    504,
  );
  try {
    await assert.rejects(() => api.runMemoryDream(), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 504);
      assert.equal(err.code, "memory_dream_timeout");
      assert.equal(err.message, "memory consolidation timed out");
      assert.equal(isBackendReachabilityError(err), false);
      return true;
    });
  } finally { dreamTimeout.restore(); }
});
