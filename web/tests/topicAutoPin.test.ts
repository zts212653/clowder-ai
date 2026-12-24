import assert from "node:assert/strict";
import test from "node:test";
import { topicsApi } from "../src/lib/api/topics.ts";

test("topic auto-pin uses the global setting and preserves explicit false on creation", async (t) => {
  let enabled = false;
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/v1/topics") {
      return Response.json(JSON.parse(String(init.body)));
    }
    assert.equal(path, "/api/v1/topics/auto-pin");
    if (init.method === "PUT") enabled = JSON.parse(String(init.body)).enabled;
    return Response.json({ enabled });
  });
  assert.deepEqual(await topicsApi.saveTopicAutoPin({ enabled: true }), { enabled: true });
  assert.equal((await topicsApi.getTopicAutoPin()).enabled, true);
  assert.equal((await topicsApi.createTopic({ pinned: false })).pinned, false);
  assert.equal(Object.hasOwn(await topicsApi.createTopic({}), "pinned"), false);
});
