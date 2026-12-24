import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_SILENT_THRESHOLD_MS,
  clipLivePreviewLines,
  formatAgentSilentHint,
  resolveAgentLastEventMs,
  touchActiveAgentEvent,
} from "../src/lib/agentSilence.ts";

test("formatAgentSilentHint returns empty below threshold and concise human labels past threshold", () => {
  const base = Date.parse("2026-12-19T12:00:00.000Z");
  assert.equal(formatAgentSilentHint(null, base), "");
  assert.equal(formatAgentSilentHint(base, base + AGENT_SILENT_THRESHOLD_MS - 1000), "");
  assert.equal(formatAgentSilentHint(base, base + 2 * 60 * 1000), "已 2m 无新输出");
  assert.equal(formatAgentSilentHint(base, base + 26 * 60 * 1000 + 45 * 1000), "已 26m 无新输出");
  assert.equal(formatAgentSilentHint(base, base + 60 * 60 * 1000), "已 1h 无新输出");
  assert.equal(formatAgentSilentHint(base, base + 85 * 60 * 1000), "已 1h25m 无新输出");
});

test("resolveAgentLastEventMs prioritizes engine lastEventAt over startedAt and message timestamps", () => {
  const msg = {
    createdAt: "2026-12-19T12:00:00.000Z",
    toolEvents: [
      {
        id: "t1",
        type: "tool_use" as const,
        toolName: "bash",
        timestamp: "2026-12-19T12:01:00.000Z",
      },
    ],
  };

  assert.equal(
    resolveAgentLastEventMs(
      {
        agentId: "pi",
        startedAt: "2026-12-19T12:00:01.000Z",
        lastEventAt: "2026-12-19T12:03:00.000Z",
      },
      msg,
    ),
    Date.parse("2026-12-19T12:03:00.000Z"),
  );

  // Before first real CLI event arrives, falls back to engine startedAt.
  assert.equal(
    resolveAgentLastEventMs(
      {
        agentId: "pi",
        startedAt: "2026-12-19T12:00:05.000Z",
      },
      msg,
    ),
    Date.parse("2026-12-19T12:00:05.000Z"),
  );

  // Without engine state, falls back to latest toolEvent timestamp (never Date.now()).
  assert.equal(resolveAgentLastEventMs(undefined, msg), Date.parse("2026-12-19T12:01:00.000Z"));
  assert.equal(resolveAgentLastEventMs(undefined, null), null);
});

test("touchActiveAgentEvent advances monotonically and ignores missing or stale timestamps", () => {
  const initial = {
    pi: {
      agentId: "pi",
      startedAt: "2026-12-19T12:00:00.000Z",
      lastEventAt: "2026-12-19T12:02:00.000Z",
    },
  };

  // Missing timestamp (e.g. reconnect or heartbeat) leaves state untouched.
  assert.equal(touchActiveAgentEvent(initial, "pi", undefined), initial);
  // Older timestamp leaves state untouched.
  assert.equal(touchActiveAgentEvent(initial, "pi", "2026-12-19T12:01:00.000Z"), initial);
  // Newer timestamp advances lastEventAt while preserving startedAt.
  const next = touchActiveAgentEvent(initial, "pi", "2026-12-19T12:05:00.000Z", "m1");
  assert.equal(next.pi.startedAt, "2026-12-19T12:00:00.000Z");
  assert.equal(next.pi.lastEventAt, "2026-12-19T12:05:00.000Z");
  assert.equal(next.pi.messageId, "m1");
});

test("clipLivePreviewLines bounds line count and character length cleanly", () => {
  assert.equal(clipLivePreviewLines(""), "");
  assert.equal(clipLivePreviewLines("   \n\n"), "");
  assert.equal(
    clipLivePreviewLines("l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6\r\n", 3, 200),
    "l4\nl5\nl6",
  );
  const longLine = "x".repeat(500);
  const clipped = clipLivePreviewLines(longLine, 4, 100);
  assert.equal(clipped.length, 101);
  assert.ok(clipped.startsWith("…"));
});
