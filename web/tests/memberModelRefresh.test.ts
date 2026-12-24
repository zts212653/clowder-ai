import assert from "node:assert/strict";
import test from "node:test";
import { refreshHarnessesThenNotify } from "../src/lib/harnessRefresh.ts";

test("manual refresh notifies agents once after harnesses update", async () => {
  const events: string[] = [];
  let models = ["stale/model"];
  await refreshHarnessesThenNotify(
    async () => {
      events.push("refresh");
      models = ["google/gemini-2.5-pro"];
      return true;
    },
    () => {
      events.push(`notify:${models.join(",")}`);
    },
  );
  assert.deepEqual(events, ["refresh", "notify:google/gemini-2.5-pro"]);
});

test("failed refresh skips notification", async () => {
  const events: string[] = [];
  await refreshHarnessesThenNotify(
    async () => {
      events.push("refresh");
      return false;
    },
    () => {
      events.push("notify");
    },
  );
  assert.deepEqual(events, ["refresh"]);
});
