import assert from "node:assert/strict";
import test from "node:test";
import { resolveAgentLastEventMs, touchActiveAgentEvent } from "../src/lib/agentSilence.ts";

test("resolveAgentLastEventMs prioritizes engine lastEventAt over startedAt and message timestamps", () => {
  const msg = {
    createdAt: "2026-12-19T12:00:00.000Z",
    toolEvents: [{ id: "t1", type: "tool_use" as const, toolName: "bash", timestamp: "2026-12-19T12:01:00.000Z" }],
  };

  assert.equal(
    resolveAgentLastEventMs(
      { agentId: "pi", startedAt: "2026-12-19T12:00:01.000Z", lastEventAt: "2026-12-19T12:03:00.000Z" },
      msg,
    ),
    Date.parse("2026-12-19T12:03:00.000Z"),
  );
  assert.equal(
    resolveAgentLastEventMs({ agentId: "pi", startedAt: "2026-12-19T12:00:05.000Z" }, msg),
    Date.parse("2026-12-19T12:00:05.000Z"),
  );
  assert.equal(resolveAgentLastEventMs(undefined, msg), Date.parse("2026-12-19T12:01:00.000Z"));
  assert.equal(resolveAgentLastEventMs(undefined, null), null);
});

test("touchActiveAgentEvent advances monotonically and ignores missing or stale timestamps", () => {
  const initial = {
    pi: { agentId: "pi", startedAt: "2026-12-19T12:00:00.000Z", lastEventAt: "2026-12-19T12:02:00.000Z" },
  };
  assert.equal(touchActiveAgentEvent(initial, "pi", undefined), initial);
  assert.equal(touchActiveAgentEvent(initial, "pi", "2026-12-19T12:01:00.000Z"), initial);
  const next = touchActiveAgentEvent(initial, "pi", "2026-12-19T12:05:00.000Z", "m1");
  assert.equal(next.pi.startedAt, "2026-12-19T12:00:00.000Z");
  assert.equal(next.pi.lastEventAt, "2026-12-19T12:05:00.000Z");
  assert.equal(next.pi.messageId, "m1");
});
